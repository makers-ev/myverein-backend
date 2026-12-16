import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { auth } from "../auth/auth.js";
import { organization, user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { clubLinks } from "../db/schema/club-links.js";
import { clubPlatformStatus } from "../db/schema/club-platform.js";
import { clubRoles } from "../db/schema/club-roles.js";
import { toAppError } from "../lib/errors.js";
import { clubLinkRoutes, MAX_CLUB_LINKS } from "./club-links.js";

/** Integration test against a real Postgres (DATABASE_URL): visibility per level, write permission, cross-club IDOR, address check, limit, order, audit. */

const app = new Hono();
app.route("/clubs", clubLinkRoutes);
app.onError((err, c) => {
  const appError = toAppError(err);
  return c.json(appError.toJSON(), appError.status as 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503);
});
const realRequest = app.request.bind(app);
app.request = ((input: Parameters<typeof realRequest>[0], init?: RequestInit) =>
  realRequest(input, { ...init, headers: { "x-forwarded-for": randomUUID(), ...(init?.headers as Record<string, string> | undefined) } })) as typeof app.request;

const suffix = Date.now();

async function signUp(email: string, name: string) {
  const { user: created } = await auth.api.createUser({ body: { email, password: "test-password-123!", name } });
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, created.id));
  const signIn = await auth.api.signInEmail({ body: { email, password: "test-password-123!" }, asResponse: true });
  return { userId: created.id, cookie: (signIn.headers.get("set-cookie") ?? "").split(";")[0]! };
}

type Link = { id: string; title: string; url: string; category: string; sortOrder: number; visibility?: string };

describe("club links routes", () => {
  let clubA = "";
  let clubB = "";
  const ids: string[] = [];
  let board: { userId: string; cookie: string };
  let other: { userId: string; cookie: string };
  let plain: { userId: string; cookie: string };
  let guest: { userId: string; cookie: string };

  const call = (cookie: string, club: string, path: string, init?: { method?: string; body?: unknown }) =>
    app.request(`/clubs/${club}/links${path}`, {
      method: init?.method ?? "GET",
      headers: { cookie, "content-type": "application/json" },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
  const create = async (body: Record<string, unknown>) => {
    const res = await call(board.cookie, clubA, "", { method: "POST", body });
    return { res, json: (await res.json()) as { data?: Link } };
  };

  beforeAll(async () => {
    board = await signUp(`links-board-${suffix}@example.com`, "Board");
    other = await signUp(`links-other-${suffix}@example.com`, "Other Founder");
    plain = await signUp(`links-plain-${suffix}@example.com`, "Plain");
    guest = await signUp(`links-guest-${suffix}@example.com`, "Guest");
    ids.push(board.userId, other.userId, plain.userId, guest.userId);
    clubA = (await auth.api.createOrganization({ body: { name: `Links A ${suffix}`, slug: `links-a-${suffix}`, userId: board.userId } }))!.id;
    clubB = (await auth.api.createOrganization({ body: { name: `Links B ${suffix}`, slug: `links-b-${suffix}`, userId: other.userId } }))!.id;
    await auth.api.addMember({ body: { userId: plain.userId, organizationId: clubA, role: "member" } });
    await auth.api.addMember({ body: { userId: guest.userId, organizationId: clubA, role: "guest" } });
    const boardMember = await db.query.member.findFirst({ where: (m, { and, eq }) => and(eq(m.organizationId, clubA), eq(m.userId, board.userId)) });
    await db.insert(clubRoles).values({ memberId: boardMember!.id, roleType: "vorsitz" });
    const otherMember = await db.query.member.findFirst({ where: (m, { and, eq }) => and(eq(m.organizationId, clubB), eq(m.userId, other.userId)) });
    await db.insert(clubRoles).values({ memberId: otherMember!.id, roleType: "vorsitz" });
  }, 30_000);

  afterAll(async () => {
    await db.delete(organization).where(eq(organization.id, clubA));
    await db.delete(organization).where(eq(organization.id, clubB));
    for (const id of ids) await db.delete(user).where(eq(user.id, id));
    await closeDatabase();
  });

  it("answers 401 without a session", async () => {
    const res = await app.request(`/clubs/${clubA}/links`);
    expect(res.status).toBe(401);
  });

  it("answers 404 for a club the caller does not belong to", async () => {
    expect((await call(other.cookie, clubA, "")).status).toBe(404);
  });

  it("starts empty", async () => {
    const res = await call(plain.cookie, clubA, "");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(((await res.json()) as { data: Link[] }).data).toEqual([]);
  });

  it("refuses writes without club_info:write (member and guest)", async () => {
    for (const who of [plain, guest]) {
      expect((await call(who.cookie, clubA, "", { method: "POST", body: { title: "x", url: "https://example.com" } })).status).toBe(403);
    }
  });

  it("creates links with the board's right, normalises the address and appends in order", async () => {
    const a = await create({ title: "Vereinscloud", url: "cloud.verein.de/s/geheim", category: "cloud", visibility: "mitglied" });
    expect(a.res.status).toBe(201);
    expect(a.json.data).toMatchObject({ title: "Vereinscloud", url: "https://cloud.verein.de/s/geheim", category: "cloud", visibility: "mitglied", sortOrder: 0 });
    const b = await create({ title: "Instagram", url: "https://instagram.com/verein", category: "social", visibility: "gast" });
    const c = await create({ title: "Vorstandschat", url: "https://chat.verein.de/vorstand", category: "chat", visibility: "vorstand" });
    expect([b.json.data!.sortOrder, c.json.data!.sortOrder]).toEqual([1, 2]);
    const mail = await create({ title: "Kontakt", url: "mailto:info@verein.de", category: "other", visibility: "gast" });
    expect(mail.res.status).toBe(201);
  });

  it.each(["javascript:alert(1)", "data:text/html,x", "http://example.com", "ftp://example.com", "https://u:p@example.com", "not-a-url"])("rejects the address %s with 422", async (url) => {
    expect((await create({ title: "Bad", url })).res.status).toBe(422);
  });

  it("rejects an empty or control-character title and an unknown category", async () => {
    expect((await create({ title: "  ", url: "https://example.com" })).res.status).toBe(422);
    expect((await create({ title: "a\u202eb", url: "https://example.com" })).res.status).toBe(422);
    expect((await create({ title: "ok", url: "https://example.com", category: "tiktok" })).res.status).toBe(422);
  });

  it("filters by visibility on the server: board sees all, member gast+mitglied, guest gast only", async () => {
    const titles = async (cookie: string) => ((await (await call(cookie, clubA, "")).json()) as { data: Link[] }).data.map((l) => l.title);
    expect(await titles(board.cookie)).toEqual(["Vereinscloud", "Instagram", "Vorstandschat", "Kontakt"]);
    expect(await titles(plain.cookie)).toEqual(["Vereinscloud", "Instagram", "Kontakt"]);
    expect(await titles(guest.cookie)).toEqual(["Instagram", "Kontakt"]);
  });

  it("shows the visibility level to editors only", async () => {
    const asBoard = ((await (await call(board.cookie, clubA, "")).json()) as { data: Link[] }).data;
    const asMember = ((await (await call(plain.cookie, clubA, "")).json()) as { data: Link[] }).data;
    expect(asBoard.every((l) => l.visibility)).toBe(true);
    expect(asMember.some((l) => "visibility" in l)).toBe(false);
  });

  it("does not leak links across clubs", async () => {
    const res = await call(other.cookie, clubB, "");
    expect(((await res.json()) as { data: Link[] }).data).toEqual([]);
  });

  it("updates a link, validates the new address and keeps other fields", async () => {
    const list = ((await (await call(board.cookie, clubA, "")).json()) as { data: Link[] }).data;
    const cloud = list.find((l) => l.title === "Vereinscloud")!;
    const ok = await call(board.cookie, clubA, `/${cloud.id}`, { method: "PATCH", body: { title: "Cloud" } });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { data: Link }).data).toMatchObject({ title: "Cloud", url: "https://cloud.verein.de/s/geheim" });
    expect((await call(board.cookie, clubA, `/${cloud.id}`, { method: "PATCH", body: { url: "javascript:alert(1)" } })).status).toBe(422);
    expect((await call(plain.cookie, clubA, `/${cloud.id}`, { method: "PATCH", body: { title: "x" } })).status).toBe(403);
    expect((await call(other.cookie, clubB, `/${cloud.id}`, { method: "PATCH", body: { title: "x" } })).status).toBe(404);
  });

  it("answers 404 (not 500) for a malformed link id", async () => {
    expect((await call(board.cookie, clubA, "/not-a-uuid", { method: "PATCH", body: { title: "x" } })).status).toBe(404);
    expect((await call(board.cookie, clubA, "/not-a-uuid", { method: "DELETE" })).status).toBe(404);
  });

  it("rejects an address that tries to smuggle a mail recipient", async () => {
    expect((await create({ title: "Mail", url: "mailto:a%3Fbcc%3Dleak@evil.de" })).res.status).toBe(422);
    expect((await create({ title: "Mail", url: "mailto:a@b.de?bcc=leak@evil.de" })).res.status).toBe(422);
  });

  it("locks out external-only roles (sponsor) and a suspended club", async () => {
    const sponsor = await signUp(`links-sponsor-${suffix}@example.com`, "Sponsor");
    ids.push(sponsor.userId);
    await auth.api.addMember({ body: { userId: sponsor.userId, organizationId: clubA, role: "guest" } });
    const sm = await db.query.member.findFirst({ where: (m, { and, eq }) => and(eq(m.organizationId, clubA), eq(m.userId, sponsor.userId)) });
    await db.insert(clubRoles).values({ memberId: sm!.id, roleType: "sponsor" });
    const res = await call(sponsor.cookie, clubA, "");
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).toContain("external_role_restricted");

    await db.insert(clubPlatformStatus).values({ clubId: clubA, suspendedAt: new Date(), suspensionNote: "test" });
    try {
      expect((await call(board.cookie, clubA, "")).status).toBe(403);
      expect((await call(board.cookie, clubA, "", { method: "POST", body: { title: "x", url: "https://example.com" } })).status).toBe(403);
    } finally {
      await db.delete(clubPlatformStatus).where(eq(clubPlatformStatus.clubId, clubA));
    }
  });

  it("reorders only with the complete list of ids", async () => {
    const list = ((await (await call(board.cookie, clubA, "")).json()) as { data: Link[] }).data;
    const reversed = list.map((l) => l.id).reverse();
    expect((await call(board.cookie, clubA, "/order", { method: "PUT", body: { ids: reversed.slice(1) } })).status).toBe(422);
    expect((await call(board.cookie, clubA, "/order", { method: "PUT", body: { ids: [...reversed.slice(1), reversed[1]] } })).status).toBe(422);
    expect((await call(plain.cookie, clubA, "/order", { method: "PUT", body: { ids: reversed } })).status).toBe(403);
    expect((await call(board.cookie, clubA, "/order", { method: "PUT", body: { ids: reversed } })).status).toBe(200);
    const after = ((await (await call(board.cookie, clubA, "")).json()) as { data: Link[] }).data.map((l) => l.id);
    expect(after).toEqual(reversed);
  });

  it("never writes an address or title into the audit log", async () => {
    const rows = await db.select().from(auditLog);
    const mine = rows.filter((r) => r.eventType.startsWith("club_link.") && JSON.stringify(r.payload).includes(clubA));
    expect(mine.length).toBeGreaterThan(0);
    const text = JSON.stringify(mine);
    expect(text).not.toContain("geheim");
    expect(text).not.toContain("cloud.verein.de");
    expect(text).not.toContain("Vereinscloud");
  });

  it("deletes a link (and 404s on a second delete or a foreign club)", async () => {
    const list = ((await (await call(board.cookie, clubA, "")).json()) as { data: Link[] }).data;
    const id = list[0]!.id;
    expect((await call(plain.cookie, clubA, `/${id}`, { method: "DELETE" })).status).toBe(403);
    expect((await call(board.cookie, clubA, `/${id}`, { method: "DELETE" })).status).toBe(204);
    expect((await call(board.cookie, clubA, `/${id}`, { method: "DELETE" })).status).toBe(404);
  });

  it(`stops at ${MAX_CLUB_LINKS} links with 409 link_limit_reached`, async () => {
    const current = ((await (await call(board.cookie, clubA, "")).json()) as { data: Link[] }).data.length;
    for (let i = current; i < MAX_CLUB_LINKS; i += 1) expect((await create({ title: `L${i}`, url: `https://example.com/${i}` })).res.status).toBe(201);
    const res = await create({ title: "one too many", url: "https://example.com/x" });
    expect(res.res.status).toBe(409);
    expect(JSON.stringify(res.json)).toContain("link_limit_reached");
  });

  it("removes the links with the club (cascade)", async () => {
    await db.delete(organization).where(eq(organization.id, clubB));
    expect(await db.select().from(clubLinks).where(eq(clubLinks.clubId, clubB))).toEqual([]);
  });
});
