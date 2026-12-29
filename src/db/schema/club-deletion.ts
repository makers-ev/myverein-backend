import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { user } from "../../auth/auth-schema.js";

export const CLUB_DELETION_STATUSES = ["requested", "cancelled", "deleting", "deleted", "on_hold"] as const;
export type ClubDeletionStatus = (typeof CLUB_DELETION_STATUSES)[number];

/** Statuses of a request that is still "open": the club is in the grace period (or being deleted) and locked for writing. */
export const OPEN_DELETION_STATUSES = ["requested", "on_hold", "deleting"] as const;

/**
 * Deletion request of a club (Wave 18 B1). `club_id` is a PLAIN column without a foreign key on purpose: the row (the log of
 * the deletion) must survive `DELETE FROM organization`, otherwise it would vanish with the club it documents. At most one open
 * request (requested / on_hold / deleting) per club. `reason` is internal free text of the owner and is cleared when the
 * deletion is executed; `step` / `last_error` / `attempts` belong to the deletion job (resumable, never personal data).
 * `requested_by` is an id (set null when the account goes away).
 */
export const clubDeletionRequests = pgTable(
  "club_deletion_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clubId: text("club_id").notNull(),
    status: text("status").notNull().default("requested"),
    requestedBy: text("requested_by").references(() => user.id, { onDelete: "set null" }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    executedAt: timestamp("executed_at", { withTimezone: true }),
    reason: text("reason"),
    step: text("step"),
    lastError: text("last_error"),
    attempts: integer("attempts").notNull().default(0),
    // Wave 18 B4: who started it ("owner" = the club's owner, "platform" = confirmed by two platform admins, D3).
    origin: text("origin").notNull().default("owner"),
    // Lease of the deletion job (one runner per request) and the earliest next try after a failed step (backoff).
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    // Random token of the runner that holds the lease: only it may renew, persist a step or release (a runner that lost the lease stops).
    lockToken: text("lock_token"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    // What the job has to carry across the deletion of the organization (counts, hashes, the name for the confirmation mail); cleared when done.
    snapshot: jsonb("snapshot").$type<DeletionSnapshot>(),
  },
  (table) => [
    uniqueIndex("club_deletion_requests_open_club_uq").on(table.clubId).where(sql`${table.status} IN ('requested', 'on_hold', 'deleting')`),
    index("club_deletion_requests_status_scheduled_idx").on(table.status, table.scheduledFor),
    index("club_deletion_requests_club_idx").on(table.clubId),
    check("club_deletion_requests_status_chk", sql`${table.status} IN ('requested', 'cancelled', 'deleting', 'deleted', 'on_hold')`),
    check("club_deletion_requests_attempts_chk", sql`${table.attempts} >= 0`),
    check("club_deletion_requests_origin_chk", sql`${table.origin} IN ('owner', 'platform')`),
  ],
);

/** Working data of the deletion job (never kept after the deletion: `club_deletion_requests.snapshot` is nulled when the job is done). */
export interface DeletionSnapshot {
  clubName: string;
  slugHash: string;
  memberCount: number;
  fileCount: number;
  /** Accounts of the owners at the start: they get the confirmation e-mail. */
  ownerUserIds: string[];
  /** Founding applications of the club (the approved one and earlier rejected ones); their storage prefixes are checked again at the end. */
  registrationIds?: string[];
}

/**
 * Platform actions on a deletion (Wave 18 B7): propose, confirm, expedite, hold, unhold -- always with a reason. No foreign key to
 * the club (the row documents the deletion and outlives it, like the request); retained like the request (retention category
 * `club_deletion_log`). The reason is internal free text of a platform admin, never sent to members.
 */
export const clubDeletionEvents = pgTable(
  "club_deletion_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => clubDeletionRequests.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("club_deletion_events_request_idx").on(table.requestId, table.createdAt), check("club_deletion_events_action_chk", sql`${table.action} IN ('expedite', 'hold', 'unhold', 'confirm', 'cancel')`)],
);

export const DELETION_PROPOSAL_STATUSES = ["pending", "confirmed", "rejected", "expired"] as const;

/**
 * Deletion of a club by the platform without a request of the club (decision D3): needs a reason and a second platform admin
 * (four eyes). A proposal does NOT lock the club; only the confirmation creates the normal request (grace period, notifications).
 * No foreign key to the club (the proposal documents the deletion and outlives it); `club_id` is cleared by nothing, the row is
 * metadata (ids, the reason of the admin) and follows the retention category `club_deletion_log`.
 */
export const clubDeletionProposals = pgTable(
  "club_deletion_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clubId: text("club_id").notNull(),
    proposedBy: text("proposed_by").references(() => user.id, { onDelete: "set null" }),
    // Free text of the admin; mandatory in the API, cleared when the deletion is done, cancelled or the proposal is refused.
    reason: text("reason"),
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedBy: text("decided_by").references(() => user.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    requestId: uuid("request_id").references(() => clubDeletionRequests.id, { onDelete: "set null" }),
  },
  (table) => [
    uniqueIndex("club_deletion_proposals_pending_club_uq").on(table.clubId).where(sql`${table.status} = 'pending'`),
    index("club_deletion_proposals_status_idx").on(table.status, table.createdAt),
    check("club_deletion_proposals_status_chk", sql`${table.status} IN ('pending', 'confirmed', 'rejected', 'expired')`),
  ],
);

export type ClubDeletionEventRow = typeof clubDeletionEvents.$inferSelect;
export type ClubDeletionProposalRow = typeof clubDeletionProposals.$inferSelect;

/**
 * Tombstone of a deleted club (Wave 18 B1, deletion log): metadata only -- NO name, address, slug in plain text or member data.
 * `slug_hash` is a keyed hash (HMAC-SHA256, `lib/deletion-hash.ts`) of the slug (to answer "was this club deleted" for the owner / supervisory authority on request).
 */
export const deletedClubs = pgTable(
  "deleted_clubs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slugHash: text("slug_hash").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull().defaultNow(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => clubDeletionRequests.id, { onDelete: "restrict" }),
    memberCount: integer("member_count").notNull().default(0),
    fileCount: integer("file_count").notNull().default(0),
    // Keyed hash (HMAC-SHA256) of the requesting account id (the account may be erased later; the hash still lets the owner prove it was theirs).
    requestedByHash: text("requested_by_hash"),
  },
  (table) => [uniqueIndex("deleted_clubs_request_uq").on(table.requestId), index("deleted_clubs_slug_hash_idx").on(table.slugHash)],
);

/** A club slug stays reserved after the deletion (Wave 18 D6, 12 months): nobody can found a club under the old address. */
export const slugReservations = pgTable(
  "slug_reservations",
  {
    slugHash: text("slug_hash").primaryKey(),
    until: timestamp("until", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("slug_reservations_until_idx").on(table.until)],
);

export type ClubDeletionRequestRow = typeof clubDeletionRequests.$inferSelect;
export type DeletedClubRow = typeof deletedClubs.$inferSelect;
export type SlugReservationRow = typeof slugReservations.$inferSelect;
