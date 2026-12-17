import { randomUUID } from "node:crypto";

import { and, eq, inArray, like, sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auth } from "../auth/auth.js";
import { account, session, user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { betaRequests } from "../db/schema/beta-requests.js";
import { logger } from "../lib/logger.js";
import { ruleOf } from "../lib/retention/rules.js";
import { adminBetaRequestRoutes } from "./admin-beta-requests.js";
import { installErrorHandler, requester, signUpAndVerify, type Account } from "./forms-test-support.js";
import { publicBetaRequestRoutes } from "./public-beta-requests.js";

/**
 * Beta access (Wave 21): public entrance (uniform 202, limits, validation), platform admin decisions (accept creates a verified
 * account and mails the initial password directly, decline, resend), audit without personal data, retention.
 */

const mail = vi.hoisted(() => ({ attempts: [] as Array<{ to: string; subject: string; html: string; text?: string; sensitive?: boolean }>, failing: false, configured: true, onSend: null as null | (() => Promise<void>) }));
vi.mock("../lib/email.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/email.js")>()),
  mailTransportConfigured: () => mail.configured,
  sendEmail: async (input: { to: string; subject: string; html: string; text?: string; sensitive?: boolean }) => {
    mail.attempts.push(input);
    await mail.onSend?.();
    if (mail.failing) throw new Error(`SMTP refused ${input.to}`);
  },
}));

const app = new Hono();
app.route("/public", publicBetaRequestRoutes);
app.route("/admin/beta-requests", adminBetaRequestRoutes);
installErrorHandler(app);
const call = requester(app);
const suffix = Date.now();
const domain = `beta-${suffix}.example.com`;
const addr = (label: string) => `${label}@${domain}`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed response helper
const json = async (res: Response) => (await res.json()) as any;

/** Public POST from a fresh client address (or a fixed one for the limit tests). */
const publicPost = (body: unknown, ip: string = randomUUID(), raw?: string) =>
  app.request("/public/beta-requests", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: raw ?? JSON.stringify(body) });

/** Pretends the last credentials mail went out a while ago (cooldown over). */
const backdate = async (id: string, seconds = 300) => {
  const at = new Date(Date.now() - seconds * 1000);
  const [row] = await db.update(betaRequests).set({ credentialsSentAt: at }).where(eq(betaRequests.id, id)).returning();
  // The account (and its sessions) are older than the mail as well, as in real life.
  if (row?.userId) {
    const before = new Date(at.getTime() - 60_000);
    await db.update(account).set({ createdAt: before, updatedAt: before }).where(eq(account.userId, row.userId));
    await db.update(session).set({ createdAt: before }).where(eq(session.userId, row.userId));
  }
};
const sqlCountLast24h = () => sql`SELECT count(*)::int AS n FROM beta_requests WHERE created_at > now() - interval '1 day'`;
const passwordOf = (m: { text?: string }): string => /\n\n([A-Za-z0-9]{12})\n\n/.exec(m.text ?? "")![1]!;
const requestsOf = (email: string) => db.select().from(betaRequests).where(eq(betaRequests.email, email));
const insertRequest = async (label: string, extra: Partial<typeof betaRequests.$inferInsert> = {}) => {
  const [row] = await db.insert(betaRequests).values({ name: `Test ${label}`, email: addr(label), ...extra }).returning();
  return row!;
};

describe("beta requests (Wave 21)", () => {
  let admin: Account;
  let plain: Account;
  const accountIds: string[] = [];

  beforeAll(async () => {
    admin = await signUpAndVerify(addr("admin"), "Beta Admin");
    plain = await signUpAndVerify(addr("plain"), "Beta Plain");
    accountIds.push(admin.userId, plain.userId);
    await db.update(user).set({ role: "admin" }).where(eq(user.id, admin.userId));
  }, 60_000);

  beforeEach(() => {
    mail.attempts.length = 0;
    mail.failing = false;
    mail.configured = true;
    mail.onSend = null;
  });

  afterAll(async () => {
    await db.delete(betaRequests).where(like(betaRequests.email, `%@${domain}`));
    await db.delete(auditLog).where(inArray(auditLog.actorUserId, [admin.userId]));
    const created = await db.select({ id: user.id }).from(user).where(like(user.email, `%@${domain}`));
    for (const u of created) await db.delete(user).where(eq(user.id, u.id));
    await closeDatabase();
  });

  describe("public entrance", () => {
    it("answers 202 for a new request and stores it trimmed and lower-cased", async () => {
      const res = await publicPost({ name: "  Erika Muster  ", email: `  ${addr("New").toUpperCase()} `, referral: "  Von einem Freund  " });
      expect(res.status).toBe(202);
      expect(await json(res)).toEqual({ data: { status: "received" } });
      const rows = await requestsOf(addr("new"));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: "Erika Muster", referral: "Von einem Freund", status: "pending", userId: null });
      expect(mail.attempts).toHaveLength(0);
    });

    it("answers the same 202 for a duplicate open request without a second row", async () => {
      expect((await publicPost({ name: "A", email: addr("dup") })).status).toBe(202);
      const again = await publicPost({ name: "B", email: addr("dup") });
      expect(again.status).toBe(202);
      expect(await json(again)).toEqual({ data: { status: "received" } });
      expect(await requestsOf(addr("dup"))).toHaveLength(1);
    });

    it("answers the same 202 for an existing account and creates nothing", async () => {
      const res = await publicPost({ name: "Plain", email: addr("plain") });
      expect(res.status).toBe(202);
      expect(await json(res)).toEqual({ data: { status: "received" } });
      expect(await requestsOf(addr("plain"))).toHaveLength(0);
    });

    it("answers 202 for a filled honeypot (even with invalid data) and creates nothing", async () => {
      expect((await publicPost({ name: "Bot", email: addr("bot"), honeypot: "http://spam" })).status).toBe(202);
      expect((await publicPost({ name: "", email: "not-an-address", honeypot: "x" })).status).toBe(202);
      expect(await requestsOf(addr("bot"))).toHaveLength(0);
    });

    it("rejects invalid input with 422", async () => {
      for (const body of [
        { name: "", email: addr("x") },
        { name: "   ", email: addr("x") },
        { name: "N".repeat(101), email: addr("x") },
        { name: "Ok", email: "not-an-address" },
        { name: "Ok", email: `${"a".repeat(250)}@x.de` },
        { name: "Ok", email: addr("x"), referral: "r".repeat(301) },
        { name: "Bi\u202Edi", email: addr("x") },
        { name: "Nul\u0000", email: addr("x") },
        { name: "Ok", email: addr("x"), referral: "Line\u2028sep" },
        {},
      ]) {
        const res = await publicPost(body);
        expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(422);
      }
      expect((await publicPost(undefined, randomUUID(), "{not json")).status).toBe(422);
      expect(await requestsOf(addr("x"))).toHaveLength(0);
    });

    it("limits per client (429) and per address (429) without a different answer for known addresses", async () => {
      const ip = randomUUID();
      for (let i = 0; i < 5; i += 1) expect((await publicPost({ name: "L", email: addr(`ip-limit-${i}`) }, ip)).status).toBe(202);
      expect((await publicPost({ name: "L", email: addr("ip-limit-x") }, ip)).status).toBe(429);
      for (let i = 0; i < 3; i += 1) expect((await publicPost({ name: "L", email: addr("mail-limit") })).status).toBe(202);
      expect((await publicPost({ name: "L", email: addr("mail-limit") })).status).toBe(429);
    });
  });

  describe("admin", () => {
    it("is for platform admins only", async () => {
      // adminGuard answers a signed-in non-admin with 401 (legacy contract of the admin dashboard), see the rights matrix.
      const row = await insertRequest("guarded");
      for (const [method, path, body] of [
        ["GET", "/admin/beta-requests"],
        ["GET", "/admin/beta-requests/count"],
        ["POST", `/admin/beta-requests/${row.id}/accept`, {}],
        ["POST", `/admin/beta-requests/${row.id}/decline`, {}],
        ["POST", `/admin/beta-requests/${row.id}/resend`, {}],
      ] as const) {
        expect((await call(plain, path, { method, body })).status, `${method} ${path}`).toBe(401);
      }
      expect((await app.request("/admin/beta-requests")).status).toBe(401);
      expect((await requestsOf(row.email))[0]!.status).toBe("pending");
      expect(await db.query.user.findFirst({ where: eq(user.email, row.email) })).toBeUndefined();
    });

    it("lists with filter, counts, paging and order", async () => {
      await db.delete(betaRequests).where(like(betaRequests.email, `%@${domain}`));
      const t = (days: number) => new Date(Date.now() - days * 86_400_000);
      const p1 = await insertRequest("l-p1", { createdAt: t(5) });
      const p2 = await insertRequest("l-p2", { createdAt: t(3) });
      const ac = await insertRequest("l-ac", { status: "accepting", createdAt: t(4) });
      const a1 = await insertRequest("l-a1", { status: "accepted", createdAt: t(9), decidedAt: t(8) });
      const a2 = await insertRequest("l-a2", { status: "accepted", createdAt: t(7), decidedAt: t(6) });
      const d1 = await insertRequest("l-d1", { status: "declined", createdAt: t(2), decidedAt: t(1) });
      const mine = (ids: string[]) => ids.filter((id) => [p1, p2, ac, a1, a2, d1].some((r) => r.id === id));

      const open = await json(await call(admin, "/admin/beta-requests"));
      // Default filter pending: includes `accepting` (shown as such), oldest first.
      expect(mine(open.data.map((r: { id: string }) => r.id))).toEqual([p1.id, ac.id, p2.id]);
      expect(open.data.find((r: { id: string }) => r.id === ac.id).status).toBe("accepting");
      expect(open.data[0]).toEqual({ id: p1.id, name: "Test l-p1", email: addr("l-p1"), referral: null, status: "pending", createdAt: expect.any(String), decidedAt: null, credentialsSentAt: null, mailError: null, declineMailSent: false, userId: null });
      expect(open).toMatchObject({ page: 1, pageSize: 20 });
      expect(open.counts.pending).toBeGreaterThanOrEqual(3);
      expect(open.counts.accepted).toBeGreaterThanOrEqual(2);
      expect(open.counts.declined).toBeGreaterThanOrEqual(1);
      const accepted = await json(await call(admin, "/admin/beta-requests?status=accepted"));
      expect(mine(accepted.data.map((r: { id: string }) => r.id))).toEqual([a2.id, a1.id]); // newest first
      expect(accepted.data.every((r: { status: string }) => r.status === "accepted")).toBe(true);
      const declined = await json(await call(admin, "/admin/beta-requests?status=declined"));
      expect(mine(declined.data.map((r: { id: string }) => r.id))).toEqual([d1.id]);
      const all = await json(await call(admin, "/admin/beta-requests?status=all&pageSize=100"));
      expect(mine(all.data.map((r: { id: string }) => r.id))).toEqual([d1.id, p2.id, ac.id, p1.id, a2.id, a1.id].sort((x, y) => all.data.findIndex((r: { id: string }) => r.id === x) - all.data.findIndex((r: { id: string }) => r.id === y)));
      expect(all.total).toBe(all.counts.pending + all.counts.accepted + all.counts.declined);

      const page1 = await json(await call(admin, "/admin/beta-requests?status=all&pageSize=2&page=1"));
      const page2 = await json(await call(admin, "/admin/beta-requests?status=all&pageSize=2&page=2"));
      expect(page1.data).toHaveLength(2);
      expect(page2.page).toBe(2);
      expect(page1.data.map((r: { id: string }) => r.id)).not.toEqual(page2.data.map((r: { id: string }) => r.id));
      expect((await call(admin, "/admin/beta-requests?status=bogus")).status).toBe(422);
      expect((await call(admin, "/admin/beta-requests?pageSize=101")).status).toBe(422);

      const count = await json(await call(admin, "/admin/beta-requests/count"));
      expect(count).toEqual({ data: { pending: open.counts.pending } });
    });

    it("accepts: verified account, direct mail, login with the mailed password, audit without personal data", async () => {
      const row = await insertRequest("accept", { name: "Erika <b>Muster</b>" });
      const res = await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} });
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.data).toEqual({ status: "accepted", mailSent: true, userId: expect.any(String) });
      accountIds.push(body.data.userId);

      expect(mail.attempts).toHaveLength(1);
      const sent = mail.attempts[0]!;
      expect(sent.to).toBe(addr("accept"));
      expect(sent.subject).toBe("MyVerein - Beta-User Zugangsdaten");
      expect(sent.html).toContain("Erika &lt;b&gt;Muster&lt;/b&gt;");
      expect(sent.html).not.toContain("<b>Muster</b>");
      const password = passwordOf(sent);
      expect(sent.html).toContain(password);
      expect(password).not.toMatch(/[0OolI1]/);

      const account = (await db.query.user.findFirst({ where: eq(user.id, body.data.userId) }))!;
      expect(account).toMatchObject({ email: addr("accept"), emailVerified: true, role: "user", name: "Erika <b>Muster</b>" });
      const signIn = await auth.api.signInEmail({ body: { email: addr("accept"), password }, asResponse: true });
      expect(signIn.status).toBe(200);

      const [stored] = await requestsOf(addr("accept"));
      expect(stored).toMatchObject({ status: "accepted", userId: account.id, decidedBy: admin.userId, mailError: null });
      expect(stored!.credentialsSentAt).toBeInstanceOf(Date);
      expect(stored!.decidedAt).toBeInstanceOf(Date);

      const audit = await db.select().from(auditLog).where(and(eq(auditLog.eventType, "beta_request.accepted"), eq(auditLog.subjectId, row.id)));
      expect(audit).toHaveLength(1);
      expect(audit[0]!.actorUserId).toBe(admin.userId);
      expect(audit[0]!.payload).toEqual({ requestId: row.id, status: "accepted", userId: account.id, mailSent: true });
      const dump = JSON.stringify(audit);
      for (const secret of [password, addr("accept"), "Erika", "Muster"]) expect(dump).not.toContain(secret);
      // Neither is the password in the request row.
      expect(JSON.stringify(stored)).not.toContain(password);
    });

    it("answers account_exists with 409, leaves no account behind and puts the request back to pending", async () => {
      const row = await insertRequest("plain");
      const res = await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} });
      expect(res.status).toBe(409);
      const body = await json(res);
      expect(body.error.code).toBe("CONFLICT");
      expect(body.error.details).toEqual({ code: "account_exists" });
      expect(JSON.stringify(body)).not.toContain(addr("plain"));
      expect(mail.attempts).toHaveLength(0);
      const [stored] = await db.select().from(betaRequests).where(eq(betaRequests.id, row.id));
      expect(stored).toMatchObject({ status: "pending", userId: null, decidedBy: null, decidedAt: null });
      expect((await db.select().from(user).where(eq(user.email, addr("plain"))))).toHaveLength(1);
      const audit = await db.select().from(auditLog).where(and(eq(auditLog.eventType, "beta_request.account_exists"), eq(auditLog.subjectId, row.id)));
      expect(audit).toHaveLength(1);
      expect(JSON.stringify(audit)).not.toContain(addr("plain"));
      // The admin may decline it instead.
      expect((await call(admin, `/admin/beta-requests/${row.id}/decline`, { method: "POST", body: { sendMail: false } })).status).toBe(200);
    });

    it("sends only one mail and one account on a double click / two admins at once", async () => {
      const row = await insertRequest("parallel");
      const results = await Promise.all([1, 2, 3].map(() => call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} })));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409, 409]);
      const rejected = await json(results.find((r) => r.status === 409)!);
      expect(rejected.error.details.code).toBe("beta_request_not_pending");
      expect(mail.attempts).toHaveLength(1);
      expect(await db.select().from(user).where(eq(user.email, addr("parallel")))).toHaveLength(1);
      const again = await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} });
      expect(again.status).toBe(409);
      accountIds.push(...(await db.select({ id: user.id }).from(user).where(eq(user.email, addr("parallel")))).map((u) => u.id));
    });

    it("keeps the account and marks the mail error when sending fails; resend sets a new password and ends sessions", async () => {
      const row = await insertRequest("mailfail");
      mail.failing = true;
      const res = await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} });
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.data).toEqual({ status: "accepted", mailSent: false, userId: expect.any(String) });
      accountIds.push(body.data.userId);
      expect(JSON.stringify(body)).not.toContain(addr("mailfail"));
      const [stored] = await db.select().from(betaRequests).where(eq(betaRequests.id, row.id));
      expect(stored).toMatchObject({ status: "accepted", mailError: "send_failed", credentialsSentAt: null, userId: body.data.userId });
      const oldPassword = passwordOf(mail.attempts[0]!);
      // The account exists with the (undelivered) password and holds a session.
      expect((await auth.api.signInEmail({ body: { email: addr("mailfail"), password: oldPassword }, asResponse: true })).status).toBe(200);
      expect(await db.select().from(session).where(eq(session.userId, body.data.userId))).not.toHaveLength(0);
      // (a session older than the acceptance does not count as use of the account)
      await db.update(session).set({ createdAt: new Date(Date.now() - 3_600_000) }).where(eq(session.userId, body.data.userId));

      mail.attempts.length = 0;
      mail.failing = false;
      const resend = await call(admin, `/admin/beta-requests/${row.id}/resend`, { method: "POST", body: {} });
      expect(resend.status).toBe(200);
      expect(await json(resend)).toEqual({ data: { mailSent: true } });
      expect(mail.attempts).toHaveLength(1);
      const newPassword = passwordOf(mail.attempts[0]!);
      expect(newPassword).not.toBe(oldPassword);
      expect(mail.attempts[0]!.to).toBe(addr("mailfail"));
      await expect(auth.api.signInEmail({ body: { email: addr("mailfail"), password: oldPassword } })).rejects.toThrow();
      expect(await db.select().from(session).where(eq(session.userId, body.data.userId))).toHaveLength(0);
      expect((await auth.api.signInEmail({ body: { email: addr("mailfail"), password: newPassword }, asResponse: true })).status).toBe(200);
      const [after] = await db.select().from(betaRequests).where(eq(betaRequests.id, row.id));
      expect(after).toMatchObject({ mailError: null });
      expect(after!.credentialsSentAt).toBeInstanceOf(Date);
      const audit = await db.select().from(auditLog).where(and(eq(auditLog.eventType, "beta_request.credentials_resent"), eq(auditLog.subjectId, row.id)));
      expect(audit).toHaveLength(1);
      expect(audit[0]!.payload).toEqual({ requestId: row.id, userId: body.data.userId, mailSent: true });
      expect(JSON.stringify(audit)).not.toContain(newPassword);
      expect(JSON.stringify(audit)).not.toContain(addr("mailfail"));
    });

    it("reports a failing resend as mailSent false with the error code", async () => {
      const row = await insertRequest("resendfail");
      const accepted = await json(await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} }));
      accountIds.push(accepted.data.userId);
      await backdate(row.id);
      mail.failing = true;
      const res = await call(admin, `/admin/beta-requests/${row.id}/resend`, { method: "POST", body: {} });
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ data: { mailSent: false } });
      const [after] = await db.select().from(betaRequests).where(eq(betaRequests.id, row.id));
      expect(after!.mailError).toBe("send_failed");
      // The password was NOT changed (mail first): the one from the accept mail still works.
      expect((await auth.api.signInEmail({ body: { email: addr("resendfail"), password: passwordOf(mail.attempts[0]!) }, asResponse: true })).status).toBe(200);
    });

    it("refuses to resend unless the request is accepted with an account", async () => {
      const pending = await insertRequest("rs-pending");
      const noAccount = await insertRequest("rs-noacc", { status: "accepted" });
      for (const id of [pending.id, noAccount.id]) {
        const res = await call(admin, `/admin/beta-requests/${id}/resend`, { method: "POST", body: {} });
        expect(res.status).toBe(409);
        expect((await json(res)).error.details.code).toBe("beta_request_not_accepted");
      }
      expect(mail.attempts).toHaveLength(0);
    });

    it("declines with and without a mail; only from pending", async () => {
      const withMail = await insertRequest("dec-mail", { name: "Anna" });
      const res = await call(admin, `/admin/beta-requests/${withMail.id}/decline`, { method: "POST", body: {} });
      expect(res.status).toBe(200);
      expect((await json(res)).data).toEqual({ status: "declined", mailSent: true });
      expect(mail.attempts).toHaveLength(1);
      expect(mail.attempts[0]!.to).toBe(addr("dec-mail"));
      expect(mail.attempts[0]!.html).toContain("Hallo Anna,");
      const [row] = await db.select().from(betaRequests).where(eq(betaRequests.id, withMail.id));
      expect(row).toMatchObject({ status: "declined", declineMailSent: true, decidedBy: admin.userId, userId: null });
      expect(row!.decidedAt).toBeInstanceOf(Date);

      const without = await insertRequest("dec-quiet");
      mail.attempts.length = 0;
      const quiet = await call(admin, `/admin/beta-requests/${without.id}/decline`, { method: "POST", body: { sendMail: false } });
      expect((await json(quiet)).data).toEqual({ status: "declined", mailSent: false });
      expect(mail.attempts).toHaveLength(0);
      expect((await db.select().from(betaRequests).where(eq(betaRequests.id, without.id)))[0]).toMatchObject({ status: "declined", declineMailSent: false });

      const again = await call(admin, `/admin/beta-requests/${withMail.id}/decline`, { method: "POST", body: {} });
      expect(again.status).toBe(409);
      expect((await json(again)).error.details.code).toBe("beta_request_not_pending");
      expect((await call(admin, `/admin/beta-requests/${withMail.id}/accept`, { method: "POST", body: {} })).status).toBe(409);
      expect((await call(admin, `/admin/beta-requests/${without.id}/decline`, { method: "POST", body: { sendMail: "yes" } })).status).toBe(422);

      const audit = await db.select().from(auditLog).where(and(eq(auditLog.eventType, "beta_request.declined"), eq(auditLog.subjectId, withMail.id)));
      expect(audit[0]!.payload).toEqual({ requestId: withMail.id, status: "declined", mailSent: true });
      expect(JSON.stringify(audit)).not.toContain("Anna");
    });

    it("keeps declining when the decline mail fails", async () => {
      const row = await insertRequest("dec-fail");
      mail.failing = true;
      const res = await call(admin, `/admin/beta-requests/${row.id}/decline`, { method: "POST", body: { sendMail: true } });
      expect(res.status).toBe(200);
      expect((await json(res)).data).toEqual({ status: "declined", mailSent: false });
      expect((await db.select().from(betaRequests).where(eq(betaRequests.id, row.id)))[0]).toMatchObject({ status: "declined", declineMailSent: false, mailError: "send_failed" });
    });

    it("answers 404 for unknown and malformed ids", async () => {
      for (const id of [randomUUID(), "not-a-uuid", "123"]) {
        for (const action of ["accept", "decline", "resend"]) {
          const res = await call(admin, `/admin/beta-requests/${id}/${action}`, { method: "POST", body: {} });
          expect(res.status, `${action} ${id}`).toBe(404);
        }
      }
    });

    it("allows a new request for an address once the earlier one is decided", async () => {
      const row = await insertRequest("again");
      await call(admin, `/admin/beta-requests/${row.id}/decline`, { method: "POST", body: { sendMail: false } });
      expect((await publicPost({ name: "Again", email: addr("again") })).status).toBe(202);
      expect(await requestsOf(addr("again"))).toHaveLength(2);
    });
  });

  describe("hardening (review)", () => {
    const orphanCount = async (email: string) => (await db.select().from(user).where(eq(user.email, email))).length;

    it("hands `sensitive: true` to the credentials mail only", async () => {
      const row = await insertRequest("sens");
      accountIds.push((await json(await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} }))).data.userId);
      expect(mail.attempts[0]!.sensitive).toBe(true);
      const quiet = await insertRequest("sens-dec");
      await call(admin, `/admin/beta-requests/${quiet.id}/decline`, { method: "POST", body: {} });
      expect(mail.attempts[1]!.sensitive).toBeFalsy();
    });

    it("never writes the password or an address into a log line (accept, mail failure, resend)", async () => {
      const lines: string[] = [];
      const spies = (["trace", "debug", "info", "warn", "error", "fatal"] as const).map((level) => vi.spyOn(logger, level).mockImplementation(((...a: unknown[]) => { lines.push(JSON.stringify(a, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message } : v))); }) as never));
      try {
        const a = await insertRequest("logs-a");
        const ok = await json(await call(admin, `/admin/beta-requests/${a.id}/accept`, { method: "POST", body: {} }));
        accountIds.push(ok.data.userId);
        const b = await insertRequest("logs-b");
        mail.failing = true;
        const failed = await json(await call(admin, `/admin/beta-requests/${b.id}/accept`, { method: "POST", body: {} }));
        accountIds.push(failed.data.userId);
        mail.failing = false;
        await call(admin, `/admin/beta-requests/${b.id}/resend`, { method: "POST", body: {} });
        const c = await insertRequest("logs-c");
        mail.failing = true;
        await call(admin, `/admin/beta-requests/${c.id}/decline`, { method: "POST", body: {} });
        const passwords = mail.attempts.flatMap((m) => /\n\n([A-Za-z0-9]{12})\n\n/.exec(m.text ?? "")?.[1] ?? []);
        expect(passwords.length).toBeGreaterThanOrEqual(3);
        expect(lines.some((l) => l.includes("mail not sent"))).toBe(true); // the failure paths did log
        const dump = lines.join("\n");
        for (const secret of [...passwords, addr("logs-a"), addr("logs-b"), addr("logs-c"), "Test logs-a", "Test logs-b"]) expect(dump).not.toContain(secret);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

    it("answers 503 without any change when no mail transport is configured (accept and resend)", async () => {
      const row = await insertRequest("notransport");
      mail.configured = false;
      const res = await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} });
      expect(res.status).toBe(503);
      expect((await json(res)).error.details.code).toBe("mail_not_configured");
      expect((await db.select().from(betaRequests).where(eq(betaRequests.id, row.id)))[0]).toMatchObject({ status: "pending", decidedBy: null });
      expect(await orphanCount(addr("notransport"))).toBe(0);
      const done = await insertRequest("notransport-2", { status: "accepted", userId: plain.userId, credentialsSentAt: new Date(Date.now() - 600_000) });
      expect((await call(admin, `/admin/beta-requests/${done.id}/resend`, { method: "POST", body: {} })).status).toBe(503);
      expect(mail.attempts).toHaveLength(0);
    });

    it("removes a half-created account (user row without credential) and puts the request back", async () => {
      const row = await insertRequest("orphan");
      const spy = vi.spyOn(auth.api, "createUser").mockImplementationOnce((async (args: { body: { email: string; name: string } }) => {
        const adapter = (await auth.$context).internalAdapter;
        await adapter.createUser({ email: args.body.email, name: args.body.name, role: "user" } as never); // user row exists, linkAccount "fails"
        throw new Error("linkAccount failed");
      }) as never);
      const res = await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} });
      spy.mockRestore();
      expect(res.status).toBe(500);
      expect((await json(res)).error.details?.code).not.toBe("account_exists");
      expect(await orphanCount(addr("orphan"))).toBe(0);
      expect((await db.select().from(betaRequests).where(eq(betaRequests.id, row.id)))[0]).toMatchObject({ status: "pending", userId: null, decidedBy: null });
      expect(mail.attempts).toHaveLength(0);
      // ... and the next attempt works.
      const again = await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} });
      expect(again.status).toBe(200);
      accountIds.push((await json(again)).data.userId);
    });

    it("leaves no account when createUser fails outright, and reports account_orphaned when the cleanup fails too", async () => {
      const plainFail = await insertRequest("createfail");
      const spy1 = vi.spyOn(auth.api, "createUser").mockRejectedValueOnce(new Error("db down") as never);
      const res1 = await call(admin, `/admin/beta-requests/${plainFail.id}/accept`, { method: "POST", body: {} });
      spy1.mockRestore();
      expect(res1.status).toBe(500);
      expect(await orphanCount(addr("createfail"))).toBe(0);
      expect((await db.select().from(betaRequests).where(eq(betaRequests.id, plainFail.id)))[0]!.status).toBe("pending");

      const row = await insertRequest("orphan-stuck");
      const ctx = await auth.$context;
      const spy2 = vi.spyOn(auth.api, "createUser").mockImplementationOnce((async (args: { body: { email: string; name: string } }) => {
        await ctx.internalAdapter.createUser({ email: args.body.email, name: args.body.name, role: "user" } as never);
        throw new Error("linkAccount failed");
      }) as never);
      const spy3 = vi.spyOn(ctx.internalAdapter, "deleteUser").mockRejectedValueOnce(new Error("delete failed"));
      const res2 = await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} });
      spy2.mockRestore();
      spy3.mockRestore();
      expect(res2.status).toBe(500);
      const body = await json(res2);
      expect(body.error.details).toEqual({ code: "account_orphaned" });
      expect(JSON.stringify(body)).not.toContain(addr("orphan-stuck"));
      expect(await orphanCount(addr("orphan-stuck"))).toBe(1); // the remnant is reported, not hidden
      expect((await db.select().from(betaRequests).where(eq(betaRequests.id, row.id)))[0]!.status).toBe("pending");
    });

    it("repairs a stale claim: with account -> accepted/unknown (resend works), without -> pending; a fresh claim stays", async () => {
      const t = (min: number) => new Date(Date.now() - min * 60_000);
      const withAccount = await insertRequest("stale-acc", { status: "accepting", decidedAt: t(11), decidedBy: admin.userId, userId: plain.userId });
      const withoutAccount = await insertRequest("stale-none", { status: "accepting", decidedAt: t(12), decidedBy: admin.userId });
      const fresh = await insertRequest("stale-fresh", { status: "accepting", decidedAt: t(2), decidedBy: admin.userId });
      await call(admin, "/admin/beta-requests"); // listing repairs
      const get = async (id: string) => (await db.select().from(betaRequests).where(eq(betaRequests.id, id)))[0]!;
      expect(await get(withAccount.id)).toMatchObject({ status: "accepted", mailError: "unknown", credentialsSentAt: null, userId: plain.userId });
      expect(await get(withoutAccount.id)).toMatchObject({ status: "pending", decidedAt: null, decidedBy: null });
      expect((await get(fresh.id)).status).toBe("accepting");
      expect((await call(admin, `/admin/beta-requests/${fresh.id}/accept`, { method: "POST", body: {} })).status).toBe(409);
      // The repaired stale claim without account can simply be accepted.
      const ok = await call(admin, `/admin/beta-requests/${withoutAccount.id}/accept`, { method: "POST", body: {} });
      expect(ok.status).toBe(200);
      accountIds.push((await json(ok)).data.userId);
    });

    it("resend: only while the account was not used since the last mail, with a cooldown, and only after the mail is out", async () => {
      const row = await insertRequest("rs-rules");
      const accepted = await json(await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} }));
      accountIds.push(accepted.data.userId);
      const firstPassword = passwordOf(mail.attempts[0]!);
      const cool = await call(admin, `/admin/beta-requests/${row.id}/resend`, { method: "POST", body: {} });
      expect(cool.status).toBe(409);
      expect((await json(cool)).error.details.code).toBe("beta_request_resend_cooldown");

      await backdate(row.id);
      // The person signs in: a session newer than the credentials mail exists.
      expect((await auth.api.signInEmail({ body: { email: addr("rs-rules"), password: firstPassword }, asResponse: true })).status).toBe(200);
      const active = await call(admin, `/admin/beta-requests/${row.id}/resend`, { method: "POST", body: {} });
      expect(active.status).toBe(409);
      expect((await json(active)).error.details.code).toBe("beta_request_account_active");
      expect(mail.attempts).toHaveLength(1);

      // Without a session since the mail: mail first, a failing mail changes nothing.
      await db.delete(session).where(eq(session.userId, accepted.data.userId));
      mail.failing = true;
      const failed = await call(admin, `/admin/beta-requests/${row.id}/resend`, { method: "POST", body: {} });
      expect((await json(failed)).data).toEqual({ mailSent: false });
      mail.failing = false;
      expect((await auth.api.signInEmail({ body: { email: addr("rs-rules"), password: firstPassword }, asResponse: true })).status).toBe(200);
    });

    it("resend: parallel clicks send one mail", async () => {
      const row = await insertRequest("rs-parallel");
      const accepted = await json(await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} }));
      accountIds.push(accepted.data.userId);
      await backdate(row.id);
      mail.attempts.length = 0;
      const results = await Promise.all([1, 2, 3].map(() => call(admin, `/admin/beta-requests/${row.id}/resend`, { method: "POST", body: {} })));
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect(mail.attempts).toHaveLength(1);
      expect((await auth.api.signInEmail({ body: { email: addr("rs-parallel"), password: passwordOf(mail.attempts[0]!) }, asResponse: true })).status).toBe(200);
    });

    it("answers all four public cases with the same status, body and headers", async () => {
      const cases = [
        { name: "Same", email: addr("uni-new") },
        { name: "Same", email: addr("uni-new") },
        { name: "Same", email: addr("plain") },
        { name: "Same", email: addr("uni-bot"), honeypot: "x" },
      ];
      const seen: Array<{ status: number; body: string; headers: Record<string, string> }> = [];
      for (const body of cases) {
        const res = await publicPost(body);
        seen.push({ status: res.status, body: await res.text(), headers: Object.fromEntries(["content-type", "cache-control", "x-robots-tag"].map((h) => [h, res.headers.get(h) ?? ""])) });
      }
      for (const other of seen.slice(1)) expect(other).toEqual(seen[0]);
      expect(seen[0]!.status).toBe(202);
      expect(seen[0]!.headers["cache-control"]).toBe("no-store");
    });

    it("drops new requests beyond the global daily cap with the same 202", async () => {
      const [{ n }] = (await db.execute(sqlCountLast24h())).rows as Array<{ n: number }>;
      process.env.BETA_REQUEST_GLOBAL_LIMIT_PER_DAY = String(Number(n));
      try {
        const res = await publicPost({ name: "Flood", email: addr("flood") });
        expect(res.status).toBe(202);
        expect(await json(res)).toEqual({ data: { status: "received" } });
        expect(await requestsOf(addr("flood"))).toHaveLength(0);
      } finally {
        delete process.env.BETA_REQUEST_GLOBAL_LIMIT_PER_DAY;
      }
      expect((await publicPost({ name: "Flood", email: addr("flood") })).status).toBe(202);
      expect(await requestsOf(addr("flood"))).toHaveLength(1);
    });

    it("resend after a failed or unknown mail is refused once the account was used or its password changed", async () => {
      // failed mail, then the person signs in (they got the password some other way)
      const a = await insertRequest("w3-session");
      mail.failing = true;
      const accepted = await json(await call(admin, `/admin/beta-requests/${a.id}/accept`, { method: "POST", body: {} }));
      accountIds.push(accepted.data.userId);
      mail.failing = false;
      expect((await auth.api.signInEmail({ body: { email: addr("w3-session"), password: passwordOf(mail.attempts[0]!) }, asResponse: true })).status).toBe(200);
      const used = await call(admin, `/admin/beta-requests/${a.id}/resend`, { method: "POST", body: {} });
      expect(used.status).toBe(409);
      expect((await json(used)).error.details.code).toBe("beta_request_account_active");

      // stale-repaired request (unknown mail state): the password was changed since
      const created = await signUpAndVerify(addr("w3-pw"), "W3 Pw");
      accountIds.push(created.userId);
      await db.delete(session).where(eq(session.userId, created.userId));
      const b = await insertRequest("w3-pw", { status: "accepted", userId: created.userId, mailError: "unknown", decidedAt: new Date(Date.now() - 3_600_000) });
      await db.update(account).set({ createdAt: new Date(Date.now() - 7_200_000), updatedAt: new Date() }).where(eq(account.userId, created.userId));
      const changed = await call(admin, `/admin/beta-requests/${b.id}/resend`, { method: "POST", body: {} });
      expect(changed.status).toBe(409);
      expect((await json(changed)).error.details.code).toBe("beta_request_account_active");
      expect(mail.attempts.length).toBe(1);
    });

    it("resend recreates a missing credential row (crash between user and account insert)", async () => {
      const ctx = await auth.$context;
      const bare = await ctx.internalAdapter.createUser({ email: addr("w4"), name: "W4", emailVerified: true, role: "user" } as never);
      accountIds.push(bare.id);
      expect(await db.select().from(account).where(eq(account.userId, bare.id))).toHaveLength(0);
      const row = await insertRequest("w4", { status: "accepted", userId: bare.id, mailError: "unknown", decidedAt: new Date(Date.now() - 3_600_000) });
      const res = await call(admin, `/admin/beta-requests/${row.id}/resend`, { method: "POST", body: {} });
      expect(res.status).toBe(200);
      expect((await json(res)).data).toEqual({ mailSent: true });
      expect(await db.select().from(account).where(eq(account.userId, bare.id))).toHaveLength(1);
      expect((await auth.api.signInEmail({ body: { email: addr("w4"), password: passwordOf(mail.attempts[0]!) }, asResponse: true })).status).toBe(200);
    });

    it("reports a lost request row at the end of an acceptance instead of a silent success", async () => {
      const row = await insertRequest("lost");
      mail.onSend = async () => { await db.delete(betaRequests).where(eq(betaRequests.id, row.id)); };
      const res = await call(admin, `/admin/beta-requests/${row.id}/accept`, { method: "POST", body: {} });
      expect(res.status).toBe(500);
      const account = await db.query.user.findFirst({ where: eq(user.email, addr("lost")) });
      expect(account).toBeDefined();
      accountIds.push(account!.id);
    });

    it("answers a database error on storing a public request without name or address", async () => {
      const spy = vi.spyOn(db, "insert").mockImplementationOnce((() => { throw new Error(`insert into beta_requests params: Secret Name, ${addr("dberr")}`); }) as never);
      const res = await publicPost({ name: "Secret Name", email: addr("dberr") });
      spy.mockRestore();
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain(addr("dberr"));
      expect(text).not.toContain("Secret Name");
    });

    it("carries the 'not requested' sentence in both mails", async () => {
      const a = await insertRequest("sentence-a");
      accountIds.push((await json(await call(admin, `/admin/beta-requests/${a.id}/accept`, { method: "POST", body: {} }))).data.userId);
      const b = await insertRequest("sentence-b");
      await call(admin, `/admin/beta-requests/${b.id}/decline`, { method: "POST", body: {} });
      for (const m of mail.attempts) {
        expect(m.html).toContain("Falls du keinen Zugang angefragt hast, antworte einfach auf diese Mail oder ignoriere sie.");
        expect(m.text).toContain("Falls du keinen Zugang angefragt hast, antworte einfach auf diese Mail oder ignoriere sie.");
      }
    });
  });

  describe("retention", () => {
    it("repeats the condition in the DELETE: a request decided between select and delete stays", async () => {
      const racing = await insertRequest("r-race", { createdAt: new Date(Date.now() - 100 * 86_400_000) });
      const original = db.delete.bind(db);
      const spy = vi.spyOn(db, "delete").mockImplementationOnce(((table: never) => {
        const builder = original(table);
        const where = builder.where.bind(builder);
        builder.where = ((cond: never) => {
          const query = where(cond);
          // Between the select of the sweep and its delete an admin declines the request.
          const afterDecline = <T extends { then: (ok: never, fail: never) => unknown }>(q: T) => db.update(betaRequests).set({ status: "declined", decidedAt: new Date() }).where(eq(betaRequests.id, racing.id)).then(() => q);
          return { returning: (cols: never) => ({ then: (ok: never, fail: never) => afterDecline(query.returning(cols) as never).then(ok, fail) }) };
        }) as never;
        return builder;
      }) as never);
      const out = await ruleOf("beta_requests_open")!.run({ clubId: null, days: 90, now: new Date(), dryRun: false });
      spy.mockRestore();
      expect((await db.select().from(betaRequests).where(eq(betaRequests.id, racing.id)))[0]!.status).toBe("declined");
      expect(out.affected).toBeLessThan(out.scanned);
    });

    const old = (days: number) => new Date(Date.now() - days * 86_400_000);
    const ctx = (days: number, dryRun: boolean) => ({ clubId: null, days, now: new Date(), dryRun });

    it("deletes open/declined requests after 90 days and accepted ones after 30 days; counts only in a dry run", async () => {
      const oldPending = await insertRequest("r-old-pending", { createdAt: old(91) });
      const newPending = await insertRequest("r-new-pending", { createdAt: old(10) });
      const oldDeclined = await insertRequest("r-old-declined", { status: "declined", createdAt: old(200), decidedAt: old(91) });
      const newDeclined = await insertRequest("r-new-declined", { status: "declined", createdAt: old(200), decidedAt: old(5) });
      const oldAccepted = await insertRequest("r-old-accepted", { status: "accepted", createdAt: old(60), decidedAt: old(31) });
      const newAccepted = await insertRequest("r-new-accepted", { status: "accepted", createdAt: old(60), decidedAt: old(29) });
      const accepting = await insertRequest("r-accepting", { status: "accepting", createdAt: old(200), decidedAt: new Date() });
      const mailProblem = await insertRequest("r-mail-problem", { status: "accepted", createdAt: old(60), decidedAt: old(40), mailError: "send_failed" });
      const oldMailProblem = await insertRequest("r-old-mail-problem", { status: "accepted", createdAt: old(150), decidedAt: old(100), mailError: "unknown" });
      const oldAccepting = await insertRequest("r-old-accepting", { status: "accepting", createdAt: old(120), decidedAt: old(119) });
      const exists = async (id: string) => (await db.select().from(betaRequests).where(eq(betaRequests.id, id))).length === 1;

      expect(ruleOf("beta_requests_open")).toMatchObject({ scope: "platform", defaultDays: 90 });
      expect(ruleOf("beta_requests_accepted")).toMatchObject({ scope: "platform", defaultDays: 30 });
      const open = ruleOf("beta_requests_open")!;
      const accepted = ruleOf("beta_requests_accepted")!;

      expect(await open.run(ctx(90, true))).toMatchObject({ affected: 0 });
      expect((await open.run(ctx(90, true))).scanned).toBeGreaterThanOrEqual(2);
      expect(await exists(oldPending.id)).toBe(true);

      expect((await open.run(ctx(90, false))).affected).toBeGreaterThanOrEqual(2);
      expect((await accepted.run(ctx(30, false))).affected).toBeGreaterThanOrEqual(1);
      expect(await exists(oldPending.id)).toBe(false);
      expect(await exists(oldDeclined.id)).toBe(false);
      expect(await exists(oldAccepted.id)).toBe(false);
      expect(await exists(oldAccepting.id)).toBe(false);
      expect(await exists(oldMailProblem.id)).toBe(false);
      // A mail problem waits for the long period; a young claim is no stale one whatever the request's age.
      expect(await exists(mailProblem.id)).toBe(true);
      for (const kept of [newPending, newDeclined, newAccepted, accepting]) expect(await exists(kept.id), kept.email).toBe(true);
      // The account of an accepted request is not touched; an address can be requested again afterwards.
      expect((await publicPost({ name: "Back", email: addr("r-old-pending") })).status).toBe(202);
      expect(await requestsOf(addr("r-old-pending"))).toHaveLength(1);
    });
  });
});
