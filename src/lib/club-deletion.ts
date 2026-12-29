import { createHash } from "node:crypto";

import { and, count, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Context } from "hono";

import { auth } from "../auth/auth.js";
import { organization, user } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { ballots } from "../db/schema/assembly.js";
import { clubDeletionRequests, OPEN_DELETION_STATUSES, type ClubDeletionRequestRow } from "../db/schema/club-deletion.js";
import { clubExitRequests } from "../db/schema/club-exit-requests.js";
import { clubMembers } from "../db/schema/club-members.js";
import { documents } from "../db/schema/documents.js";
import { inventoryItems, inventoryLoans } from "../db/schema/inventory.js";
import { mediaFiles } from "../db/schema/media-files.js";
import { writeAudit } from "./audit.js";
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import { isOwnerRole } from "./member-protection.js";
import { todayBerlin } from "./member-lifecycle.js";

/**
 * Deleting a club at MyVerein (Wave 18 B1-B3). A request is the state: while one is `requested` / `on_hold` the club is in the
 * grace period (read-only, see `middleware/deletion-gate.ts`); cancelling it restores everything because nothing else changed.
 * The deletion job itself (B4) is not part of this module.
 */

/** Grace period in days (`CLUB_DELETION_GRACE_DAYS`, default 30, clamped to 1-90). */
export function deletionGraceDays(): number {
  const n = Number(process.env.CLUB_DELETION_GRACE_DAYS);
  return Number.isFinite(n) && n >= 1 ? Math.min(90, Math.floor(n)) : 30;
}

export const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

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
export async function assertClubNotPendingDeletion(clubId: string): Promise<void> {
  const open = await openDeletionOf(clubId);
  if (open) throw new ClubDeletionPendingError(open);
}

export function assertOwner(role: string | null | undefined): void {
  if (!isOwnerRole(role)) throw new ForbiddenError("Only the club owner may do this", { details: { code: "owner_required" } });
}

// --- Preview ---------------------------------------------------------------------------------------------------------

export interface DeletionPreview {
  graceDays: number;
  scheduledForIfRequestedNow: string;
  counts: { members: number; activeMembers: number; documents: number; files: number; fileBytes: number };
  /** Shown, never blocking (decision D4). */
  openItems: { runningBallots: number; borrowedItems: number; pendingExitRequests: number };
  /** Hints about duties to keep records: the club has to decide itself (no legal advice). */
  retentionHints: { documentsUnderRetention: number; documentsOnLegalHold: number; membersOnLegalHold: number };
}

const n = (rows: Array<{ n: number }>): number => Number(rows[0]?.n ?? 0);

/** Read-only: what would be deleted and which open matters exist. Counts only, no names. */
export async function previewDeletion(clubId: string, now = new Date()): Promise<DeletionPreview> {
  const today = todayBerlin();
  const [members, activeMembers, docs, files, runningBallots, borrowed, pendingExits, underRetention, onHold, membersOnHold] = await Promise.all([
    db.select({ n: count() }).from(clubMembers).where(eq(clubMembers.clubId, clubId)),
    db.select({ n: count() }).from(clubMembers).where(and(eq(clubMembers.clubId, clubId), isNull(clubMembers.leftAt))),
    db.select({ n: count() }).from(documents).where(eq(documents.clubId, clubId)),
    db
      .select({ n: count(), bytes: sql<number>`coalesce(sum(${mediaFiles.sizeBytes}), 0)::bigint::float8` })
      .from(mediaFiles)
      .where(and(eq(mediaFiles.clubId, clubId), isNull(mediaFiles.deletedAt))),
    db.select({ n: count() }).from(ballots).where(and(eq(ballots.clubId, clubId), eq(ballots.status, "open"))),
    db
      .select({ n: count() })
      .from(inventoryLoans)
      .innerJoin(inventoryItems, eq(inventoryItems.id, inventoryLoans.itemId))
      .where(and(eq(inventoryItems.clubId, clubId), isNull(inventoryLoans.returnedAt))),
    db
      .select({ n: count() })
      .from(clubExitRequests)
      .innerJoin(clubMembers, eq(clubMembers.id, clubExitRequests.clubMemberId))
      .where(and(eq(clubMembers.clubId, clubId), eq(clubExitRequests.status, "pending"))),
    db.select({ n: count() }).from(documents).where(and(eq(documents.clubId, clubId), gt(documents.retentionUntil, today))),
    db.select({ n: count() }).from(documents).where(and(eq(documents.clubId, clubId), eq(documents.legalHold, true))),
    db.select({ n: count() }).from(clubMembers).where(and(eq(clubMembers.clubId, clubId), sql`${clubMembers.legalHoldAt} IS NOT NULL`)),
  ]);
  const graceDays = deletionGraceDays();
  return {
    graceDays,
    scheduledForIfRequestedNow: new Date(now.getTime() + graceDays * 86_400_000).toISOString(),
    counts: { members: n(members), activeMembers: n(activeMembers), documents: n(docs), files: n(files), fileBytes: Number(files[0]?.bytes ?? 0) },
    openItems: { runningBallots: n(runningBallots), borrowedItems: n(borrowed), pendingExitRequests: n(pendingExits) },
    retentionHints: { documentsUnderRetention: n(underRetention), documentsOnLegalHold: n(onHold), membersOnLegalHold: n(membersOnHold) },
  };
}

// --- Re-authentication -----------------------------------------------------------------------------------------------

/**
 * Fresh proof of identity for the irreversible step: the current password (always) and, if the account has two-factor
 * authentication, a current TOTP code. Better Auth checks both against the session of the request; nothing is stored.
 */
export async function verifyFreshAuth(c: Context, userId: string, input: { password?: string; twoFactorCode?: string }): Promise<void> {
  if (!input.password) throw new ForbiddenError("Enter your password to confirm", { details: { code: "reauth_required" } });
  try {
    await auth.api.verifyPassword({ body: { password: input.password }, headers: c.req.raw.headers });
  } catch {
    throw new ForbiddenError("The password is not correct", { details: { code: "reauth_failed" } });
  }
  const [account] = await db.select({ twoFactorEnabled: user.twoFactorEnabled }).from(user).where(eq(user.id, userId)).limit(1);
  if (account?.twoFactorEnabled) {
    if (!input.twoFactorCode) throw new ForbiddenError("Enter your two-factor code to confirm", { details: { code: "reauth_2fa_required" } });
    try {
      await auth.api.verifyTOTP({ body: { code: input.twoFactorCode }, headers: c.req.raw.headers });
    } catch {
      throw new ForbiddenError("The two-factor code is not correct", { details: { code: "reauth_2fa_failed" } });
    }
  }
}

// --- Request / cancel ------------------------------------------------------------------------------------------------

/** Plain comparison after trimming and collapsing whitespace, so a stray space does not defeat the confirmation. */
const normalizeName = (value: string): string => value.normalize("NFC").replace(/\s+/g, " ").trim();

export async function assertConfirmName(clubId: string, confirmName: string): Promise<void> {
  const [club] = await db.select({ name: organization.name }).from(organization).where(eq(organization.id, clubId)).limit(1);
  if (!club) throw new NotFoundError("Club not found");
  if (normalizeName(club.name) !== normalizeName(confirmName)) throw new ValidationError("The club name does not match", { details: { code: "confirm_name_mismatch" } });
}

export async function requestClubDeletion(args: { clubId: string; userId: string; reason: string | null; now?: Date }): Promise<ClubDeletionRequestRow> {
  const now = args.now ?? new Date();
  const scheduledFor = new Date(now.getTime() + deletionGraceDays() * 86_400_000);
  try {
    return await db.transaction(async (tx) => {
      if (await openDeletionOf(args.clubId, tx)) throw new ConflictError("A deletion is already requested for this club", { details: { code: "deletion_already_requested" } });
      const [row] = await tx
        .insert(clubDeletionRequests)
        .values({ clubId: args.clubId, status: "requested", requestedBy: args.userId, requestedAt: now, scheduledFor, reason: args.reason })
        .returning();
      await writeAudit(tx, {
        eventType: "club_deletion.request",
        subjectId: row!.id,
        actorUserId: args.userId,
        clubId: args.clubId,
        payload: { clubId: args.clubId, requestId: row!.id, scheduledFor: scheduledFor.toISOString(), hasReason: args.reason !== null },
      });
      return row!;
    });
  } catch (err) {
    // The partial unique index is the final arbiter of a race between two owners / two tabs.
    if ((err as { code?: string } | null)?.code === "23505") throw new ConflictError("A deletion is already requested for this club", { details: { code: "deletion_already_requested" } });
    throw err;
  }
}

/** Cancels the request during the grace period (also an on-hold one). A running deletion (`deleting`) cannot be cancelled any more. */
export async function cancelClubDeletion(args: { clubId: string; userId: string; now?: Date }): Promise<ClubDeletionRequestRow> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(clubDeletionRequests)
      .set({ status: "cancelled", cancelledAt: args.now ?? new Date() })
      .where(and(eq(clubDeletionRequests.clubId, args.clubId), inArray(clubDeletionRequests.status, ["requested", "on_hold"])))
      .returning();
    if (!row) {
      const open = await openDeletionOf(args.clubId, tx);
      if (open) throw new ConflictError("The deletion is already running and cannot be cancelled", { details: { code: "deletion_running" } });
      throw new NotFoundError("No deletion is requested for this club");
    }
    await writeAudit(tx, { eventType: "club_deletion.cancel", subjectId: row.id, actorUserId: args.userId, clubId: args.clubId, payload: { clubId: args.clubId, requestId: row.id } });
    return row;
  });
}

/** What every member of the club may see: the state and the date, nothing else (no reason, no requester). */
export function shapeDeletionStatus(row: ClubDeletionRequestRow | null) {
  return row ? { pending: true, status: row.status, scheduledFor: row.scheduledFor.toISOString(), requestedAt: row.requestedAt.toISOString() } : { pending: false, status: "none", scheduledFor: null, requestedAt: null };
}
