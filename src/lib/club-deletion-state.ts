import { and, eq, inArray } from "drizzle-orm";

import { organization } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { clubDeletionRequests, OPEN_DELETION_STATUSES, type ClubDeletionRequestRow } from "../db/schema/club-deletion.js";
import { AppError } from "./errors.js";

/**
 * Read side of the deletion state (Wave 18 B2/B3), kept free of heavy imports so the public routes, the guards and the libs can use
 * it without import cycles. The workflow itself is `club-deletion.ts`, the job `club-deletion-job.ts`.
 */

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The open request (requested / on_hold / deleting) of a club, if any. */
export async function openDeletionOf(clubId: string, executor: Executor = db): Promise<ClubDeletionRequestRow | null> {
  const [row] = await executor
    .select()
    .from(clubDeletionRequests)
    .where(and(eq(clubDeletionRequests.clubId, clubId), inArray(clubDeletionRequests.status, [...OPEN_DELETION_STATUSES])))
    .limit(1);
  return row ?? null;
}

/** Member-facing deletion state of several clubs in one query (for `GET /my-clubs`, the banner). */
export async function deletionsOf(clubIds: readonly string[]): Promise<Map<string, { status: string; scheduledFor: Date }>> {
  if (clubIds.length === 0) return new Map();
  const rows = await db
    .select({ clubId: clubDeletionRequests.clubId, status: clubDeletionRequests.status, scheduledFor: clubDeletionRequests.scheduledFor })
    .from(clubDeletionRequests)
    .where(and(inArray(clubDeletionRequests.clubId, [...clubIds]), inArray(clubDeletionRequests.status, [...OPEN_DELETION_STATUSES])));
  return new Map(rows.map((r) => [r.clubId, { status: r.status, scheduledFor: r.scheduledFor }]));
}

/** `403 CLUB_DELETION_PENDING`: writing is locked while the deletion of the club is announced. */
export class ClubDeletionPendingError extends AppError {
  constructor(request: Pick<ClubDeletionRequestRow, "status" | "scheduledFor">) {
    super("CLUB_DELETION_PENDING", 403, "This club is scheduled for deletion and is read-only", {
      details: { code: "club_deletion_pending", status: request.status, scheduledFor: request.scheduledFor.toISOString() },
    });
    this.name = "ClubDeletionPendingError";
  }
}

/** For the entry points that bring NEW people or data into a club (applications, invitations): refused while the deletion is announced. */
export async function assertClubNotPendingDeletion(clubId: string, executor: Executor = db): Promise<void> {
  const open = await openDeletionOf(clubId, executor);
  if (open) throw new ClubDeletionPendingError(open);
}

/** For reading and withdrawing outside `clubGuard` (a right, open in the grace period): refused only while the deletion runs. */
export async function assertClubNotDeleting(clubId: string, executor: Executor = db): Promise<void> {
  const open = await openDeletionOf(clubId, executor);
  if (open?.status === "deleting") throw new ClubDeletionPendingError(open);
}

/** True while the club is being deleted or already gone: background work for it must stop and store nothing. */
export async function isClubBeingDeleted(clubId: string): Promise<boolean> {
  if ((await openDeletionOf(clubId))?.status === "deleting") return true;
  return (await db.select({ id: organization.id }).from(organization).where(eq(organization.id, clubId)).limit(1)).length === 0;
}

