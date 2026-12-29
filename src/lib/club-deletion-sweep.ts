import { and, eq, gt, isNull, lt, lte, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { clubDeletionProposals, clubDeletionRequests } from "../db/schema/club-deletion.js";
import { CLUB_DELETION_EXECUTE_JOB_TYPE, enqueueDeletionExecute, handleClubDeletionExecute } from "./club-deletion-job.js";
import { CLUB_DELETION_NOTIFY_JOB_TYPE, enqueueDeletionNotice, handleClubDeletionNotify, REMINDER_AFTER_REQUEST_DAYS, REMINDER_BEFORE_DATE_DAYS } from "./club-deletion-notify.js";
import { registerJob, registerRecurringJob } from "./jobs/registry.js";

/**
 * Recurring job `club_deletion_sweep` (every 5 minutes, Wave 18 B4/B6): starts due deletions, restarts a stuck one, sends the
 * reminders to the owner and expires old platform proposals. Everything it schedules is deduplicated, so a second instance or a
 * repeated run changes nothing.
 */

export const CLUB_DELETION_SWEEP_JOB_TYPE = "club_deletion_sweep";
export const CLUB_DELETION_SWEEP_INTERVAL_MS = 5 * 60_000;

const DAY_MS = 86_400_000;

export interface DeletionSweepResult {
  started: number;
  restarted: number;
  reminders: number;
  proposalsExpired: number;
}

export async function runClubDeletionSweep(now: Date = new Date()): Promise<DeletionSweepResult> {
  const result: DeletionSweepResult = { started: 0, restarted: 0, reminders: 0, proposalsExpired: 0 };

  // 1. The grace period is over (an on-hold request waits for the platform).
  const due = await db
    .select({ id: clubDeletionRequests.id })
    .from(clubDeletionRequests)
    .where(and(eq(clubDeletionRequests.status, "requested"), lte(clubDeletionRequests.scheduledFor, now)));
  for (const row of due) {
    await enqueueDeletionExecute(row.id);
    result.started += 1;
  }

  // 2. A running deletion whose runner is gone (lease expired) and whose backoff is over: a fresh job for the next attempt.
  const stuck = await db
    .select({ id: clubDeletionRequests.id, attempts: clubDeletionRequests.attempts })
    .from(clubDeletionRequests)
    .where(
      and(
        eq(clubDeletionRequests.status, "deleting"),
        or(isNull(clubDeletionRequests.lockedUntil), lt(clubDeletionRequests.lockedUntil, now)),
        or(isNull(clubDeletionRequests.nextAttemptAt), lte(clubDeletionRequests.nextAttemptAt, now)),
      ),
    );
  for (const row of stuck) {
    await enqueueDeletionExecute(row.id, `:${row.attempts}`);
    result.restarted += 1;
  }

  // 3. Reminders to the owner: 7 days after the request (only while the date is still more than 2 days away) and 2 days before it.
  const waiting = await db
    .select({ id: clubDeletionRequests.id, requestedAt: clubDeletionRequests.requestedAt, scheduledFor: clubDeletionRequests.scheduledFor })
    .from(clubDeletionRequests)
    .where(and(eq(clubDeletionRequests.status, "requested"), gt(clubDeletionRequests.scheduledFor, now)));
  for (const row of waiting) {
    const untilDate = row.scheduledFor.getTime() - now.getTime();
    if (untilDate <= REMINDER_BEFORE_DATE_DAYS * DAY_MS) {
      await enqueueDeletionNotice(row.id, "reminder_2d");
      result.reminders += 1;
    } else if (now.getTime() - row.requestedAt.getTime() >= REMINDER_AFTER_REQUEST_DAYS * DAY_MS) {
      await enqueueDeletionNotice(row.id, "reminder_7d");
      result.reminders += 1;
    }
  }

  // 4. A proposal nobody confirmed in time.
  const expired = await db
    .update(clubDeletionProposals)
    .set({ status: "expired", decidedAt: now })
    .where(and(eq(clubDeletionProposals.status, "pending"), lt(clubDeletionProposals.expiresAt, now)))
    .returning({ id: clubDeletionProposals.id });
  result.proposalsExpired = expired.length;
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
