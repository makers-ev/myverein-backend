import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { user } from "../../auth/auth-schema.js";

/**
 * Account exports a platform admin had mailed to a user (`POST /admin/data-export/:userId`): who asked, when and why. Never the
 * exported data; whether the mail went out is the delivery row with `ref_id` = this id. Goes with the account, otherwise after
 * three years (`lib/retention.ts`).
 */
export const accountExportRequests = pgTable(
  "account_export_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    requestedBy: text("requested_by").references(() => user.id, { onDelete: "set null" }),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("account_export_requests_user_idx").on(table.userId, table.createdAt), index("account_export_requests_created_idx").on(table.createdAt)],
);

export type AccountExportRequestRow = typeof accountExportRequests.$inferSelect;
