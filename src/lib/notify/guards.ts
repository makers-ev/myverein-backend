import { and, eq, inArray, isNull, lte, or, type SQL } from "drizzle-orm";

import { user } from "../../auth/auth-schema.js";
import { db } from "../../db/client.js";
import { clubAnnouncements, type MessageDeliveryRow } from "../../db/schema/communication.js";
import { loadPrefResolver, pushOffEverywhere } from "./preferences.js";
import { PLATFORM_CATEGORY, type DeliveryContent } from "./types.js";

/**
 * Send-time re-checks for queued deliveries (the channel handlers and resend-failed): a message may have been withdrawn
 * or cancelled, and a recipient may have opted out of an optional class, between `notify` and the actual send.
 */

type GuardRow = Pick<MessageDeliveryRow, "id" | "announcementId" | "clubId" | "userId" | "clubMemberId" | "channel" | "content">;

/** Announcement ids (of `ids`) that are cancelled or expired/withdrawn right now. */
export async function withdrawnAnnouncementIds(ids: Array<string | null>): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter((v): v is string => v !== null))];
  if (wanted.length === 0) return new Set();
  const rows = await db.select({ id: clubAnnouncements.id, status: clubAnnouncements.status, expiresAt: clubAnnouncements.expiresAt }).from(clubAnnouncements).where(inArray(clubAnnouncements.id, wanted));
  const now = Date.now();
  return new Set(rows.filter((r) => r.status === "cancelled" || (r.expiresAt !== null && r.expiresAt.getTime() <= now)).map((r) => r.id));
}

/** SQL condition on `user`: not banned right now (a ban that has expired does not count). */
export function notBanned(): SQL | undefined {
  return or(isNull(user.banned), eq(user.banned, false), lte(user.banExpires, new Date()));
}

/** User ids (of `ids`) that exist and are not banned right now. */
export async function unbannedUserIds(ids: Array<string | null>): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter((v): v is string => v !== null))];
  if (wanted.length === 0) return new Set();
  const rows = await db.select({ id: user.id }).from(user).where(and(inArray(user.id, wanted), notBanned()));
  return new Set(rows.map((r) => r.id));
}

/**
 * Delivery ids of `rows` whose recipient currently has the (category, channel) of an OPTIONAL message switched off for the
 * club of the message (club row > global row > on). Mandatory ones are never listed. A platform push is also stopped by "push off everywhere".
 */
export async function optedOutDeliveryIds(rows: GuardRow[]): Promise<Set<string>> {
  const optional = rows.filter((r) => (r.content as Partial<DeliveryContent> | null)?.class === "optional" && (r.userId !== null || r.clubMemberId !== null));
  if (optional.length === 0) return new Set();
  const isEnabled = await loadPrefResolver({
    userIds: optional.map((r) => r.userId).filter((v): v is string => v !== null),
    clubMemberIds: optional.map((r) => r.clubMemberId).filter((v): v is string => v !== null),
    clubIds: optional.map((r) => r.clubId),
  });
  const optedOut = optional.filter((r) => {
    const subject = { userId: r.userId, clubMemberId: r.clubMemberId, clubId: r.clubId };
    const category = (r.content as Partial<DeliveryContent>).category ?? "";
    return !isEnabled(subject, category, r.channel) || (category === PLATFORM_CATEGORY && r.channel === "push" && pushOffEverywhere(isEnabled, subject));
  });
  return new Set(optedOut.map((r) => r.id));
}
