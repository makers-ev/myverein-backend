import { zValidator } from "@hono/zod-validator";
import { and, asc, count, eq, inArray, max, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

import { db } from "../db/client.js";
import { CLUB_LINK_CATEGORIES, CLUB_LINK_VISIBILITIES, clubLinks, type ClubLinkRow, type ClubLinkVisibility } from "../db/schema/club-links.js";
import { writeAudit } from "../lib/audit.js";
import { hasClubPermission } from "../lib/club-permissions.js";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../lib/errors.js";
import { externalUrlSchema } from "../lib/safe-external-url.js";
import { cleanText } from "../lib/text-policy.js";
import { clubGuard, type ClubEnv } from "../middleware/club-guard.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { sessionGuard } from "../middleware/session-guard.js";

/**
 * Club-wide links (Wave 20): club cloud, social media, website, chat, shop, video room -- shown under Verein > Vereinsinfo.
 * `GET /clubs/:clubId/links` for every member, writes with `club_info:write`. Visibility (`gast` < `mitglied` < `vorstand`) is a
 * serverside `WHERE`, never a fetch-then-filter step. External guests (`member.role = guest`, e.g. guardians) see `gast` links only;
 * `vorstand` links need `club_info:write`. The server never fetches a link, and the address (which can be a secret share link) is
 * never part of an audit payload.
 */
export const clubLinkRoutes = new Hono<ClubEnv>();

export const MAX_CLUB_LINKS = 30;

clubLinkRoutes.use("/:clubId/links/*", rateLimit({ windowMs: 60_000, max: 120 }));
clubLinkRoutes.use("/:clubId/links/*", sessionGuard);
clubLinkRoutes.use("/:clubId/links/*", clubGuard);

type Ctx = { get(key: "membership"): { role: string }; get(key: "clubRoleTypes"): string[]; get(key: "clubId"): string; get(key: "user"): { id: string } };

function canWrite(c: Pick<Ctx, "get">): boolean {
  return c.get("membership").role !== "guest" && hasClubPermission(c.get("clubRoleTypes"), "club_info:write");
}

function requireWrite(c: Pick<Ctx, "get">): void {
  if (!canWrite(c)) throw new ForbiddenError("Missing club_info:write permission");
}

function readableVisibilities(c: Pick<Ctx, "get">): ClubLinkVisibility[] {
  if (c.get("membership").role === "guest") return ["gast"];
  return canWrite(c) ? [...CLUB_LINK_VISIBILITIES] : ["gast", "mitglied"];
}

/** Readers get what they need to show and open the link; only editors also see the visibility level. */
function shape(row: ClubLinkRow, editor: boolean) {
  return { id: row.id, title: row.title, url: row.url, category: row.category, sortOrder: row.sortOrder, ...(editor ? { visibility: row.visibility } : {}) };
}

const invalid = (result: { success: boolean; error?: { issues: unknown } }) => {
  if (!result.success) throw new ValidationError("Invalid request body", { details: result.error?.issues });
};

const titleField = cleanText(z.string().trim().min(1).max(80));
const categoryField = z.enum(CLUB_LINK_CATEGORIES);
const visibilityField = z.enum(CLUB_LINK_VISIBILITIES);

const createSchema = z.object({
  title: titleField,
  url: externalUrlSchema,
  category: categoryField.default("other"),
  visibility: visibilityField.default("mitglied"),
});

const updateSchema = z.object({
  title: titleField.optional(),
  url: externalUrlSchema.optional(),
  category: categoryField.optional(),
  visibility: visibilityField.optional(),
});

/** A malformed id is "not found", not a database error (uuid column). */
function linkIdParam(raw: string): string {
  if (!z.uuid().safeParse(raw).success) throw new NotFoundError("Link not found");
  return raw;
}

const orderSchema = z.object({ ids: z.array(z.uuid()).min(1).max(MAX_CLUB_LINKS) });

clubLinkRoutes.get("/:clubId/links", async (c) => {
  const clubId = c.get("clubId");
  const rows = await db
    .select()
    .from(clubLinks)
    .where(and(eq(clubLinks.clubId, clubId), inArray(clubLinks.visibility, readableVisibilities(c))))
    .orderBy(asc(clubLinks.sortOrder), asc(clubLinks.createdAt));
  const editor = canWrite(c);
  c.header("Cache-Control", "private, no-store");
  return c.json({ data: rows.map((r) => shape(r, editor)) });
});

clubLinkRoutes.post("/:clubId/links", zValidator("json", createSchema, invalid), async (c) => {
  requireWrite(c);
  const clubId = c.get("clubId");
  const body = c.req.valid("json");

  const row = await db.transaction(async (tx) => {
    // One writer per club at a time, so the limit and the sort position cannot race.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`club_links:${clubId}`}))`);
    const [{ total, top }] = await tx.select({ total: count(), top: max(clubLinks.sortOrder) }).from(clubLinks).where(eq(clubLinks.clubId, clubId));
    if (total >= MAX_CLUB_LINKS) throw new ConflictError("Too many links", { details: { code: "link_limit_reached", limit: MAX_CLUB_LINKS } });
    const [created] = await tx
      .insert(clubLinks)
      .values({ clubId, title: body.title, url: body.url, category: body.category, visibility: body.visibility, sortOrder: (top ?? -1) + 1, createdBy: c.get("user").id })
      .returning();
    await writeAudit(tx, { eventType: "club_link.create", subjectId: created!.id, payload: { clubId, category: created!.category, visibility: created!.visibility } });
    return created!;
  });
  return c.json({ data: shape(row, true) }, 201);
});

// Registered before "/:linkId" so "order" is never read as an id.
clubLinkRoutes.put("/:clubId/links/order", zValidator("json", orderSchema, invalid), async (c) => {
  requireWrite(c);
  const clubId = c.get("clubId");
  const { ids } = c.req.valid("json");
  if (new Set(ids).size !== ids.length) throw new ValidationError("ids must not repeat");

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`club_links:${clubId}`}))`);
    const existing = await tx.select({ id: clubLinks.id }).from(clubLinks).where(eq(clubLinks.clubId, clubId));
    const have = new Set(existing.map((r) => r.id));
    if (have.size !== ids.length || !ids.every((id) => have.has(id))) throw new ValidationError("ids must list every link of the club exactly once");
    for (const [index, id] of ids.entries()) {
      await tx.update(clubLinks).set({ sortOrder: index }).where(and(eq(clubLinks.id, id), eq(clubLinks.clubId, clubId)));
    }
    await writeAudit(tx, { eventType: "club_link.reorder", payload: { clubId, count: ids.length } });
  });
  return c.json({ ok: true });
});

clubLinkRoutes.patch("/:clubId/links/:linkId", zValidator("json", updateSchema, invalid), async (c) => {
  requireWrite(c);
  const clubId = c.get("clubId");
  const linkId = linkIdParam(c.req.param("linkId"));
  const body = c.req.valid("json");

  const existing = await db.query.clubLinks.findFirst({ where: and(eq(clubLinks.id, linkId), eq(clubLinks.clubId, clubId)) });
  if (!existing) throw new NotFoundError("Link not found");

  const changes = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
  if (Object.keys(changes).length === 0) return c.json({ data: shape(existing, true) });

  const row = await db.transaction(async (tx) => {
    const [updated] = await tx.update(clubLinks).set({ ...changes, updatedAt: new Date() }).where(and(eq(clubLinks.id, linkId), eq(clubLinks.clubId, clubId))).returning();
    // Deleted between the lookup above and this update.
    if (!updated) throw new NotFoundError("Link not found");
    await writeAudit(tx, { eventType: "club_link.update", subjectId: linkId, payload: { clubId, changedFields: Object.keys(changes).sort() } });
    return updated;
  });
  return c.json({ data: shape(row, true) });
});

clubLinkRoutes.delete("/:clubId/links/:linkId", async (c) => {
  requireWrite(c);
  const clubId = c.get("clubId");
  const linkId = linkIdParam(c.req.param("linkId"));
  const deleted = await db.transaction(async (tx) => {
    const rows = await tx.delete(clubLinks).where(and(eq(clubLinks.id, linkId), eq(clubLinks.clubId, clubId))).returning({ id: clubLinks.id });
    if (rows.length > 0) await writeAudit(tx, { eventType: "club_link.delete", subjectId: linkId, payload: { clubId } });
    return rows.length;
  });
  if (!deleted) throw new NotFoundError("Link not found");
  return c.body(null, 204);
});
