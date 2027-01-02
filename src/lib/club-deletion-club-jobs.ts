import { and, or, sql, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { jobs } from "../db/schema/jobs.js";
import { CodedError } from "./safe-error.js";

/**
 * The queue of a club that is being deleted (Wave 18 review B3). Job payloads name a club directly (`clubId`) or only through one of its
 * rows; `PAYLOAD_KEYS` maps every such key to the table that knows the club. A test runs over all registered job types: a new type has
 * to be listed in `JOB_CLUB_SCOPE`, so a payload shape cannot be forgotten here.
 */

/** Payload key -> subquery with the ids (as text) of that kind which belong to the club. */
const PAYLOAD_KEYS: Readonly<Record<string, (clubId: string) => SQL>> = {
  exportId: (c) => sql`SELECT id::text FROM club_archive_exports WHERE club_id = ${c}`,
  jobId: (c) => sql`SELECT id::text FROM render_jobs WHERE club_id = ${c}`,
  ballotId: (c) => sql`SELECT id::text FROM ballots WHERE club_id = ${c}`,
  announcementId: (c) => sql`SELECT id::text FROM club_announcements WHERE club_id = ${c}`,
  deliveryId: (c) => sql`SELECT id::text FROM message_deliveries WHERE club_id = ${c}`,
  documentId: (c) => sql`SELECT id::text FROM documents WHERE club_id = ${c}`,
  eventId: (c) => sql`SELECT e.id::text FROM events e JOIN calendars k ON k.id = e.calendar_id WHERE k.club_id = ${c}`,
  roleId: (c) => sql`SELECT r.id::text FROM club_roles r JOIN member m ON m.id = r.member_id WHERE m.organization_id = ${c}`,
  clubMemberId: (c) => sql`SELECT id::text FROM club_members WHERE club_id = ${c}`,
  memberId: (c) => sql`SELECT id::text FROM club_members WHERE club_id = ${c} UNION ALL SELECT id FROM member WHERE organization_id = ${c}`,
};

/** How each job type that is not a recurring sweep refers to a club: a payload key, `deliveryIds`, or `platform` (no club data). */
export const JOB_CLUB_SCOPE: Readonly<Record<string, "clubId" | "deliveryIds" | "platform" | "request" | keyof typeof PAYLOAD_KEYS>> = {
  "notify.email": "deliveryId",
  "notify.push": "deliveryIds",
  "notify.push_receipts": "platform", // ticket id and push token id only
  "admin-notification.push": "platform", // id of a platform notification only
  render_pdf: "jobId",
  "announcement.publish": "announcementId",
  notify_event_changed: "clubId",
  notify_reminder: "clubId",
  age_transition_member_notify: "clubId",
  majority_notify: "clubId",
  exit_effective_notify: "clubId",
  ballot_notify: "ballotId",
  term_notify: "roleId",
  dpa_version_notify: "platform",
  club_archive_export: "exportId",
  club_deletion_execute: "request",
  club_deletion_notify: "request",
};

/** Jobs that belong to the club, whatever their status; the jobs of the deletion itself are never part of it. */
export function clubJobs(clubId: string): SQL {
  return and(
    sql`${jobs.type} NOT LIKE 'club_deletion%'`,
    or(
      sql`position(${clubId} in ${jobs.payload}::text) > 0`,
      ...Object.entries(PAYLOAD_KEYS).map(([key, ids]) => sql`${jobs.payload}->>${key}::text IN (${ids(clubId)})`),
      sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${jobs.payload}->'deliveryIds') = 'array' THEN ${jobs.payload}->'deliveryIds' ELSE '[]'::jsonb END) AS d(id)
        WHERE d.id IN (SELECT id::text FROM message_deliveries WHERE club_id = ${clubId}))`,
    ),
  )!;
}

export interface StopOptions {
  /** How long a job that is running right now may take to finish before the step fails (and is retried by the queue). */
  waitMs?: number;
  pollMs?: number;
  /** Lease renewal of the deletion, called while waiting. */
  onWait?: () => Promise<void>;
}

/**
 * Deletes every job of the club and waits for the ones a worker is executing right now (an archive build must not write a file behind the
 * back of the next steps). A `running` job with an expired lease belongs to a dead worker and is deleted as well. Throws
 * `club_jobs_running` when one is still running after `waitMs`.
 */
export async function stopClubJobs(clubId: string, options: StopOptions = {}): Promise<void> {
  const deadline = Date.now() + (options.waitMs ?? 60_000);
  const mine = clubJobs(clubId);
  for (;;) {
    await db.delete(jobs).where(and(mine, sql`(${jobs.status} <> 'running' OR ${jobs.lockedUntil} IS NULL OR ${jobs.lockedUntil} < now())`));
    const [running] = await db.select({ n: sql<number>`count(*)::int` }).from(jobs).where(mine);
    if ((running?.n ?? 0) === 0) return;
    if (Date.now() >= deadline) throw new CodedError("club_jobs_running");
    await options.onWait?.();
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 500));
  }
}
