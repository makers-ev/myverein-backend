import { and, eq, inArray, like, or, sql } from "drizzle-orm";

import { organization } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { clubRegistrationDocuments, clubRegistrations } from "../db/schema/club-registrations.js";
import { messageDeliveries } from "../db/schema/communication.js";
import { jobs } from "../db/schema/jobs.js";
import { notification } from "../db/schema/notifications.js";
import { existingStoragePrefixes, purgeRegistrationMedia, registrationStoragePrefix } from "./media.js";

/**
 * The founding application of a deleted club (Wave 18 D5) and everything the platform stored around it BEFORE the club existed. None of
 * it carries the club id, so neither the cascade nor the audit step reaches it:
 *
 *   club_registrations           applicant, name, address, register data -> anonymised (legal form, status, dates stay)
 *   club_registration_documents  proof documents with their files -> deleted
 *   audit_log                    `club_registration.*` / document access: `subject_id` = registration id (club name, slug, review note) -> deleted
 *   notification                 bell entry of the platform admins ("Neuer Vereinsantrag: <club>", applicant) -> deleted
 *   message_deliveries, jobs     mails of the workflow (`ref_id` = `<registration id>#<time>`: address, name, club, note) -> deleted
 *
 * Earlier applications of the same person for the same club name that were rejected belong to it as well.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ids of the applications that led to this club. Also found when the application row is gone (the founder deleted their account): the
 * approval tags the organization with the id and leaves an audit entry with the club id.
 */
export async function registrationIdsOf(clubId: string): Promise<string[]> {
  const ids = new Set<string>();
  const [org] = await db.select({ name: organization.name, metadata: organization.metadata }).from(organization).where(eq(organization.id, clubId)).limit(1);
  try {
    const tagged = (JSON.parse(org?.metadata ?? "null") as { registrationId?: unknown } | null)?.registrationId;
    if (typeof tagged === "string") ids.add(tagged);
  } catch {
    // Not our metadata: the other two sources decide.
  }
  const approved = await db.select({ id: clubRegistrations.id, userId: clubRegistrations.userId, clubName: clubRegistrations.clubName }).from(clubRegistrations).where(eq(clubRegistrations.clubId, clubId));
  for (const row of approved) ids.add(row.id);
  const trail = await db.select({ id: auditLog.subjectId }).from(auditLog).where(and(eq(auditLog.eventType, "club_registration.approve"), eq(auditLog.clubId, clubId)));
  for (const row of trail) if (row.id) ids.add(row.id);
  for (const row of approved) {
    if (!row.userId) continue;
    const names = [row.clubName, org?.name ?? row.clubName].map((n) => n.replace(/\s+/g, " ").trim().toLowerCase());
    const rejected = await db
      .select({ id: clubRegistrations.id })
      .from(clubRegistrations)
      .where(and(eq(clubRegistrations.userId, row.userId), eq(clubRegistrations.status, "rejected"), inArray(sql`lower(trim(regexp_replace(${clubRegistrations.clubName}, '\\s+', ' ', 'g')))`, names)));
    for (const r of rejected) ids.add(r.id);
  }
  return [...ids].filter((id) => UUID.test(id));
}

const deliveriesOf = (ids: readonly string[]) => and(like(messageDeliveries.eventKey, "club\\_registration.%"), or(...ids.map((id) => like(messageDeliveries.refId, `${id}#%`))));
const bellsOf = (ids: readonly string[]) => or(...ids.map((id) => like(notification.dedupeKey, `club\\_registration.review:${id}#%`)));
const trailOf = (ids: readonly string[]) => or(inArray(auditLog.subjectId, [...ids]), inArray(sql`${auditLog.payload}->>'ownerId'`, [...ids]));

/** Erases and anonymises (see above). Files first, everything else in one transaction. Idempotent. */
export async function eraseRegistrations(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await purgeRegistrationMedia(ids);
  await db.transaction(async (tx) => {
    await tx.delete(clubRegistrationDocuments).where(inArray(clubRegistrationDocuments.registrationId, [...ids]));
    await tx.delete(auditLog).where(trailOf(ids));
    await tx.delete(notification).where(bellsOf(ids));
    await tx.delete(jobs).where(sql`${jobs.payload}->>'deliveryId' IN (SELECT ${messageDeliveries.id}::text FROM ${messageDeliveries} WHERE ${deliveriesOf(ids)})`);
    await tx.delete(messageDeliveries).where(deliveriesOf(ids));
    await tx
      .update(clubRegistrations)
      .set({
        userId: null,
        clubName: "(gelöscht)",
        registerCourt: null,
        registerNumber: null,
        street: "",
        postalCode: "",
        city: "",
        websiteUrl: null,
        reviewNote: null,
        reviewedBy: null,
        slugSuggestion: null,
        clubId: null,
        anonymizedAt: new Date(),
      })
      .where(inArray(clubRegistrations.id, [...ids]));
  });
}

/** What is left of these applications (the completion check of the job): names of the places, empty when everything is gone. */
export async function registrationLeftovers(ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const found = await Promise.all([
    db.select({ id: clubRegistrations.id }).from(clubRegistrations).where(and(inArray(clubRegistrations.id, [...ids]), sql`(${clubRegistrations.anonymizedAt} IS NULL OR ${clubRegistrations.userId} IS NOT NULL OR ${clubRegistrations.clubId} IS NOT NULL)`)).limit(1),
    db.select({ id: clubRegistrationDocuments.id }).from(clubRegistrationDocuments).where(inArray(clubRegistrationDocuments.registrationId, [...ids])).limit(1),
    db.select({ id: auditLog.id }).from(auditLog).where(trailOf(ids)).limit(1),
    db.select({ id: notification.id }).from(notification).where(bellsOf(ids)).limit(1),
    db.select({ id: messageDeliveries.id }).from(messageDeliveries).where(deliveriesOf(ids)).limit(1),
    existingStoragePrefixes(ids.map(registrationStoragePrefix)),
  ]);
  return ["club_registrations", "club_registration_documents", "audit_log", "notification", "message_deliveries", "files"].filter((_, i) => found[i]!.length > 0);
}
