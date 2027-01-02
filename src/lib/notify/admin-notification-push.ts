import { and, asc, eq, exists, gt, isNull, lte, or, sql, type SQL } from "drizzle-orm";

import { user } from "../../auth/auth-schema.js";
import { db } from "../../db/client.js";
import { messageDeliveries, pushTokens } from "../../db/schema/communication.js";
import { notification } from "../../db/schema/notifications.js";
import { enqueue, type JobExecutor } from "../jobs/queue.js";
import type { JobContext } from "../jobs/registry.js";
import { loadPrefResolver, pushOffEverywhere } from "./preferences.js";
import { PUSH_DELIVERIES_PER_JOB } from "./push.js";
import { ADMIN_NOTIFICATION_PUSH_JOB_TYPE, PLATFORM_CATEGORY, PLATFORM_NOTIFICATION_EVENT_KEY, PUSH_JOB_TYPE, type DeliveryContent } from "./types.js";

/**
 * Push for platform notifications (`POST /admin/notifications`). The in-app row is the message itself; this only announces it.
 *
 * `admin-notification.push` (one job per notification) pages through the recipients that have an active device, drops those who
 * opted out and writes one `message_deliveries` row per person together with the `notify.push` job that sends it, in one
 * transaction per page. The unique index (event key, notification id, channel, person) makes a repeated run skip everybody who
 * already has a row, so a retry continues where the last attempt stopped and never announces a notification twice.
 */

/** Recipients of a notification: one account, or every account; currently banned accounts cannot sign in and are left out. */
function recipientFilter(targetUserId: string | null): SQL | undefined {
  return and(targetUserId === null ? undefined : eq(user.id, targetUserId), or(isNull(user.banned), eq(user.banned, false), lte(user.banExpires, new Date())));
}

const hasActiveToken = () => exists(db.select({ one: sql`1` }).from(pushTokens).where(and(eq(pushTokens.userId, user.id), isNull(pushTokens.disabledAt))));

export interface AudienceCounts {
  recipients: number;
  /** Recipients with at least one active device; who switched pushes off is not told. */
  recipientsWithPushToken: number;
}

/** Counts only, for the admin UI. */
export async function audienceCounts(targetUserId: string | null): Promise<AudienceCounts> {
  const [row] = await db
    .select({ recipients: sql<number>`count(distinct ${user.id})::int`, recipientsWithPushToken: sql<number>`count(distinct ${pushTokens.userId})::int` })
    .from(user)
    .leftJoin(pushTokens, and(eq(pushTokens.userId, user.id), isNull(pushTokens.disabledAt)))
    .where(recipientFilter(targetUserId));
  return row ?? { recipients: 0, recipientsWithPushToken: 0 };
}

/** Schedules the push of one notification; the key is unique per notification, so nothing older can block it. */
export async function enqueueAdminNotificationPush(notificationId: string, executor: JobExecutor): Promise<void> {
  await enqueue({ type: ADMIN_NOTIFICATION_PUSH_JOB_TYPE, payload: { notificationId }, dedupeKey: `${ADMIN_NOTIFICATION_PUSH_JOB_TYPE}:${notificationId}` }, executor);
}

const PAGE = 400;

// No text here: the sender reads it from the notification, so a deleted notification leaves no copy behind.
const CONTENT: DeliveryContent = { title: "", body: "", template: "notice", category: PLATFORM_CATEGORY, class: "optional", urgent: false, recipientName: null, ctaLabel: null, ctaUrl: null };

export async function handleAdminNotificationPush(job: JobContext): Promise<void> {
  const notificationId = typeof job.payload.notificationId === "string" ? job.payload.notificationId : null;
  if (!notificationId) return;
  const [row] = await db.select({ id: notification.id, targetUserId: notification.targetUserId }).from(notification).where(eq(notification.id, notificationId));
  if (!row) return; // deleted before it was sent

  let cursor = "";
  for (;;) {
    const page = await db
      .select({ id: user.id })
      .from(user)
      .where(and(recipientFilter(row.targetUserId), hasActiveToken(), gt(user.id, cursor)))
      .orderBy(asc(user.id))
      .limit(PAGE);
    if (page.length === 0) return;
    cursor = page[page.length - 1]!.id;

    const isEnabled = await loadPrefResolver({ userIds: page.map((u) => u.id), clubMemberIds: [], clubIds: [] });
    const wanted = page.filter((u) => {
      const subject = { userId: u.id, clubMemberId: null, clubId: null };
      return isEnabled(subject, PLATFORM_CATEGORY, "push") && !pushOffEverywhere(isEnabled, subject);
    });
    if (wanted.length > 0) {
      await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(messageDeliveries)
          .values(wanted.map((u) => ({ eventKey: PLATFORM_NOTIFICATION_EVENT_KEY, refId: notificationId, userId: u.id, channel: "push", status: "queued", content: { ...CONTENT } })))
          .onConflictDoNothing()
          .returning({ id: messageDeliveries.id });
        for (let i = 0; i < inserted.length; i += PUSH_DELIVERIES_PER_JOB) {
          const deliveryIds = inserted.slice(i, i + PUSH_DELIVERIES_PER_JOB).map((d) => d.id);
          await enqueue({ type: PUSH_JOB_TYPE, payload: { deliveryIds }, dedupeKey: `${PUSH_JOB_TYPE}:${deliveryIds[0]}:${deliveryIds.length}` }, tx);
        }
      });
    }
    if (page.length < PAGE) return;
  }
}
