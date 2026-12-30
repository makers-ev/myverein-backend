import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { organization, user } from "../../auth/auth-schema.js";

export const ARCHIVE_EXPORT_STATUSES = ["queued", "running", "ready", "failed", "expired"] as const;
export type ArchiveExportStatus = (typeof ARCHIVE_EXPORT_STATUSES)[number];

/**
 * Club archive export (Wave 18 B3): one row per requested ZIP of the club's data (members, documents, minutes, ...). The ZIP
 * itself lives ONLY in the central media layer (`media_files`, `owner_type = club_archive`, sensitive); this row references it by
 * `storage_key` (a key, never a URL). A ready archive is removed after `ARCHIVE_EXPORT_TTL_DAYS` (default 7) by the job
 * `club_archive_sweep` (`status = expired`, key cleared). `error_code` is a short code, never a message with data.
 */
export const clubArchiveExports = pgTable(
  "club_archive_exports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clubId: text("club_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    requestedBy: text("requested_by").references(() => user.id, { onDelete: "set null" }),
    status: text("status").notNull().default("queued"),
    storageKey: text("storage_key"),
    sizeBytes: integer("size_bytes"),
    fileCount: integer("file_count"),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (table) => [
    index("club_archive_exports_club_idx").on(table.clubId, table.createdAt),
    index("club_archive_exports_status_expires_idx").on(table.status, table.expiresAt),
    check("club_archive_exports_status_chk", sql`${table.status} IN ('queued', 'running', 'ready', 'failed', 'expired')`),
  ],
);

export type ClubArchiveExportRow = typeof clubArchiveExports.$inferSelect;
