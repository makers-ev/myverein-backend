import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, like, lt, or, sql } from "drizzle-orm";

import { member, organization, session } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { calendarFeedTokens } from "../db/schema/calendar-feed-tokens.js";
import { clubArchiveExports } from "../db/schema/club-archive.js";
import { clubDeletionProposals, clubDeletionRequests, deletedClubs, slugReservations, type ClubDeletionRequestRow, type DeletionSnapshot } from "../db/schema/club-deletion.js";
import { clubMembers } from "../db/schema/club-members.js";
import { pushTokens } from "../db/schema/communication.js";
import { documentFolders, documents } from "../db/schema/documents.js";
import { forms, formSubmissions, formVersions } from "../db/schema/forms.js";
import { jobs } from "../db/schema/jobs.js";
import { mediaFiles } from "../db/schema/media-files.js";
import { consentPurposes, consentRecords, consentTexts } from "../db/schema/privacy.js";
import { writeAudit } from "./audit.js";
import { clearDeletionTexts } from "./club-deletion.js";
import { CONFIRMATION_MAX_ATTEMPTS } from "./club-deletion-notify.js";
import { stopClubJobs } from "./club-deletion-club-jobs.js";
import { eraseRegistrations, registrationIdsOf } from "./club-deletion-registration.js";
import { deletionLeftovers } from "./club-deletion-verify.js";
import { enqueue } from "./jobs/queue.js";
import type { JobContext } from "./jobs/registry.js";
import { logger } from "./logger.js";
import { purgeClubMedia } from "./media.js";
import { isOwnerRole } from "./member-protection.js";
import { slugHash } from "./club-slug.js";
import { deletionHash } from "./deletion-hash.js";
import { CodedError, safeErrorSummary } from "./safe-error.js";

/**
 * The deletion job (Wave 18 B4): executes a due `club_deletion_requests` row. Every step is idempotent and resumable: the request
 * stores the last COMPLETED step (`step`), the started runs (`attempts`), the failed step with error class and code (`last_error`,
 * never a message: it could carry data) and the earliest next try (`next_attempt_at`, exponential backoff). While the job runs the
 * status is `deleting`: the club is unreachable for its members (`middleware/deletion-gate.ts`). One runner per request through a
 * lease (`locked_until`, owned by `lock_token`, renewed while the runner lives). The order is the one of the plan (§4); the tombstone
 * is written BEFORE the audit trail of the club is erased.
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

export const LEASE_MS = 10 * 60_000;
const HEARTBEAT_MS = 60_000;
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
  audit_log: "step audit: deleted by club_id / subject_id / payload after the tombstone was written (no foreign key: the trail outlives the club)",
  club_registrations: "step registration: proof documents, audit rows, admin notifications and mails deleted, the row anonymised (SET NULL on the club, applicant and master data cleared)",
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

const stepIndex = (step: string | null): number => (step === null ? -1 : DELETION_STEPS.indexOf(step as DeletionStep));

/** Another runner (or nobody) owns the request now: this one stops at once and touches no state. */
class LeaseLostError extends Error {
  constructor() {
    super("lease_lost");
    this.name = "LeaseLostError";
  }
}

/** The error the queue sees and stores: step, class and code only (see `safe-error.ts`). */
export class ClubDeletionStepError extends Error {
  constructor(summary: string) {
    super(summary);
    this.name = "ClubDeletionStepError";
  }
}

type RequestPatch = Partial<typeof clubDeletionRequests.$inferInsert>;

/** The request as its current runner owns it. */
const ownedBy = (req: ClubDeletionRequestRow) =>
  and(eq(clubDeletionRequests.id, req.id), eq(clubDeletionRequests.lockToken, req.lockToken ?? ""), inArray(clubDeletionRequests.status, ["requested", "deleting"]));

/** Writes to the request only while this runner still holds the lease; otherwise `LeaseLostError`. */
async function patchOwned(req: ClubDeletionRequestRow, set: RequestPatch, executor: Pick<typeof db, "update"> = db): Promise<ClubDeletionRequestRow> {
  const [row] = await executor.update(clubDeletionRequests).set(set).where(ownedBy(req)).returning();
  if (!row) throw new LeaseLostError();
  return row;
}

/** Gives the lease back, whatever the status is; false if it belongs to another runner by now. */
async function release(req: ClubDeletionRequestRow): Promise<boolean> {
  const rows = await db
    .update(clubDeletionRequests)
    .set({ lockedUntil: null, lockToken: null })
    .where(and(eq(clubDeletionRequests.id, req.id), eq(clubDeletionRequests.lockToken, req.lockToken ?? "")))
    .returning({ id: clubDeletionRequests.id });
  return rows.length > 0;
}

async function renewLease(req: ClubDeletionRequestRow): Promise<void> {
  await patchOwned(req, { lockedUntil: new Date(Date.now() + LEASE_MS) });
}

// --- steps ------------------------------------------------------------------------------------------------------------------

/**
 * Step 1: snapshot of the counts and hashes the job needs after the club is gone, status `deleting`, sessions / push tokens / feed
 * tokens. Snapshot and status change in ONE conditional statement: a cancel or hold that won the race leaves 0 rows, the job stops
 * and a cancelled request never keeps a snapshot.
 */
async function stepLock(req: ClubDeletionRequestRow, now: Date): Promise<boolean> {
  const clubId = req.clubId;
  const [org] = await db.select({ name: organization.name, slug: organization.slug }).from(organization).where(eq(organization.id, clubId)).limit(1);
  if (!org) throw new CodedError("club_not_found");
  const [members] = await db.select({ n: sql<number>`count(*)::int` }).from(clubMembers).where(eq(clubMembers.clubId, clubId));
  const [files] = await db.select({ n: sql<number>`count(*)::int` }).from(mediaFiles).where(and(eq(mediaFiles.clubId, clubId), isNull(mediaFiles.deletedAt)));
  const accounts = await db.select({ userId: member.userId, role: member.role }).from(member).where(eq(member.organizationId, clubId));
  const snapshot: DeletionSnapshot = req.snapshot ?? {
    clubName: org.name,
    slugHash: slugHash(org.slug),
    memberCount: members?.n ?? 0,
    fileCount: files?.n ?? 0,
    ownerUserIds: accounts.filter((a) => isOwnerRole(a.role)).map((a) => a.userId),
    registrationIds: await registrationIdsOf(clubId),
  };
  // The decisive switch: from here on the club is unreachable.
  const switched = await db
    .update(clubDeletionRequests)
    .set({ status: "deleting", snapshot })
    .where(and(ownedBy(req), sql`${clubDeletionRequests.scheduledFor} <= ${now}`))
    .returning({ id: clubDeletionRequests.id });
  if (switched.length === 0) return false;
  // Sessions that work inside this club lose it as their active club; people stay signed in (they may have a second club). The club itself
  // is unreachable from here on (`deletion-gate.ts`, `org-access.ts`), whatever a session says.
  await db.update(session).set({ activeOrganizationId: null }).where(eq(session.activeOrganizationId, clubId));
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

/** Step 2: the queue forgets the club; a job a worker is executing right now is waited for (`club-deletion-club-jobs.ts`). */
const stepJobs = (req: ClubDeletionRequestRow, options: RunOptions): Promise<void> => stopClubJobs(req.clubId, { waitMs: options.jobWaitMs, onWait: () => renewLease(req) });

/** Step 3: every file (disk and registry), the archive ZIPs and their rows. An I/O error fails the step, the registry row stays for the retry. */
async function stepFiles(req: ClubDeletionRequestRow): Promise<void> {
  await purgeClubMedia(req.clubId, () => renewLease(req));
  await db.delete(clubArchiveExports).where(eq(clubArchiveExports.clubId, req.clubId));
}

/** Step 4: the RESTRICT references (see `RESTRICT_TABLES`), so the cascade of the organization is not refused. */
async function stepRestrict(req: ClubDeletionRequestRow): Promise<void> {
  const clubId = req.clubId;
  await db.delete(consentRecords).where(eq(consentRecords.clubId, clubId));
  await db.delete(consentTexts).where(inArray(consentTexts.purposeId, db.select({ id: consentPurposes.id }).from(consentPurposes).where(eq(consentPurposes.clubId, clubId))));
  // The audit entries about files of a submission carry its id only (older ones have no club id): they go before the ids are gone.
  await db.delete(auditLog).where(and(like(auditLog.eventType, "form\\_submission.%"), inArray(auditLog.subjectId, db.select({ id: sql<string>`${formSubmissions.id}::text` }).from(formSubmissions).where(eq(formSubmissions.clubId, clubId)))));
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
  if ((left?.n ?? 0) > 0) throw new CodedError("document_folders_not_empty");
}

/** Step 5: the tombstone (deletion log): counts and hashes only. Idempotent through the unique request id. */
async function stepTombstone(req: ClubDeletionRequestRow): Promise<void> {
  const snap = req.snapshot;
  if (!snap) throw new CodedError("snapshot_missing");
  await db
    .insert(deletedClubs)
    .values({ slugHash: snap.slugHash, requestId: req.id, memberCount: snap.memberCount, fileCount: snap.fileCount, requestedByHash: req.requestedBy ? deletionHash("account", req.requestedBy) : null })
    .onConflictDoNothing({ target: deletedClubs.requestId });
}

/** Step 6: the audit trail of the club, also entries that only mention its id in the payload. The tombstone exists now. */
async function stepAudit(req: ClubDeletionRequestRow): Promise<void> {
  for (;;) {
    const result = await db.execute(sql`
      DELETE FROM audit_log WHERE id IN (
        SELECT id FROM audit_log WHERE club_id = ${req.clubId} OR subject_id = ${req.clubId} OR payload::text LIKE ${`%${req.clubId}%`} LIMIT 5000)`);
    if ((result.rowCount ?? 0) < 5000) break;
    await renewLease(req);
  }
}

/** Step 7: the founding application and everything stored around it before the club existed (decision D5, `club-deletion-registration.ts`). */
async function stepRegistration(req: ClubDeletionRequestRow): Promise<void> {
  await eraseRegistrations([...new Set([...(req.snapshot?.registrationIds ?? []), ...(await registrationIdsOf(req.clubId))])]);
}

/**
 * Step 8: the organization; the cascade removes every club table, the account memberships and the invitations. Accounts stay. Jobs and
 * files are purged once more right before: afterwards a payload like `{ exportId }` or a registry row no longer leads to the club.
 */
async function stepOrganization(req: ClubDeletionRequestRow, options: RunOptions): Promise<void> {
  await stepJobs(req, options);
  await stepFiles(req);
  await renewLease(req);
  await db.delete(organization).where(eq(organization.id, req.clubId));
}

/**
 * Step 9: repeats the purges that something could have written behind (files of an upload that was still running, audit entries, jobs),
 * then CHECKS that nothing is left (`deletionLeftovers`); if something is, the step fails and the request stays `deleting`. Only then:
 * slug reservation, confirmation to the owner(s), final state, the working snapshot is dropped.
 */
async function stepFinalize(req: ClubDeletionRequestRow): Promise<void> {
  const snap = req.snapshot;
  if (!snap) throw new CodedError("snapshot_missing");
  const now = new Date();
  const until = new Date(now);
  until.setUTCMonth(until.getUTCMonth() + slugReservationMonths());
  const [tomb] = await db.select({ id: deletedClubs.id }).from(deletedClubs).where(eq(deletedClubs.requestId, req.id)).limit(1);
  if (!tomb) throw new CodedError("tombstone_missing");
  await stopClubJobs(req.clubId, { onWait: () => renewLease(req) });
  await purgeClubMedia(req.clubId, () => renewLease(req));
  await stepAudit(req);
  await eraseRegistrations(snap.registrationIds ?? []);
  await db.update(session).set({ activeOrganizationId: null }).where(eq(session.activeOrganizationId, req.clubId));
  const left = await deletionLeftovers(req);
  if (left.length > 0) throw new CodedError(`leftovers: ${left.join(", ")}`);
  // The confirmation needs the snapshot (name, owners): queued as a job in the same transaction that clears it.
  await db.transaction(async (tx) => {
    await tx
      .insert(slugReservations)
      .values({ slugHash: snap.slugHash, until })
      .onConflictDoUpdate({ target: slugReservations.slugHash, set: { until } });
    await tx.update(deletedClubs).set({ deletedAt: now }).where(eq(deletedClubs.id, tomb.id));
    await enqueue(
      { type: "club_deletion_notify", payload: { requestId: req.id, kind: "confirmation", clubName: snap.clubName, ownerUserIds: snap.ownerUserIds, protocolId: tomb.id, deletedAt: now.toISOString() }, dedupeKey: `club_deletion_notify:${req.id}:confirmation`, maxAttempts: CONFIRMATION_MAX_ATTEMPTS },
      tx,
    );
    // Free texts and snapshots of this and every earlier request of the club; a proposal that still waits is pointless now.
    await tx.update(clubDeletionProposals).set({ status: "expired", decidedAt: now }).where(and(eq(clubDeletionProposals.clubId, req.clubId), eq(clubDeletionProposals.status, "pending")));
    await clearDeletionTexts(tx, { clubId: req.clubId });
    await patchOwned(req, { status: "deleted", step: "finalize", executedAt: now, reason: null, snapshot: null, lastError: null, lockedUntil: null, lockToken: null, nextAttemptAt: null }, tx);
    await writeAudit(tx, { eventType: "club_deletion.execute", subjectId: req.id, clubId: null, actorUserId: null, payload: { requestId: req.id, memberCount: snap.memberCount, fileCount: snap.fileCount } });
  });
}

// --- runner -------------------------------------------------------------------------------------------------------------------

export interface RunOptions {
  /** Test hook: runs after a step was persisted; throwing simulates a crash right after it. */
  afterStep?: (step: DeletionStep) => void | Promise<void>;
  now?: Date;
  /** How long the job step waits for running jobs of the club (default 60 s). */
  jobWaitMs?: number;
}

/**
 * `done` | `skipped` (not due, held, cancelled or already done) | `cancelled` (a cancel / hold won against the first step) |
 * `busy` (another runner holds the lease).
 */
export type RunOutcome = "done" | "skipped" | "cancelled" | "busy";

async function runStep(step: DeletionStep, req: ClubDeletionRequestRow, now: Date, options: RunOptions): Promise<boolean> {
  switch (step) {
    case "lock":
      return stepLock(req, now);
    case "jobs":
      await stepJobs(req, options);
      return true;
    case "files":
      await stepFiles(req);
      return true;
    case "restrict":
      await stepRestrict(req);
      return true;
    case "tombstone":
      await stepTombstone(req);
      return true;
    case "audit":
      await stepAudit(req);
      return true;
    case "registration":
      await stepRegistration(req);
      return true;
    case "organization":
      await stepOrganization(req, options);
      return true;
    case "finalize":
      await stepFinalize(req);
      return true;
  }
}

/**
 * Runs (or resumes) the deletion of a request. The run is counted (`attempts`) when the lease is taken, so a killed process counts
 * too. On a failing step the summary is recorded and a sanitised error is thrown: the queue retries with its own backoff, and the
 * sweeper (`club_deletion_sweep`) starts a new job when that one went `dead`.
 */
export async function runClubDeletion(requestId: string, options: RunOptions = {}): Promise<RunOutcome> {
  const now = options.now ?? new Date();
  const due = and(eq(clubDeletionRequests.id, requestId), inArray(clubDeletionRequests.status, ["requested", "deleting"]), sql`${clubDeletionRequests.scheduledFor} <= ${now}`);
  // Acquire: due (or running), not held, nobody else holds a valid lease.
  const [acquired] = await db
    .update(clubDeletionRequests)
    .set({ lockedUntil: new Date(now.getTime() + LEASE_MS), lockToken: randomUUID(), attempts: sql`${clubDeletionRequests.attempts} + 1` })
    .where(and(due, or(isNull(clubDeletionRequests.lockedUntil), lt(clubDeletionRequests.lockedUntil, now))))
    .returning();
  if (!acquired) {
    const [other] = await db.select({ id: clubDeletionRequests.id }).from(clubDeletionRequests).where(due).limit(1);
    return other ? "busy" : "skipped";
  }

  let req = acquired;
  let step: DeletionStep = "lock";
  // A long step (thousands of files, a big cascade) must not outlive its lease; a killed process stops renewing.
  const heartbeat = setInterval(() => void renewLease(acquired).catch(() => undefined), HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    for (step of DELETION_STEPS) {
      if (stepIndex(req.step) >= stepIndex(step)) continue;
      await renewLease(req);
      if (!(await runStep(step, req, now, options))) {
        await release(req);
        return "cancelled";
      }
      // `patchOwned` returns the fresh row (the snapshot stored by the lock step).
      if (step !== "finalize") req = await patchOwned(req, { step, lastError: null, lockedUntil: new Date(Date.now() + LEASE_MS) });
      await options.afterStep?.(step);
    }
    return "done";
  } catch (err) {
    if (err instanceof LeaseLostError) {
      // Still our token: the request was held or cancelled before the first step switched it. Otherwise another runner owns it.
      if (await release(req)) return "cancelled";
      logger.warn({ requestId: req.id, step }, "[club-deletion] lease lost, another runner continues");
      return "busy";
    }
    const summary = `step ${step}: ${safeErrorSummary(err)}`;
    await db
      .update(clubDeletionRequests)
      .set({ lastError: summary, lockedUntil: null, lockToken: null, nextAttemptAt: new Date(Date.now() + deletionBackoffMs(req.attempts)) })
      .where(ownedBy(req));
    logger.error({ requestId: req.id, step, attempts: req.attempts, error: summary }, "[club-deletion] step failed");
    throw new ClubDeletionStepError(summary);
  } finally {
    clearInterval(heartbeat);
  }
}

/** Queue handler of `club_deletion_execute` (payload: the request id only). A run that met a foreign lease schedules itself again for its end. */
export async function handleClubDeletionExecute(job: JobContext): Promise<void> {
  const requestId = job.payload.requestId;
  if (typeof requestId !== "string") return;
  if ((await runClubDeletion(requestId)) !== "busy") return;
  const [row] = await db.select({ lockedUntil: clubDeletionRequests.lockedUntil }).from(clubDeletionRequests).where(eq(clubDeletionRequests.id, requestId)).limit(1);
  await ensureDeletionJob(requestId, { runAt: new Date(Math.max(Date.now(), row?.lockedUntil?.getTime() ?? 0) + 1000) });
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Makes sure ONE job waits for this request; returns whether a new one was created. Finished (`done`) and `dead` jobs never block a new
 * one: the key is unique per run (`<request>:<attempts>:<time>`), the advisory lock keeps parallel callers from creating two, and the
 * lease of the request guarantees a single runner in any case. `pull`: an already waiting job runs now instead of after its backoff.
 */
export async function ensureDeletionJob(requestId: string, options: { runAt?: Date; pull?: boolean; tx?: Transaction } = {}): Promise<boolean> {
  const work = async (tx: Transaction): Promise<boolean> => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`club-deletion-job:${requestId}`}, 0))`);
    const waiting = and(eq(jobs.type, CLUB_DELETION_EXECUTE_JOB_TYPE), sql`${jobs.payload}->>'requestId' = ${requestId}`, inArray(jobs.status, ["queued", "failed"]));
    const [existing] = await tx.select({ id: jobs.id }).from(jobs).where(waiting).limit(1);
    if (existing) {
      if (options.pull) await tx.update(jobs).set({ runAt: sql`least(${jobs.runAt}, now())` }).where(waiting);
      return false;
    }
    const [row] = await tx.select({ attempts: clubDeletionRequests.attempts }).from(clubDeletionRequests).where(eq(clubDeletionRequests.id, requestId)).limit(1);
    if (!row) return false;
    const { created } = await enqueue(
      { type: CLUB_DELETION_EXECUTE_JOB_TYPE, payload: { requestId }, runAt: options.runAt, dedupeKey: `${CLUB_DELETION_EXECUTE_JOB_TYPE}:${requestId}:${row.attempts}:${Date.now()}`, maxAttempts: EXECUTE_JOB_MAX_ATTEMPTS },
      tx,
    );
    return created;
  };
  return options.tx ? work(options.tx) : db.transaction(work);
}
