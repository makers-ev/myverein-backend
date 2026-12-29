import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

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
  },
  (table) => [
    uniqueIndex("club_deletion_requests_open_club_uq").on(table.clubId).where(sql`${table.status} IN ('requested', 'on_hold', 'deleting')`),
    index("club_deletion_requests_status_scheduled_idx").on(table.status, table.scheduledFor),
    index("club_deletion_requests_club_idx").on(table.clubId),
    check("club_deletion_requests_status_chk", sql`${table.status} IN ('requested', 'cancelled', 'deleting', 'deleted', 'on_hold')`),
    check("club_deletion_requests_attempts_chk", sql`${table.attempts} >= 0`),
  ],
);

/**
 * Tombstone of a deleted club (Wave 18 B1, deletion log): metadata only -- NO name, address, slug in plain text or member data.
 * `slug_hash` is the SHA-256 of the slug (to answer "was this club deleted" for the owner / supervisory authority on request).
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
    // SHA-256 of the requesting account id (the account may be erased later; the hash still lets the owner prove it was theirs).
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
