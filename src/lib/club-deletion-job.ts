import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { member, organization, session } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { calendarFeedTokens } from "../db/schema/calendar-feed-tokens.js";
import { clubArchiveExports } from "../db/schema/club-archive.js";
import { clubDeletionRequests, deletedClubs, slugReservations, type ClubDeletionRequestRow, type DeletionSnapshot } from "../db/schema/club-deletion.js";
import { clubMembers } from "../db/schema/club-members.js";
import { clubRegistrationDocuments, clubRegistrations } from "../db/schema/club-registrations.js";
import { pushTokens } from "../db/schema/communication.js";
import { documentFolders, documents } from "../db/schema/documents.js";
import { forms, formSubmissions, formVersions } from "../db/schema/forms.js";
import { jobs } from "../db/schema/jobs.js";
import { mediaFiles } from "../db/schema/media-files.js";
import { consentPurposes, consentRecords, consentTexts } from "../db/schema/privacy.js";
import { writeAudit } from "./audit.js";
import { sha256Hex } from "./club-deletion.js";
import { enqueue } from "./jobs/queue.js";
import type { JobContext } from "./jobs/registry.js";
import { logger } from "./logger.js";
import { purgeClubMedia, purgeMediaKeys } from "./media.js";
import { isOwnerRole } from "./member-protection.js";

/**
 * The deletion job (Wave 18 B4): executes a due `club_deletion_requests` row. Every step is idempotent and resumable: the request
 * stores the last COMPLETED step (`step`), the failed attempts (`attempts`), the last error class + message (`last_error`, never
 * data) and the earliest next try (`next_attempt_at`, exponential backoff). While the job runs the status is `deleting`: the club is
 * unreachable for everybody except the platform (`middleware/deletion-gate.ts`). One runner per request through a lease
 * (`locked_until`). The order is the one of the plan (§4); the tombstone is written BEFORE the audit trail of the club is erased.
 *
 *   lock -> jobs -> files -> restrict -> tombstone -> audit -> registration -> organization -> finalize
 *
 * Nothing but this job removes a club. `disableOrganizationDeletion` stays true in Better Auth.
 */

export const CLUB_DELETION_EXECUTE_JOB_TYPE = "club_deletion_execute";
export const DELETION_STEPS = ["lock", "jobs", "files", "restrict", "tombstone", "audit", "registration", "organization", "finalize"] as const;
export type DeletionStep = (typeof DELETION_STEPS)[number];

/** Months a deleted club's slug stays reserved (decision D6, `CLUB_SLUG_RESERVATION_MONTHS`, default 12, clamped to 1-60). */
export function slugReservationMonths(): number {
  const n = Number(process.env.CLUB_SLUG_RESERVATION_MONTHS);
  return Number.isFinite(n) && n >= 1 ? Math.min(60, Math.floor(n)) : 12;
}

const LEASE_MS = 10 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
/** Attempts of one queue job for the execution (the sweeper starts another job when they are used up). */
export const EXECUTE_JOB_MAX_ATTEMPTS = 10;

export const deletionBackoffMs = (attempts: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));

/**
 * Tables that carry a club reference and are NOT removed by the cascade of `DELETE FROM organization`, with what the job does about
 * them. The schema completeness test (`club-deletion-job.test.ts`) scans the database: a table with a `club_id` / `organization_id`
 * column that neither cascades from `organization` nor is listed here (or in `RESTRICT_TABLES`) makes it fail, so a new table
 * cannot slip past the deletion.
 */
export const EXPLICIT_DELETION_TABLES: Readonly<Record<string, string>> = {
  audit_log: "step audit: deleted by club_id / subject_id after the tombstone was written (no foreign key: the trail outlives the club)",
  club_registrations: "step registration: proof documents deleted, the row anonymised (SET NULL on the club, applicant and master data cleared)",
};

/** Tables that keep the club id ON PURPOSE: the deletion log itself (decision D8, plain id without foreign key, metadata only). */
export const RETAINED_BY_DESIGN: Readonly<Record<string, string>> = {
  club_deletion_requests: "the deletion log: status, dates, step; `reason` and `snapshot` are cleared when the job is done",
  club_deletion_proposals: "platform proposal of a deletion (four eyes): ids, status and the reason of the admin, kept like the log",
};

/**
 * `ON DELETE RESTRICT` / `NO ACTION` references into the cascade tree of a club: the cascade alone would be refused, so the step
 * `restrict` empties them first. The completeness test lists every such foreign key of the database against this map.
 */
export const RESTRICT_TABLES: Readonly<Record<string, string>> = {
  "form_submissions.form_version_id": "form_versions",
  "consent_records.text_version_id": "consent_texts",
  "document_folders.parent_id": "document_folders (self reference)",
  "documents.folder_id": "document_folders",
  "dpa_acceptances.dpa_version_id": "dpa_versions (platform-wide, not part of a club: only the acceptance rows go with the club)",
  "deleted_clubs.request_id": "club_deletion_requests (the log, never deleted with a club)",
};

// --- helpers ----------------------------------------------------------------------------------------------------------------

const describeError = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).replace(/\s+/g, " ").slice(0, 500);

const stepIndex = (step: string | null): number => (step === null ? -1 : DELETION_STEPS.indexOf(step as DeletionStep));

async function renewLease(id: string): Promise<void> {
  await db.update(clubDeletionRequests).set({ lockedUntil: new Date(Date.now() + LEASE_MS) }).where(eq(clubDeletionRequests.id, id));
}

// --- steps ------------------------------------------------------------------------------------------------------------------

/** Step 1: snapshot of the counts and hashes the job needs after the club is gone, status `deleting`, sessions / push tokens / feed tokens. */
async function stepLock(req: ClubDeletionRequestRow): Promise<boolean> {
  const clubId = req.clubId;
  const [org] = await db.select({ name: organization.name, slug: organization.slug }).from(organization).where(eq(organization.id, clubId)).limit(1);
  if (!org) throw new Error("club_not_found");
  if (!req.snapshot) {
    const [members] = await db.select({ n: sql<number>`count(*)::int` }).from(clubMembers).where(eq(clubMembers.clubId, clubId));
    const [files] = await db.select({ n: sql<number>`count(*)::int` }).from(mediaFiles).where(and(eq(mediaFiles.clubId, clubId), isNull(mediaFiles.deletedAt)));
    const accounts = await db.select({ userId: member.userId, role: member.role }).from(member).where(eq(member.organizationId, clubId));
    const snapshot: DeletionSnapshot = {
      clubName: org.name,
      slugHash: sha256Hex(org.slug),
      memberCount: members?.n ?? 0,
      fileCount: files?.n ?? 0,
      ownerUserIds: accounts.filter((a) => isOwnerRole(a.role)).map((a) => a.userId),
    };
    await db.update(clubDeletionRequests).set({ snapshot }).where(eq(clubDeletionRequests.id, req.id));
  }
  // The decisive switch: from here on the club is unreachable. A cancel that won the race leaves 0 rows and the job stops.
  const switched = await db
    .update(clubDeletionRequests)
    .set({ status: "deleting" })
    .where(and(eq(clubDeletionRequests.id, req.id), inArray(clubDeletionRequests.status, ["requested", "deleting"])))
    .returning({ id: clubDeletionRequests.id });
  if (switched.length === 0) return false;
  // Sessions that work inside this club end; people with a second club sign in again and see only that one.
  await db.delete(session).where(eq(session.activeOrganizationId, clubId));
  // Feed subscriptions of the club stop at once.
  await db.update(calendarFeedTokens).set({ revokedAt: new Date() }).where(and(eq(calendarFeedTokens.clubId, clubId), isNull(calendarFeedTokens.revokedAt)));
  // Push tokens of accounts that belong to no other club (the tokens are per device and account, not per club).
  await db.delete(pushTokens).where(
    and(
      sql`${pushTokens.userId} IN (SELECT user_id FROM member WHERE organization_id = ${clubId})`,
      sql`${pushTokens.userId} NOT IN (SELECT user_id FROM member WHERE organization_id <> ${clubId})`,
    ),
  );
  return true;
}

/** Step 2: the queue forgets the club (payloads carry ids of the club, its ballots, announcements and deliveries). The job of this request stays. */
async function stepJobs(req: ClubDeletionRequestRow): Promise<void> {
  const clubId = req.clubId;
  await db.delete(jobs).where(
    and(
      sql`${jobs.status} <> 'running'`,
      sql`${jobs.type} NOT LIKE 'club_deletion%'`,
      sql`(${jobs.payload}::text LIKE ${"%" + clubId + "%"}
        OR ${jobs.payload}->>'ballotId' IN (SELECT id::text FROM ballots WHERE club_id = ${clubId})
        OR ${jobs.payload}->>'announcementId' IN (SELECT id::text FROM club_announcements WHERE club_id = ${clubId})
        OR ${jobs.payload}->>'deliveryId' IN (SELECT id::text FROM message_deliveries WHERE club_id = ${clubId})
        OR ${jobs.payload}->>'eventId' IN (SELECT e.id::text FROM events e JOIN calendars c ON c.id = e.calendar_id WHERE c.club_id = ${clubId})
        OR ${jobs.payload}->>'memberId' IN (SELECT id::text FROM club_members WHERE club_id = ${clubId}))`,
    ),
  );
}

/** Step 3: every file (disk and registry), the archive ZIPs and their rows. */
async function stepFiles(req: ClubDeletionRequestRow): Promise<void> {
  await purgeClubMedia(req.clubId, () => renewLease(req.id));
  await db.delete(clubArchiveExports).where(eq(clubArchiveExports.clubId, req.clubId));
}

/** Step 4: the RESTRICT references (see `RESTRICT_TABLES`), so the cascade of the organization is not refused. */
async function stepRestrict(req: ClubDeletionRequestRow): Promise<void> {
  const clubId = req.clubId;
  await db.delete(consentRecords).where(eq(consentRecords.clubId, clubId));
  await db.delete(consentTexts).where(inArray(consentTexts.purposeId, db.select({ id: consentPurposes.id }).from(consentPurposes).where(eq(consentPurposes.clubId, clubId))));
  await db.delete(formSubmissions).where(eq(formSubmissions.clubId, clubId));
  await db.delete(formVersions).where(inArray(formVersions.formId, db.select({ id: forms.id }).from(forms).where(eq(forms.clubId, clubId))));
  await db.delete(documents).where(eq(documents.clubId, clubId));
  // Folders: leaves first (the parent reference is RESTRICT too), until none is left.
  for (let i = 0; i < 100; i += 1) {
    const removed = await db
      .delete(documentFolders)
      .where(and(eq(documentFolders.clubId, clubId), sql`NOT EXISTS (SELECT 1 FROM document_folders child WHERE child.parent_id = ${documentFolders.id})`))
      .returning({ id: documentFolders.id });
    if (removed.length === 0) break;
  }
  const [left] = await db.select({ n: sql<number>`count(*)::int` }).from(documentFolders).where(eq(documentFolders.clubId, clubId));
  if ((left?.n ?? 0) > 0) throw new Error("document_folders_not_empty");
}

/** Step 5: the tombstone (deletion log): counts and hashes only. Idempotent through the unique request id. */
async function stepTombstone(req: ClubDeletionRequestRow): Promise<void> {
  const snap = req.snapshot;
  if (!snap) throw new Error("snapshot_missing");
  await db
    .insert(deletedClubs)
    .values({ slugHash: snap.slugHash, requestId: req.id, memberCount: snap.memberCount, fileCount: snap.fileCount, requestedByHash: req.requestedBy ? sha256Hex(req.requestedBy) : null })
    .onConflictDoNothing({ target: deletedClubs.requestId });
}

/** Step 6: the audit trail of the club. The tombstone exists now. */
async function stepAudit(req: ClubDeletionRequestRow): Promise<void> {
  for (;;) {
    const result = await db.execute(sql`
      DELETE FROM audit_log WHERE id IN (
        SELECT id FROM audit_log WHERE club_id = ${req.clubId} OR subject_id = ${req.clubId} LIMIT 5000)`);
    if ((result.rowCount ?? 0) < 5000) break;
    await renewLease(req.id);
  }
}

/** Step 7: the founding application of the club (decision D5): evidence deleted, the row anonymised (legal form, status and dates stay). */
async function stepRegistration(req: ClubDeletionRequestRow): Promise<void> {
  const regs = await db.select({ id: clubRegistrations.id }).from(clubRegistrations).where(eq(clubRegistrations.clubId, req.clubId));
  if (regs.length === 0) return;
  const ids = regs.map((r) => r.id);
  const docs = await db.select({ key: clubRegistrationDocuments.storageKey }).from(clubRegistrationDocuments).where(inArray(clubRegistrationDocuments.registrationId, ids));
  await purgeMediaKeys(docs.map((d) => d.key));
  await db.delete(clubRegistrationDocuments).where(inArray(clubRegistrationDocuments.registrationId, ids));
  await db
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
    .where(inArray(clubRegistrations.id, ids));
}

/** Step 8: the organization; the cascade removes every club table, the account memberships and the invitations. Accounts stay. */
async function stepOrganization(req: ClubDeletionRequestRow): Promise<void> {
  await db.delete(organization).where(eq(organization.id, req.clubId));
}

/** Step 9: slug reservation, confirmation to the owner(s), final state, the working snapshot is dropped. */
async function stepFinalize(req: ClubDeletionRequestRow): Promise<void> {
  const snap = req.snapshot;
  if (!snap) throw new Error("snapshot_missing");
  const now = new Date();
  const until = new Date(now);
  until.setUTCMonth(until.getUTCMonth() + slugReservationMonths());
  const [tomb] = await db.select({ id: deletedClubs.id }).from(deletedClubs).where(eq(deletedClubs.requestId, req.id)).limit(1);
  if (!tomb) throw new Error("tombstone_missing");
  // The confirmation needs the snapshot (name, owners): queued as a job in the same transaction that clears it.
  await db.transaction(async (tx) => {
    await tx
      .insert(slugReservations)
      .values({ slugHash: snap.slugHash, until })
      .onConflictDoUpdate({ target: slugReservations.slugHash, set: { until } });
    await tx.update(deletedClubs).set({ deletedAt: now }).where(eq(deletedClubs.id, tomb.id));
    await enqueue({ type: "club_deletion_notify", payload: { requestId: req.id, kind: "confirmation", clubName: snap.clubName, ownerUserIds: snap.ownerUserIds, protocolId: tomb.id, deletedAt: now.toISOString() }, dedupeKey: `club_deletion_notify:${req.id}:confirmation` }, tx);
    await tx
      .update(clubDeletionRequests)
      .set({ status: "deleted", step: "finalize", executedAt: now, reason: null, snapshot: null, lastError: null, lockedUntil: null, nextAttemptAt: null })
      .where(eq(clubDeletionRequests.id, req.id));
    await writeAudit(tx, { eventType: "club_deletion.execute", subjectId: req.id, clubId: null, actorUserId: null, payload: { requestId: req.id, memberCount: snap.memberCount, fileCount: snap.fileCount } });
  });
}

// --- runner -------------------------------------------------------------------------------------------------------------------

export interface RunOptions {
  /** Test hook: runs after a step was persisted; throwing simulates a crash right after it. */
  afterStep?: (step: DeletionStep) => void | Promise<void>;
  now?: Date;
}

export type RunOutcome = "done" | "skipped" | "cancelled";

/**
 * Runs (or resumes) the deletion of a request. `skipped`: not due, held, cancelled, already done or another runner holds the lease.
 * On a failing step the error is recorded (`last_error`, `attempts`, `next_attempt_at`) and rethrown, so the queue retries with its
 * own backoff while the sweeper (`club_deletion_sweep`) restarts a job that went `dead`.
 */
export async function runClubDeletion(requestId: string, options: RunOptions = {}): Promise<RunOutcome> {
  const now = options.now ?? new Date();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  // Acquire: due (or running), not held, nobody else holds a valid lease.
  const [acquired] = await db
    .update(clubDeletionRequests)
    .set({ lockedUntil: leaseUntil })
    .where(
      and(
        eq(clubDeletionRequests.id, requestId),
        inArray(clubDeletionRequests.status, ["requested", "deleting"]),
        sql`${clubDeletionRequests.scheduledFor} <= ${now}`,
        or(isNull(clubDeletionRequests.lockedUntil), lt(clubDeletionRequests.lockedUntil, now)),
      ),
    )
    .returning();
  if (!acquired) return "skipped";

  let req = acquired;
  try {
    for (const step of DELETION_STEPS) {
      if (stepIndex(req.step) >= stepIndex(step)) continue;
      switch (step) {
        case "lock":
          if (!(await stepLock(req))) {
            await db.update(clubDeletionRequests).set({ lockedUntil: null }).where(eq(clubDeletionRequests.id, req.id));
            return "cancelled";
          }
          break;
        case "jobs":
          await stepJobs(req);
          break;
        case "files":
          await stepFiles(req);
          break;
        case "restrict":
          await stepRestrict(req);
          break;
        case "tombstone":
          await stepTombstone(req);
          break;
        case "audit":
          await stepAudit(req);
          break;
        case "registration":
          await stepRegistration(req);
          break;
        case "organization":
          await stepOrganization(req);
          break;
        case "finalize":
          await stepFinalize(req);
          break;
      }
      if (step !== "finalize") {
        // The snapshot is read again after the lock step stored it.
        const [next] = await db.update(clubDeletionRequests).set({ step, lastError: null, lockedUntil: new Date(Date.now() + LEASE_MS) }).where(eq(clubDeletionRequests.id, req.id)).returning();
        if (next) req = next;
      }
      await options.afterStep?.(step);
    }
    return "done";
  } catch (err) {
    const attempts = req.attempts + 1;
    const message = describeError(err);
    await db
      .update(clubDeletionRequests)
      .set({ attempts: sql`${clubDeletionRequests.attempts} + 1`, lastError: message, lockedUntil: null, nextAttemptAt: new Date(Date.now() + deletionBackoffMs(attempts)) })
      .where(and(eq(clubDeletionRequests.id, req.id), inArray(clubDeletionRequests.status, ["requested", "deleting"])));
    logger.error({ requestId: req.id, step: req.step, attempts, error: message }, "[club-deletion] step failed");
    throw err;
  }
}

/** Queue handler of `club_deletion_execute` (payload: the request id only). */
export async function handleClubDeletionExecute(job: JobContext): Promise<void> {
  const requestId = job.payload.requestId;
  if (typeof requestId !== "string") return;
  await runClubDeletion(requestId);
}

/** Schedules the execution; the dedupe key makes it safe to call from the sweeper, the platform expedite and tests. */
export async function enqueueDeletionExecute(requestId: string, suffix = ""): Promise<void> {
  await enqueue({ type: CLUB_DELETION_EXECUTE_JOB_TYPE, payload: { requestId }, dedupeKey: `${CLUB_DELETION_EXECUTE_JOB_TYPE}:${requestId}${suffix}`, maxAttempts: EXECUTE_JOB_MAX_ATTEMPTS });
}
