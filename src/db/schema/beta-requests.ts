import { sql } from "drizzle-orm";
import { boolean, check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { user } from "../../auth/auth-schema.js";

export const BETA_REQUEST_STATUSES = ["pending", "accepting", "accepted", "declined"] as const;
export type BetaRequestStatus = (typeof BETA_REQUEST_STATUSES)[number];

/**
 * Requests for beta access (Wave 21): sent from the public website, decided by a platform admin. A request is NOT an account:
 * accepting creates the account and mails the initial password straight away (the password is never stored). `accepting` is the
 * short-lived claim while an admin accepts (double click / two admins; `decided_at` holds the claim time until the decision, a claim older than 10 minutes is repaired, see `lib/beta-requests.ts`). Personal data of non-members: removed by the retention rules
 * `beta_requests_open` (pending/declined) and `beta_requests_accepted` (the account itself is the outcome).
 */
export const betaRequests = pgTable(
  "beta_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    // Lower-cased.
    email: text("email").notNull(),
    referral: text("referral"),
    status: text("status").notNull().default("pending"),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    // Plain id without a foreign key: deleting the admin account must not touch the record.
    decidedBy: text("decided_by"),
    credentialsSentAt: timestamp("credentials_sent_at", { withTimezone: true }),
    // Short code only (e.g. `send_failed`), never an address, a password or a mail text.
    mailError: text("mail_error"),
    declineMailSent: boolean("decline_mail_sent").notNull().default(false),
  },
  (table) => [
    // At most one open request per address.
    uniqueIndex("beta_requests_open_email_uq").on(table.email).where(sql`${table.status} IN ('pending', 'accepting')`),
    index("beta_requests_status_created_idx").on(table.status, table.createdAt),
    check("beta_requests_status_check", sql`${table.status} IN ('pending', 'accepting', 'accepted', 'declined')`),
    check("beta_requests_email_lower_check", sql`${table.email} = lower(${table.email})`),
  ],
);

export type BetaRequestRow = typeof betaRequests.$inferSelect;
