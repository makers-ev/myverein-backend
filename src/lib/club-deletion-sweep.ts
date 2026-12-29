import { and, eq, gt, isNull, lt, lte, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { clubDeletionProposals, clubDeletionRequests } from "../db/schema/club-deletion.js";
import { CLUB_DELETION_EXECUTE_JOB_TYPE, ensureDeletionJob, handleClubDeletionExecute } from "./club-deletion-job.js";
import { CLUB_DELETION_NOTIFY_JOB_TYPE, enqueueDeletionNotice, handleClubDeletionNotify, REMINDER_AFTER_REQUEST_DAYS, REMINDER_BEFORE_DATE_DAYS, scrubFinishedConfirmations } from "./club-deletion-notify.js";
import { registerJob, registerRecurringJob } from "./jobs/registry.js";

/**
 * Recurring job `club_deletion_sweep` (every 5 minutes, Wave 18 B4/B6): starts due deletions, restarts a stuck one, sends the
 * reminders to the owner and expires old platform proposals. A job is only created when none waits for the request, so a second
 * instance or a repeated run changes nothing; the counters are the jobs that were really created.
 */

export const CLUB_DELETION_SWEEP_JOB_TYPE = "club_deletion_sweep";
export const CLUB_DELETION_SWEEP_INTERVAL_MS = 5 * 60_000;

const DAY_MS = 86_400_000;

/** Jobs really created by this run (0 when one was already waiting). */
export interface DeletionSweepResult {
  started: number;
  restarted: number;
  reminders: number;
  proposalsExpired: number;
}

export async function runClubDeletionSweep(now: Date = new Date()): Promise<DeletionSweepResult> {
  const result: DeletionSweepResult = { started: 0, restarted: 0, reminders: 0, proposalsExpired: 0 };

  // Nobody works on it (no valid lease) and the backoff of a failed run is over.
  const idle = and(
    or(isNull(clubDeletionRequests.lockedUntil), lt(clubDeletionRequests.lockedUntil, now)),
    or(isNull(clubDeletionRequests.nextAttemptAt), lte(clubDeletionRequests.nextAttemptAt, now)),
  );

  // 1. The grace period is over (an on-hold request waits for the platform). Also one whose first step failed until its job was dead.
  const due = await db
    .select({ id: clubDeletionRequests.id })
    .from(clubDeletionRequests)
    .where(and(eq(clubDeletionRequests.status, "requested"), lte(clubDeletionRequests.scheduledFor, now), idle));
  for (const row of due) if (await ensureDeletionJob(row.id)) result.started += 1;

  // 2. A running deletion whose runner is gone and that has no waiting job: a fresh job continues after the last completed step.
  const stuck = await db.select({ id: clubDeletionRequests.id }).from(clubDeletionRequests).where(and(eq(clubDeletionRequests.status, "deleting"), idle));
  for (const row of stuck) if (await ensureDeletionJob(row.id)) result.restarted += 1;

  // 3. Reminders to the owner: 7 days after the request (only while the date is still more than 2 days away) and 2 days before it. The key
  // carries the date and the number of releases: after a hold the reminder is due again for the new date.
  const waiting = await db
    .select({
      id: clubDeletionRequests.id,
      requestedAt: clubDeletionRequests.requestedAt,
      scheduledFor: clubDeletionRequests.scheduledFor,
      // Raw outer reference: drizzle drops the table name of a column in a single-table select, and `id` would mean the event.
      releases: sql<number>`(SELECT count(*)::int FROM club_deletion_events e WHERE e.request_id = club_deletion_requests.id AND e.action = 'unhold')`,
    })
    .from(clubDeletionRequests)
    .where(and(eq(clubDeletionRequests.status, "requested"), gt(clubDeletionRequests.scheduledFor, now)));
  for (const row of waiting) {
    const untilDate = row.scheduledFor.getTime() - now.getTime();
    const key = `:${row.scheduledFor.toISOString()}:${row.releases}`;
    if (untilDate <= REMINDER_BEFORE_DATE_DAYS * DAY_MS) {
      if (await enqueueDeletionNotice(row.id, "reminder_2d", db, key)) result.reminders += 1;
    } else if (now.getTime() - row.requestedAt.getTime() >= REMINDER_AFTER_REQUEST_DAYS * DAY_MS) {
      if (await enqueueDeletionNotice(row.id, "reminder_7d", db, key)) result.reminders += 1;
    }
  }

  // 4. A proposal nobody confirmed in time.
  const expired = await db
    .update(clubDeletionProposals)
    .set({ status: "expired", decidedAt: now, reason: null })
    .where(and(eq(clubDeletionProposals.status, "pending"), lt(clubDeletionProposals.expiresAt, now)))
    .returning({ id: clubDeletionProposals.id });
  result.proposalsExpired = expired.length;

  // 5. Confirmation jobs that ended without their handler keep no club name.
  await scrubFinishedConfirmations();
  return result;
}

/** Registers the three handlers (called from `registerAllJobs`). */
export function registerClubDeletionJobs(): void {
  registerJob(CLUB_DELETION_EXECUTE_JOB_TYPE, handleClubDeletionExecute);
  registerJob(CLUB_DELETION_NOTIFY_JOB_TYPE, handleClubDeletionNotify);
  registerRecurringJob({ type: CLUB_DELETION_SWEEP_JOB_TYPE, intervalMs: CLUB_DELETION_SWEEP_INTERVAL_MS }, async () => {
    await runClubDeletionSweep();
  });
}
