import { relations } from "drizzle-orm";
import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { organization } from "../../auth/auth-schema.js";

/** Who may see a club link: the same three levels as location wifi/links (`gast` < `mitglied` < `vorstand`). */
export const CLUB_LINK_VISIBILITIES = ["gast", "mitglied", "vorstand"] as const;
export type ClubLinkVisibility = (typeof CLUB_LINK_VISIBILITIES)[number];

/** Neutral categories (the app/website pick a generic symbol per category; no brand logos). */
export const CLUB_LINK_CATEGORIES = ["cloud", "social", "website", "chat", "shop", "video", "other"] as const;
export type ClubLinkCategory = (typeof CLUB_LINK_CATEGORIES)[number];

/** Club-wide links (club cloud, social media, website, ...), shown under Verein > Vereinsinfo. Wave 20; the URL is never fetched by the server. */
export const clubLinks = pgTable(
  "club_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clubId: text("club_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    // Normalised by `externalUrlSchema` (https, mailto, tel). May hold a secret share link: never logged, never in the audit payload.
    url: text("url").notNull(),
    category: text("category").notNull().default("other"),
    visibility: text("visibility").notNull().default("mitglied"),
    sortOrder: integer("sort_order").notNull().default(0),
    // Plain id without a foreign key: deleting the account must never be blocked by, or cascade into, a club's links.
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("club_links_club_sort_idx").on(table.clubId, table.sortOrder)],
);

export const clubLinksRelations = relations(clubLinks, ({ one }) => ({
  club: one(organization, { fields: [clubLinks.clubId], references: [organization.id] }),
}));

export type ClubLinkRow = typeof clubLinks.$inferSelect;
export type NewClubLinkRow = typeof clubLinks.$inferInsert;
