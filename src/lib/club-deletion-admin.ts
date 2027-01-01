import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";

import { organization, user } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import {
  clubDeletionEvents,
  clubDeletionProposals,
  clubDeletionRequests,
  deletedClubs,
  OPEN_DELETION_STATUSES,
  type ClubDeletionProposalRow,
  type ClubDeletionRequestRow,
} from "../db/schema/club-deletion.js";
import { writeAudit } from "./audit.js";
import { cancelClubDeletion, deletionGraceDays, insertDeletionRequest } from "./club-deletion.js";
import { ensureDeletionJob } from "./club-deletion-job.js";
import { enqueueDeletionNotice } from "./club-deletion-notify.js";
import { ConflictError, ForbiddenError, isUniqueViolation, NotFoundError } from "./errors.js";

/**
 * Platform side of the club deletion (Wave 18 B7). Only reachable through the platform-admin guard (`routes/admin-club-deletions.ts`).
 *
 *   list / detail   open and recent requests with step, attempts, last error and "stuck", plus the pending proposals
 *   expedite        run earlier (legal request, Art. 17 GDPR), at the earliest in 48 hours and with a notice to the members; or restart a
 *                   run that is stuck; reason + audit
 *   hold / unhold   stop and resume the countdown; reason + audit; unhold never moves the date closer than 2 days
 *   cancel          the only way to stop a deletion the PLATFORM started (the owner may not)
 *   propose         deletion without a request of the club (D3): reason + a SECOND admin must confirm (four eyes)
 *   confirm         the second admin creates the normal request (grace period, notices) from the proposal
 *
 * The reasons are internal free text (`club_deletion_events.reason`, `club_deletion_proposals.reason`), never sent to members and
 * never part of an audit payload (ids only); they are cleared when the deletion is done, cancelled or the proposal is refused.
 */

/** Minimum notice of an expedited deletion: the members can still export their data. */
export const EXPEDITE_NOTICE_MS = 48 * 3_600_000;
/** Hours a proposal waits for the second admin. */
export const PROPOSAL_TTL_HOURS = 48;
/** Days of history shown next to the open requests. */
export const RECENT_DAYS = 90;
const DAY_MS = 86_400_000;
/** A lease that ended this long ago without a new run: the sweeper (every 5 minutes) should have restarted it. */
const STUCK_AFTER_MS = 15 * 60_000;

type Event = "expedite" | "hold" | "unhold" | "confirm" | "cancel";

async function recordEvent(tx: Pick<typeof db, "insert">, requestId: string, action: Event, actorUserId: string, reason: string | null): Promise<void> {
  await tx.insert(clubDeletionEvents).values({ requestId, action, actorUserId, reason });
}

async function loadRequest(id: string): Promise<ClubDeletionRequestRow> {
  const [row] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, id)).limit(1);
  if (!row) throw new NotFoundError("Deletion request not found");
  return row;
}

// --- read model -----------------------------------------------------------------------------------------------------------

export function shapeRequest(row: ClubDeletionRequestRow, extra: { clubName: string | null; protocolId: string | null; counts: { members: number; files: number } | null }, now = new Date()) {
  const running = row.status === "deleting" || (row.status === "requested" && row.scheduledFor.getTime() <= now.getTime());
  return {
    id: row.id,
    clubId: row.clubId,
    clubName: extra.clubName,
    status: row.status,
    origin: row.origin,
    requestedAt: row.requestedAt,
    scheduledFor: row.scheduledFor,
    cancelledAt: row.cancelledAt,
    executedAt: row.executedAt,
    hasReason: row.reason !== null,
    step: row.step,
    attempts: row.attempts,
    lastError: row.lastError,
    nextAttemptAt: row.nextAttemptAt,
    // Due or running, and the last run failed or its process is gone (error: step, class and code, never data). `expedite` restarts it.
    stuck: running && (row.lastError !== null || (row.lockedUntil !== null && row.lockedUntil.getTime() < now.getTime() - STUCK_AFTER_MS)),
    protocolId: extra.protocolId,
    counts: extra.counts,
  };
}

export function shapeProposal(row: ClubDeletionProposalRow, extra: { clubName: string | null; proposedByName: string | null }) {
  return {
    id: row.id,
    clubId: row.clubId,
    clubName: extra.clubName,
    status: row.status,
    reason: row.reason,
    proposedBy: row.proposedBy ? { userId: row.proposedBy, name: extra.proposedByName } : null,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    decidedAt: row.decidedAt,
    requestId: row.requestId,
  };
}

async function extrasFor(rows: ClubDeletionRequestRow[]) {
  const clubIds = [...new Set(rows.map((r) => r.clubId))];
  const names = new Map((clubIds.length ? await db.select({ id: organization.id, name: organization.name }).from(organization).where(inArray(organization.id, clubIds)) : []).map((o) => [o.id, o.name]));
  const ids = rows.map((r) => r.id);
  const tombs = new Map((ids.length ? await db.select().from(deletedClubs).where(inArray(deletedClubs.requestId, ids)) : []).map((t) => [t.requestId, t]));
  return (row: ClubDeletionRequestRow) => {
    const tomb = tombs.get(row.id);
    const snap = row.snapshot;
    return {
      clubName: names.get(row.clubId) ?? null,
      protocolId: tomb?.id ?? null,
      counts: tomb ? { members: tomb.memberCount, files: tomb.fileCount } : snap ? { members: snap.memberCount, files: snap.fileCount } : null,
    };
  };
}

/** Open requests (requested, on hold, running), the ones that ended within `RECENT_DAYS` and the proposals waiting for a second admin. */
export async function listDeletions(now = new Date()) {
  const since = new Date(now.getTime() - RECENT_DAYS * DAY_MS);
  const requests = await db
    .select()
    .from(clubDeletionRequests)
    .where(or(inArray(clubDeletionRequests.status, [...OPEN_DELETION_STATUSES]), gt(sql`coalesce(${clubDeletionRequests.executedAt}, ${clubDeletionRequests.cancelledAt}, ${clubDeletionRequests.requestedAt})`, since)))
    .orderBy(desc(clubDeletionRequests.requestedAt))
    .limit(500);
  const extras = await extrasFor(requests);
  const proposals = await db
    .select()
    .from(clubDeletionProposals)
    .where(or(eq(clubDeletionProposals.status, "pending"), gt(clubDeletionProposals.createdAt, since)))
    .orderBy(desc(clubDeletionProposals.createdAt))
    .limit(200);
  const proposalClubs = new Map((proposals.length ? await db.select({ id: organization.id, name: organization.name }).from(organization).where(inArray(organization.id, proposals.map((p) => p.clubId))) : []).map((o) => [o.id, o.name]));
  const proposers = new Map((proposals.length ? await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, proposals.flatMap((p) => (p.proposedBy ? [p.proposedBy] : [])))) : []).map((u) => [u.id, u.name]));
  return {
    requests: requests.map((r) => shapeRequest(r, extras(r), now)),
    proposals: proposals.map((p) => shapeProposal(p, { clubName: proposalClubs.get(p.clubId) ?? null, proposedByName: p.proposedBy ? (proposers.get(p.proposedBy) ?? null) : null })),
  };
}

export async function deletionDetail(id: string, now = new Date()) {
  const row = await loadRequest(id);
  const extras = await extrasFor([row]);
  const events = await db.select().from(clubDeletionEvents).where(eq(clubDeletionEvents.requestId, id)).orderBy(clubDeletionEvents.createdAt);
  const actorIds = [...new Set(events.flatMap((e) => (e.actorUserId ? [e.actorUserId] : [])))];
  const names = new Map((actorIds.length ? await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, actorIds)) : []).map((u) => [u.id, u.name]));
  return {
    ...shapeRequest(row, extras(row), now),
    events: events.map((e) => ({ action: e.action, reason: e.reason, actor: e.actorUserId ? { userId: e.actorUserId, name: names.get(e.actorUserId) ?? null } : null, createdAt: e.createdAt })),
  };
}

// --- actions on a request -------------------------------------------------------------------------------------------------

/** The admins who proposed or confirmed a deletion of the platform (accounts that are gone are not in it). */
async function decidersOf(tx: Pick<typeof db, "select">, req: ClubDeletionRequestRow): Promise<Set<string | null>> {
  const proposals = await tx.select({ by: clubDeletionProposals.proposedBy, decided: clubDeletionProposals.decidedBy }).from(clubDeletionProposals).where(eq(clubDeletionProposals.requestId, req.id));
  const confirms = await tx.select({ by: clubDeletionEvents.actorUserId }).from(clubDeletionEvents).where(and(eq(clubDeletionEvents.requestId, req.id), eq(clubDeletionEvents.action, "confirm")));
  return new Set([req.requestedBy, ...proposals.flatMap((p) => [p.by, p.decided]), ...confirms.map((e) => e.by)]);
}

/**
 * Two uses. (1) A deletion in its grace period (or on hold) runs earlier: never sooner than `EXPEDITE_NOTICE_MS` from now, the members
 * are always told the new date, and for a deletion the platform started neither the proposer nor the confirming admin may do it
 * (otherwise two people could undo the notice that four eyes granted). The sweeper starts it at the date. (2) Restart: a deletion that is
 * due or already `deleting` but has no runner (its process was killed, its job is dead) continues at once. Only a live runner answers
 * `409 deletion_running`.
 */
export async function expediteDeletion(id: string, actorId: string, reason: string, now = new Date()): Promise<ClubDeletionRequestRow> {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, id)).for("update");
    if (!current) throw new NotFoundError("Deletion request not found");
    if (!["requested", "on_hold", "deleting"].includes(current.status)) throw new ConflictError("The deletion is already finished", { details: { code: "deletion_not_open" } });
    const leased = current.lockedUntil !== null && current.lockedUntil.getTime() > now.getTime();
    if (leased) throw new ConflictError("The deletion is already running", { details: { code: "deletion_running" } });
    const restart = current.status === "deleting" || (current.status === "requested" && current.scheduledFor.getTime() <= now.getTime());
    let set: Partial<typeof clubDeletionRequests.$inferInsert> = { nextAttemptAt: null };
    if (!restart) {
      if (current.origin === "platform" && (await decidersOf(tx, current)).has(actorId)) {
        throw new ForbiddenError("An admin who did not propose or confirm the deletion has to expedite it", { details: { code: "independent_admin_required" } });
      }
      const earliest = new Date(now.getTime() + EXPEDITE_NOTICE_MS);
      if (current.status === "requested" && current.scheduledFor.getTime() <= earliest.getTime()) throw new ConflictError("The deletion is already due within the minimum notice of 48 hours", { details: { code: "deletion_already_imminent" } });
      set = { status: "requested", scheduledFor: earliest, nextAttemptAt: null };
    }
    const [updated] = await tx.update(clubDeletionRequests).set(set).where(eq(clubDeletionRequests.id, id)).returning();
    if (restart) await ensureDeletionJob(id, { pull: true, tx });
    else await enqueueDeletionNotice(id, "rescheduled", tx, `:${updated!.scheduledFor.toISOString()}:${now.getTime()}`);
    await recordEvent(tx, id, "expedite", actorId, reason);
    await writeAudit(tx, { eventType: "admin.club_deletion_expedite", subjectId: id, clubId: null, actorUserId: actorId, payload: { requestId: id } });
    return updated!;
  });
}

export async function holdDeletion(id: string, actorId: string, reason: string): Promise<ClubDeletionRequestRow> {
  return db.transaction(async (tx) => {
    const [updated] = await tx.update(clubDeletionRequests).set({ status: "on_hold" }).where(and(eq(clubDeletionRequests.id, id), eq(clubDeletionRequests.status, "requested"))).returning();
    if (!updated) {
      const current = await loadRequest(id);
      throw new ConflictError(current.status === "on_hold" ? "The deletion is already on hold" : "Only a deletion in its grace period can be put on hold", { details: { code: current.status === "on_hold" ? "deletion_already_on_hold" : "deletion_not_holdable" } });
    }
    await recordEvent(tx, id, "hold", actorId, reason);
    await writeAudit(tx, { eventType: "admin.club_deletion_hold", subjectId: id, clubId: null, actorUserId: actorId, payload: { requestId: id } });
    return updated;
  });
}

/** Resumes the countdown. The date never lies closer than 2 days after the release; when it moves, the members are told the new date. */
export async function unholdDeletion(id: string, actorId: string, reason: string, now = new Date()): Promise<ClubDeletionRequestRow> {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, id)).for("update");
    if (!current) throw new NotFoundError("Deletion request not found");
    if (current.status !== "on_hold") throw new ConflictError("The deletion is not on hold", { details: { code: "deletion_not_on_hold" } });
    const earliest = new Date(now.getTime() + 2 * DAY_MS);
    const moved = current.scheduledFor.getTime() < earliest.getTime();
    const scheduledFor = moved ? earliest : current.scheduledFor;
    const [updated] = await tx.update(clubDeletionRequests).set({ status: "requested", scheduledFor }).where(eq(clubDeletionRequests.id, id)).returning();
    await recordEvent(tx, id, "unhold", actorId, reason);
    await writeAudit(tx, { eventType: "admin.club_deletion_unhold", subjectId: id, clubId: null, actorUserId: actorId, payload: { requestId: id } });
    // Also when an earlier new date (`expedite`) may not have reached the members because of the hold; who knows it is not told twice.
    const [expedited] = await tx.select({ id: clubDeletionEvents.id }).from(clubDeletionEvents).where(and(eq(clubDeletionEvents.requestId, id), eq(clubDeletionEvents.action, "expedite"))).limit(1);
    if (moved || expedited) await enqueueDeletionNotice(id, "rescheduled", tx, `:${scheduledFor.toISOString()}:${now.getTime()}`);
    return updated!;
  });
}

/** Cancels a deletion in its grace period (also one the owner could not cancel). */
export async function cancelDeletionByPlatform(id: string, actorId: string, reason: string): Promise<ClubDeletionRequestRow> {
  const row = await loadRequest(id);
  if (row.status !== "requested" && row.status !== "on_hold") throw new ConflictError("The deletion is already running or finished", { details: { code: row.status === "deleting" ? "deletion_running" : "deletion_not_open" } });
  return cancelClubDeletion({
    clubId: row.clubId,
    userId: actorId,
    platform: {
      requestId: id,
      // The reason of the cancel itself is the one text that stays (why the platform stopped it); it goes when the club is deleted after all.
      record: async (tx) => {
        await recordEvent(tx, id, "cancel", actorId, reason);
        await writeAudit(tx, { eventType: "admin.club_deletion_cancel", subjectId: id, clubId: null, actorUserId: actorId, payload: { requestId: id } });
      },
    },
  });
}

// --- deletion without a request (four eyes) -------------------------------------------------------------------------------

export async function proposeDeletion(clubId: string, actorId: string, reason: string, now = new Date()): Promise<ClubDeletionProposalRow> {
  const [club] = await db.select({ id: organization.id }).from(organization).where(eq(organization.id, clubId)).limit(1);
  if (!club) throw new NotFoundError("Club not found");
  try {
    return await db.transaction(async (tx) => {
      const [open] = await tx.select({ id: clubDeletionRequests.id }).from(clubDeletionRequests).where(and(eq(clubDeletionRequests.clubId, clubId), inArray(clubDeletionRequests.status, [...OPEN_DELETION_STATUSES]))).limit(1);
      if (open) throw new ConflictError("A deletion is already requested for this club", { details: { code: "deletion_already_requested" } });
      const [row] = await tx
        .insert(clubDeletionProposals)
        .values({ clubId, proposedBy: actorId, reason, expiresAt: new Date(now.getTime() + PROPOSAL_TTL_HOURS * 3_600_000) })
        .returning();
      await writeAudit(tx, { eventType: "admin.club_deletion_propose", subjectId: row!.id, clubId: null, actorUserId: actorId, payload: { proposalId: row!.id } });
      return row!;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new ConflictError("A deletion proposal for this club is already waiting for confirmation", { details: { code: "proposal_pending" } });
    throw err;
  }
}

/**
 * The second admin confirms: the proposal turns into the normal request (grace period, announcement to all members, reminders).
 * The proposer cannot confirm their own proposal (`403 second_admin_required`); an expired one is gone (`409 proposal_expired`).
 */
export async function confirmProposal(proposalId: string, actorId: string, now = new Date()): Promise<{ proposal: ClubDeletionProposalRow; request: ClubDeletionRequestRow }> {
  return db.transaction(async (tx) => {
    const [proposal] = await tx.select().from(clubDeletionProposals).where(eq(clubDeletionProposals.id, proposalId)).for("update");
    if (!proposal) throw new NotFoundError("Proposal not found");
    if (proposal.status === "expired") throw new ConflictError("The proposal has expired", { details: { code: "proposal_expired" } });
    if (proposal.status !== "pending") throw new ConflictError("The proposal is already decided", { details: { code: "proposal_decided" } });
    if (proposal.proposedBy === actorId) throw new ForbiddenError("A second platform admin has to confirm the deletion", { details: { code: "second_admin_required" } });
    if (proposal.expiresAt.getTime() <= now.getTime()) throw new ConflictError("The proposal has expired", { details: { code: "proposal_expired" } });
    const [club] = await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, proposal.clubId)).limit(1);
    if (!club) throw new NotFoundError("Club not found");
    const request = await insertDeletionRequest(tx, { clubId: proposal.clubId, userId: proposal.proposedBy ?? actorId, reason: null, origin: "platform", now });
    const [decided] = await tx.update(clubDeletionProposals).set({ status: "confirmed", decidedBy: actorId, decidedAt: now, requestId: request.id }).where(eq(clubDeletionProposals.id, proposalId)).returning();
    await recordEvent(tx, request.id, "confirm", actorId, proposal.reason);
    await writeAudit(tx, { eventType: "admin.club_deletion_confirm", subjectId: request.id, clubId: null, actorUserId: actorId, payload: { proposalId, requestId: request.id } });
    return { proposal: decided!, request };
  });
}

/** Any admin (the proposer included) may withdraw / reject a pending proposal. */
export async function rejectProposal(proposalId: string, actorId: string, now = new Date()): Promise<ClubDeletionProposalRow> {
  return db.transaction(async (tx) => {
    const [row] = await tx.update(clubDeletionProposals).set({ status: "rejected", decidedBy: actorId, decidedAt: now, reason: null }).where(and(eq(clubDeletionProposals.id, proposalId), eq(clubDeletionProposals.status, "pending"))).returning();
    if (!row) {
      const [exists] = await tx.select({ id: clubDeletionProposals.id }).from(clubDeletionProposals).where(eq(clubDeletionProposals.id, proposalId)).limit(1);
      if (!exists) throw new NotFoundError("Proposal not found");
      throw new ConflictError("The proposal is already decided", { details: { code: "proposal_decided" } });
    }
    await writeAudit(tx, { eventType: "admin.club_deletion_reject", subjectId: proposalId, clubId: null, actorUserId: actorId, payload: { proposalId } });
    return row;
  });
}

export { deletionGraceDays };
