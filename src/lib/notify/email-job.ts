import { and, eq, inArray, or, sql } from "drizzle-orm";

import { isClubSuspended, sentWhileSuspended } from "../club-platform.js";
import { organization } from "../../auth/auth-schema.js";
import { db } from "../../db/client.js";
import { clubSettings } from "../../db/schema/club-settings.js";
import { messageDeliveries } from "../../db/schema/communication.js";
import { normalizeEmail } from "../audience.js";
import { accountExportAttachment } from "../privacy/account-export.js";
import type { EmailAttachment } from "../email.js";
import { AppError } from "../errors.js";
import { LOGO_CID, LOGO_PATH } from "../emailTemplate.js";
import { logger } from "../logger.js";
import { optedOutDeliveryIds, withdrawnAnnouncementIds } from "./guards.js";
import type { JobContext } from "../jobs/registry.js";
import { getMailSender, waitForMailSlot } from "./mailer.js";
import { oneLine, renderNotifyEmail } from "./templates.js";
import { unsubscribeHeaders, unsubscribeUrlFor } from "./unsubscribe.js";
import { ACCOUNT_EXPORT_EVENT_KEY, EMAIL_JOB_TYPE, PUSH_JOB_TYPE, type DeliveryContent } from "./types.js";

const logoAttachment: EmailAttachment[] = [{ filename: "logo.png", path: LOGO_PATH, cid: LOGO_CID }];

function errorCode(err: unknown): string {
  const e = err as { code?: unknown; responseCode?: unknown; name?: unknown } | undefined;
  const raw = e?.code ?? e?.responseCode ?? e?.name ?? "send_failed";
  return String(raw).replace(/[^\w.-]/g, "").slice(0, 60) || "send_failed";
}

/**
 * Job handler `notify.email`: sends the mail of ONE delivery row (one mail per recipient, a single `to`, never CC/BCC).
 * Failure -> the job is retried with backoff (the queue's job); on the last attempt the delivery becomes `failed` and
 * the job ends normally. Idempotent: the row is claimed `queued` -> `sending` before the send, so a second runner skips it
 * (a `sending` row is only taken over by a LATER attempt of the job, i.e. after a crash). A withdrawn/cancelled announcement
 * or a recipient who opted out of an optional class in the meantime is skipped at send time.
 */
export async function handleEmailDelivery(job: JobContext): Promise<void> {
  const deliveryId = typeof job.payload.deliveryId === "string" ? job.payload.deliveryId : null;
  if (!deliveryId) return;
  const [delivery] = await db.select().from(messageDeliveries).where(eq(messageDeliveries.id, deliveryId));
  if (!delivery || delivery.channel !== "email") return;
  const takeOver = delivery.status === "sending" && delivery.attempts < job.attempt;
  if (delivery.status !== "queued" && !takeOver) return;
  const open = and(eq(messageDeliveries.id, deliveryId), inArray(messageDeliveries.status, ["queued", "sending"]));

  if ((await withdrawnAnnouncementIds([delivery.announcementId])).size > 0) {
    await db.update(messageDeliveries).set({ status: "skipped", errorCode: "withdrawn" }).where(open);
    return;
  }
  // Wave 15 B7: mails still queued when the club was suspended are not sent.
  if (delivery.clubId && !sentWhileSuspended(delivery.eventKey) && (await isClubSuspended(delivery.clubId))) {
    await db.update(messageDeliveries).set({ status: "skipped", errorCode: "club_suspended" }).where(open);
    return;
  }
  if ((await optedOutDeliveryIds([delivery])).size > 0) {
    await db.update(messageDeliveries).set({ status: "skipped_optout" }).where(open);
    return;
  }

  const content = delivery.content as DeliveryContent | null;
  if (!delivery.address || !content) {
    await db.update(messageDeliveries).set({ status: "skipped_no_address", errorCode: "no_address" }).where(open);
    return;
  }

  // The account export is built here, at the last moment, and only ever exists inside this mail: nothing is stored in the delivery,
  // the job or the object storage. NULL = the account is gone or the address is no longer its verified one: nothing is sent.
  let exportFile: EmailAttachment | null = null;
  if (delivery.eventKey === ACCOUNT_EXPORT_EVENT_KEY) {
    try {
      exportFile = await accountExportAttachment(delivery.userId, delivery.address);
    } catch (err) {
      // Too large stays too large: no further attempts. Anything else (database) is retried by the queue.
      if (!(err instanceof AppError) || err.status !== 413) throw err;
      await db.update(messageDeliveries).set({ status: "failed", attempts: job.attempt, errorCode: "export_too_large" }).where(open);
      logger.error({ deliveryId }, "[notify] account export is too large to be mailed");
      return;
    }
    if (!exportFile) {
      await db.update(messageDeliveries).set({ status: "skipped", errorCode: "address_not_verified" }).where(open);
      return;
    }
  }

  const claimed = await db
    .update(messageDeliveries)
    .set({ status: "sending", attempts: job.attempt })
    .where(and(eq(messageDeliveries.id, deliveryId), or(eq(messageDeliveries.status, "queued"), and(eq(messageDeliveries.status, "sending"), sql`${messageDeliveries.attempts} < ${job.attempt}`))))
    .returning({ id: messageDeliveries.id });
  if (claimed.length === 0) return;

  let clubName: string | null = null;
  let fromName: string | null = null;
  let replyTo: string | null = null;
  let signature: string | null = null;
  if (delivery.clubId) {
    const [club] = await db.select({ name: organization.name }).from(organization).where(eq(organization.id, delivery.clubId));
    const [settings] = await db.select().from(clubSettings).where(eq(clubSettings.clubId, delivery.clubId));
    clubName = club?.name ?? null;
    fromName = settings?.senderName?.trim() || clubName;
    replyTo = normalizeEmail(settings?.replyTo);
    signature = settings?.signature ?? null;
  }

  // The unsubscribe link only belongs to optional messages; mandatory ones cannot be switched off.
  const unsubscribeUrl =
    content.class === "optional" ? unsubscribeUrlFor({ clubId: delivery.clubId, userId: delivery.userId, clubMemberId: delivery.clubMemberId, category: content.category }) : null;

  const { subject, html } = content.rendered ?? renderNotifyEmail({
    template: content.template,
    title: content.title,
    body: content.body,
    recipientName: content.recipientName,
    clubName,
    ctaLabel: content.ctaLabel,
    ctaUrl: content.ctaUrl,
    signature,
    unsubscribeUrl,
    lang: content.lang ?? "de",
  });

  await waitForMailSlot();
  try {
    await getMailSender()({
      to: delivery.address,
      subject: oneLine(subject),
      html,
      attachments: exportFile ? [...logoAttachment, exportFile] : logoAttachment,
      // Never fall back to logging a mail that carries personal data, and treat a rejection by the provider as a failure.
      ...(exportFile ? { sensitive: true } : {}),
      fromName,
      replyTo,
      ...(unsubscribeUrl ? { headers: unsubscribeHeaders(unsubscribeUrl) } : {}),
    });
  } catch (err) {
    const code = errorCode(err);
    const final = job.attempt >= job.maxAttempts;
    await db
      .update(messageDeliveries)
      .set({ attempts: job.attempt, errorCode: code, status: final ? "failed" : "queued" })
      .where(and(eq(messageDeliveries.id, deliveryId), eq(messageDeliveries.status, "sending")));
    // Never log the address or the raw error (SMTP errors echo the recipient).
    logger.error({ deliveryId, eventKey: delivery.eventKey, attempt: job.attempt, errCode: code, final }, "[notify] failed to send email");
    if (final) {
      if (content.sensitive) await scrubContent(deliveryId, content);
      return;
    }
    // Deliberately no `cause`: the provider error usually echoes the recipient address and ends up in jobs.last_error.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`mail delivery failed (${code})`);
  }
  await db
    .update(messageDeliveries)
    .set({ status: "sent", sentAt: new Date(), attempts: job.attempt, errorCode: null })
    .where(and(eq(messageDeliveries.id, deliveryId), eq(messageDeliveries.status, "sending")));
  if (content.sensitive) await scrubContent(deliveryId, content);
}

/**
 * Reaper: a delivery still `queued`/`sending` although its job ended `dead` (lease expired after the last attempt, so the
 * handler never got to mark it) becomes `failed` (`job_dead`) and shows up for resend-failed. Rows with a live job
 * (e.g. re-queued by resend-failed) are left alone. A `sensitive` text of such a delivery is wiped. Returns the number of rows changed.
 */
export async function reapDeadDeliveries(): Promise<number> {
  const result = await db.execute(sql`
    UPDATE message_deliveries d SET status = 'failed', error_code = 'job_dead'
    WHERE d.status IN ('queued', 'sending')
      AND (
        (d.channel = 'email' AND EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'notify.email' AND j.status = 'dead' AND j.payload->>'deliveryId' = d.id::text)
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'notify.email' AND j.status IN ('queued', 'running', 'failed') AND j.payload->>'deliveryId' = d.id::text))
        OR
        (d.channel = 'push' AND EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'notify.push' AND j.status = 'dead' AND j.payload->'deliveryIds' ? d.id::text)
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'notify.push' AND j.status IN ('queued', 'running', 'failed') AND j.payload->'deliveryIds' ? d.id::text))
      )`);
  // The mail job wipes a sensitive text itself; for one whose job died this is the only place that can.
  await db.execute(sql`
    UPDATE message_deliveries SET content = content || '{"body": "", "ctaUrl": null, "rendered": null}'::jsonb
    WHERE channel = 'email' AND status = 'failed' AND error_code = 'job_dead' AND content->>'sensitive' = 'true' AND content->>'body' <> ''`);
  return result.rowCount ?? 0;
}

/**
 * Call when a dead job is re-scheduled with its attempts reset (`POST /admin/jobs/:id/retry`), in the same transaction. A row its last
 * attempt left `sending` remembers that attempt number, so the restarted job (attempt 1) would take it for a row somebody else is
 * sending, skip it and end `done`; the reaper only looks at dead jobs, so the row would stay `sending` for good. With 0 the handlers
 * treat it as left behind by an earlier attempt: mails and club pushes are sent again, platform pushes end `push_unconfirmed`.
 */
export async function releaseClaimedDeliveries(executor: Pick<typeof db, "update">, job: { type: string; payload: Record<string, unknown> }): Promise<void> {
  const raw = job.type === EMAIL_JOB_TYPE ? [job.payload.deliveryId] : job.type === PUSH_JOB_TYPE && Array.isArray(job.payload.deliveryIds) ? (job.payload.deliveryIds as unknown[]) : [];
  const ids = raw.filter((v): v is string => typeof v === "string");
  if (ids.length === 0) return;
  await executor.update(messageDeliveries).set({ attempts: 0 }).where(and(inArray(messageDeliveries.id, ids), eq(messageDeliveries.status, "sending")));
}

/** Wipes secrets (invite link) from the proof-of-delivery row; title and the fact of delivery stay. */
async function scrubContent(deliveryId: string, content: DeliveryContent): Promise<void> {
  const scrubbed: Record<string, unknown> = { ...content, body: "", ctaUrl: null, rendered: null };
  await db.update(messageDeliveries).set({ content: scrubbed }).where(eq(messageDeliveries.id, deliveryId));
}
