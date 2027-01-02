import { randomUUID } from "node:crypto";

import { and, eq, getTableColumns, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auth } from "../auth/auth.js";
import { account, organization, session, twoFactor, user, verification } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { accountEmailChanges, accountExportRequests } from "../db/schema/account-export.js";
import { auditLog } from "../db/schema/audit-log.js";
import { clubMembers } from "../db/schema/club-members.js";
import { clubAnnouncements, messageDeliveries, pushTokens } from "../db/schema/communication.js";
import { jobs } from "../db/schema/jobs.js";
import { notification, notificationState } from "../db/schema/notifications.js";
import { rateLimitEvents } from "../db/schema/rate-limits.js";
import { toAppError } from "../lib/errors.js";
import { ACCOUNT_EXPORT_EVENT_KEY, EMAIL_JOB_TYPE, handleEmailDelivery, setMailSender, type MailSender } from "../lib/notify/index.js";
import { buildAccountExport } from "../lib/privacy/account-export.js";
import { purgeAccountExportRequests } from "../lib/privacy/account-export-request.js";
import { accountExportRoutes, adminDataExportRoutes } from "./account-export.js";

const queue = vi.hoisted(() => ({ fail: false }));
vi.mock("../lib/jobs/queue.js", async (original) => {
  const actual = await original<typeof import("../lib/jobs/queue.js")>();
  return { ...actual, enqueue: (...args: Parameters<typeof actual.enqueue>) => (queue.fail ? Promise.reject(new Error("queue down")) : actual.enqueue(...args)) };
});

/** Account export (Art. 15): content boundaries (no secrets, no club content, no other people), delivery, rights, limits, audit. */

const app = new Hono();
app.route("/me", accountExportRoutes);
app.route("/admin/data-export", adminDataExportRoutes);
app.onError((err, c) => {
  const e = toAppError(err);
  return c.json(e.toJSON(), e.status as 400);
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sfx = randomUUID().slice(0, 8);
const REASON = "Auskunft per Brief angefordert";
const PASSWORD = "test-password-123!";
const ids: Record<string, string> = {};
const cookies: Record<string, string> = {};
const emailOf = (label: string) => `axp-${label}-${sfx}@example.com`;
let clubId: string;
let sent: Array<Parameters<MailSender>[0]> = [];
const notificationIds: string[] = [];

async function signUp(label: string, role?: "admin") {
  const { user: created } = await auth.api.createUser({ body: { email: emailOf(label), password: PASSWORD, name: `Axp ${label}` } });
  await db.update(user).set({ emailVerified: true, ...(role ? { role } : {}) }).where(eq(user.id, created.id));
  ids[label] = created.id;
  const res = await auth.api.signInEmail({ body: { email: emailOf(label), password: PASSWORD }, asResponse: true });
  cookies[label] = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

const call = (label: string | null, path: string, init: { method?: string; body?: unknown } = {}) =>
  app.request(path, { method: init.method ?? "GET", headers: { ...(label ? { cookie: cookies[label]! } : {}), "x-forwarded-for": randomUUID(), "content-type": "application/json" }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
const sendExport = (by: string | null, userId: string, body: unknown = { reason: REASON }) => call(by, `/admin/data-export/${userId}`, { method: "POST", body });
const codeOf = async (res: Response) => ((await res.json()) as Json).error.details?.code;

async function deliver(requestId: string) {
  const [row] = await db.select().from(messageDeliveries).where(eq(messageDeliveries.refId, requestId));
  await handleEmailDelivery({ id: randomUUID(), type: EMAIL_JOB_TYPE, payload: { deliveryId: row!.id }, attempt: 1, maxAttempts: 3 });
  return (await db.select().from(messageDeliveries).where(eq(messageDeliveries.id, row!.id)))[0]!;
}
const clearLimits = () => db.delete(rateLimitEvents).where(inArray(rateLimitEvents.subject, Object.values(ids)));

beforeAll(async () => {
  process.env.MAIL_SEND_RATE = "0";
  await signUp("admin", "admin");
  for (const label of ["anna", "ben", "owner", "fresh", "moved", "status"]) await signUp(label);

  clubId = (await auth.api.createOrganization({ body: { name: `Axp Club ${sfx}`, slug: `axp-${sfx}`, userId: ids.owner! } }))!.id;
  await auth.api.addMember({ body: { userId: ids.anna!, organizationId: clubId, role: "member" } });
  await auth.api.addMember({ body: { userId: ids.ben!, organizationId: clubId, role: "member" } });
  await db.update(clubMembers).set({ phone: `CLUBPHONE-${sfx}`, street: `CLUBSTREET-${sfx}` }).where(eq(clubMembers.clubId, clubId));
  await db.insert(clubAnnouncements).values({ clubId, title: `CLUB-NEWS-${sfx}`, body: "x", status: "sent" });

  await db.insert(account).values({ id: `axp-oauth-${sfx}`, accountId: "google-4711", providerId: "google", userId: ids.anna!, accessToken: `SECRET-access-${sfx}`, refreshToken: `SECRET-refresh-${sfx}`, idToken: `SECRET-id-${sfx}`, updatedAt: new Date() });
  await db.insert(twoFactor).values({ id: `axp-2fa-${sfx}`, secret: `SECRET-totp-${sfx}`, backupCodes: `SECRET-backup-${sfx}`, userId: ids.anna! });
  await db.insert(session).values({ id: `axp-imp-${sfx}`, token: `SECRET-session-${sfx}`, userId: ids.anna!, impersonatedBy: ids.admin!, ipAddress: "203.0.113.77", userAgent: "AdminBrowser", expiresAt: new Date(Date.now() + 3_600_000), updatedAt: new Date() });
  await db.insert(pushTokens).values({ userId: ids.anna!, token: `ExponentPushToken[SECRET${sfx}device]`, platform: "ios" });
  const tr = (text: string) => ({ de: { title: text, body: text }, en: { title: text, body: text } });
  const rows = await db
    .insert(notification)
    .values([
      { kind: "admin", targetUserId: ids.anna!, translations: tr(`FOR-ANNA-${sfx}`) },
      { kind: "admin", targetUserId: ids.ben!, translations: tr(`FOR-BEN-${sfx}`) },
      { kind: "admin", targetUserId: null, translations: tr(`FOR-ALL-${sfx}`), createdByAdminId: ids.admin! },
      { kind: "admin", targetUserId: null, translations: tr(`BEFORE-${sfx}`), createdAt: new Date("2020-01-01") },
      { kind: "admin", targetUserId: ids.anna!, translations: tr(`APPLICANT-${sfx}`), dedupeKey: `club_registration.review:${sfx}` },
    ])
    .returning({ id: notification.id });
  notificationIds.push(...rows.map((r) => r.id));
  await db.insert(notificationState).values({ notificationId: rows[0]!.id, userId: ids.anna!, read: true, readAt: new Date() });
}, 60_000);

beforeEach(async () => {
  sent = [];
  setMailSender(async (mail) => {
    sent.push(mail);
  });
  await clearLimits();
});
afterEach(() => setMailSender(null));

afterAll(async () => {
  await db.delete(organization).where(eq(organization.id, clubId));
  await db.delete(notification).where(inArray(notification.id, notificationIds));
  const rows = await db.select({ id: messageDeliveries.id }).from(messageDeliveries).where(inArray(messageDeliveries.userId, Object.values(ids)));
  if (rows.length) {
    await db.delete(jobs).where(inArray(jobs.dedupeKey, rows.map((r) => `${EMAIL_JOB_TYPE}:${r.id}`)));
    await db.delete(messageDeliveries).where(inArray(messageDeliveries.id, rows.map((r) => r.id)));
  }
  await clearLimits();
  await db.delete(user).where(inArray(user.id, Object.values(ids)));
  await closeDatabase();
});

/** All keys of a JSON value, at any depth. */
const keysOf = (value: unknown): string[] => (Array.isArray(value) ? value.flatMap(keysOf) : value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)]) : []);

describe("GET /me/account-export", () => {
  it("needs a session and answers the own account as an uncached download", async () => {
    expect((await call(null, "/me/account-export")).status).toBe(401);
    const res = await call("anna", "/me/account-export");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="myverein-kontodaten-\d{4}-\d\d-\d\d\.json"$/);
    const data = (await res.json()) as Json;
    expect(data.account).toMatchObject({ id: ids.anna, email: emailOf("anna"), emailVerified: true });
    expect(data.signInMethods.map((m: Json) => m.provider).sort()).toEqual(["credential", "google"]);
    expect(data.sessions.length).toBeGreaterThanOrEqual(2);
    expect(data.devices).toEqual([expect.objectContaining({ platform: "ios", active: true, tokenEnding: "…vice" })]);
    expect(data.clubs).toEqual([expect.objectContaining({ id: clubId, name: `Axp Club ${sfx}`, status: "current" })]);
    expect(data.platformNotifications.find((n: Json) => n.id === notificationIds[0])).toMatchObject({ read: true, toEveryone: false });
  });

  it("names what is stored but not listed: reasons of requests and delivery records with their period", async () => {
    const notes = (await buildAccountExport(ids.anna!)).notes.join(" ");
    expect(notes).toMatch(/Begründung.*drei Jahre.*Versandnachweise.*höchstens 90 Tage/);
  });

  it("contains no secrets", async () => {
    const data = await buildAccountExport(ids.anna!);
    const text = JSON.stringify(data);
    expect(text).not.toContain("SECRET");
    const [credential] = await db.select().from(account).where(and(eq(account.userId, ids.anna!), eq(account.providerId, "credential")));
    expect(credential!.password).toBeTruthy();
    expect(text).not.toContain(credential!.password!);
    for (const s of await db.select().from(session).where(eq(session.userId, ids.anna!))) expect(text).not.toContain(s.token);
    // Anything that looks like a hash, a JWT or a full push token.
    expect(text).not.toMatch(/[a-f0-9]{40,}/i);
    expect(text).not.toMatch(/\$(?:2[aby]|argon2|scrypt)|eyJ[A-Za-z0-9_-]{10,}|Expo(?:nent)?PushToken\[/);
    // No secret column of the auth tables under its own name either.
    const secretColumns = [account, session, twoFactor, verification].flatMap((t) => Object.entries(getTableColumns(t)).flatMap(([key, col]) => [key, col.name])).filter((n) => /token|password|secret|backup|^value$/i.test(n));
    expect(secretColumns).toEqual(expect.arrayContaining(["password", "accessToken", "refreshToken", "idToken", "token", "secret", "backupCodes"]));
    const keys = new Set(keysOf(data));
    for (const name of secretColumns) expect(keys.has(name), name).toBe(false);
  });

  it("contains no club content and no data of other people", async () => {
    const text = JSON.stringify(await buildAccountExport(ids.anna!));
    for (const foreign of ["CLUBSTREET", "CLUBPHONE", `CLUB-NEWS-${sfx}`, `FOR-BEN-${sfx}`, `APPLICANT-${sfx}`, `BEFORE-${sfx}`, emailOf("ben"), emailOf("admin"), ids.ben!, ids.admin!, ids.owner!, "203.0.113.77", "AdminBrowser"]) expect(text, foreign).not.toContain(foreign);
    expect(text).toContain(`FOR-ANNA-${sfx}`);
    expect(text).toContain(`FOR-ALL-${sfx}`);
    expect(text).toContain("openedBySupport\":true");
  });

  it("is refused while an admin acts as the user", async () => {
    await db.update(session).set({ impersonatedBy: ids.admin! }).where(eq(session.userId, ids.fresh!));
    const res = await call("fresh", "/me/account-export");
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe("impersonation_not_allowed");
    await db.update(session).set({ impersonatedBy: null }).where(eq(session.userId, ids.fresh!));
  });

  it("writes an audit entry without content and is limited per account", async () => {
    for (let i = 0; i < 5; i++) expect((await call("ben", "/me/account-export")).status).toBe(200);
    expect((await call("ben", "/me/account-export")).status).toBe(429);
    const rows = await db.select().from(auditLog).where(and(eq(auditLog.eventType, "account.export"), eq(auditLog.subjectId, ids.ben!)));
    expect(rows).toHaveLength(5);
    expect(Object.keys(rows[0]!.payload as object).sort()).toEqual(["bytes", "userId"]);
  });
});

describe("GET /admin/data-export/requests", () => {
  const list = async (userId: string) => ((await (await call("admin", `/admin/data-export/requests?userId=${userId}`)).json()) as Json).data as Json[];
  const run = async (requestId: string, attempt: number) => {
    const [row] = await db.select().from(messageDeliveries).where(eq(messageDeliveries.refId, requestId));
    return handleEmailDelivery({ id: randomUUID(), type: EMAIL_JOB_TYPE, payload: { deliveryId: row!.id }, attempt, maxAttempts: 2 });
  };
  const request = async () => ((await (await sendExport("admin", ids.status!)).json()) as Json).data.id as string;

  it("is for platform admins only", async () => {
    for (const who of [null, "anna"]) expect((await call(who, `/admin/data-export/requests?userId=${ids.anna}`)).status).toBe(401);
    expect((await call("admin", "/admin/data-export/requests?userId=")).status).toBe(422);
    expect((await call("admin", "/admin/data-export/requests")).status).toBe(200);
    expect(await list("nope")).toEqual([]);
  });

  it("shows queued, sent and a final failure of the mail server, without the address", async () => {
    const id = await request();
    expect(await list(ids.status!)).toEqual([{ id, userId: ids.status, requestedBy: ids.admin, reason: REASON, createdAt: expect.any(String), status: "queued", code: null, sentAt: null }]);
    setMailSender(async () => {
      throw Object.assign(new Error("refused"), { code: "EENVELOPE" });
    });
    await expect(run(id, 1)).rejects.toThrow();
    expect((await list(ids.status!))[0]).toMatchObject({ status: "queued", code: null }); // will be repeated
    await run(id, 2);
    expect((await list(ids.status!))[0]).toMatchObject({ id, status: "failed", code: "EENVELOPE", sentAt: null });

    setMailSender(async () => undefined);
    const second = await request();
    await run(second, 1);
    const rows = await list(ids.status!);
    expect(rows.map((r) => [r.id, r.status])).toEqual([[second, "sent"], [id, "failed"]]);
    expect(rows[0]!.sentAt).toEqual(expect.any(String));
    expect(JSON.stringify(rows)).not.toContain(emailOf("status"));
  });

  it("ends at once, without further attempts, when the address is not verified or the export is too large", async () => {
    const unverified = await request();
    await db.update(user).set({ emailVerified: false }).where(eq(user.id, ids.status!));
    await run(unverified, 1);
    expect((await list(ids.status!))[0]).toMatchObject({ id: unverified, status: "failed", code: "address_not_verified" });
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, ids.status!));

    const big = await request();
    const [n] = await db.insert(notification).values({ kind: "admin", targetUserId: ids.status!, translations: { de: { title: "T", body: "x".repeat(5 * 1024 * 1024) } } }).returning({ id: notification.id });
    notificationIds.push(n!.id);
    await run(big, 1);
    expect((await list(ids.status!))[0]).toMatchObject({ id: big, status: "failed", code: "export_too_large" });
    expect(sent).toHaveLength(0);
  });
});

describe("POST /admin/data-export/:userId", () => {
  it("is for platform admins only and does not tell others whether an account exists", async () => {
    for (const who of [null, "anna", "owner"]) for (const target of [ids.anna!, "nope"]) expect((await sendExport(who, target)).status).toBe(401);
    expect((await sendExport("admin", "nope")).status).toBe(404);
  });

  it("needs a reason of 10 to 1000 characters and accepts no address", async () => {
    for (const body of [{}, { reason: "kurz" }, { reason: "x".repeat(1001) }, { reason: REASON, email: "admin@example.com" }]) expect((await sendExport("admin", ids.anna!, body)).status).toBe(422);
  });

  it("mails the export to the verified address only; the admin, the delivery, the job and the audit never hold the content", async () => {
    const res = await sendExport("admin", ids.anna!);
    expect(res.status).toBe(202);
    const body = (await res.json()) as Json;
    expect(Object.keys(body.data).sort()).toEqual(["createdAt", "id", "status"]);
    const delivery = await deliver(body.data.id);
    expect(delivery.status).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: emailOf("anna"), sensitive: true });
    const file = sent[0]!.attachments!.find((a) => a.content)!;
    expect(file).toMatchObject({ contentType: "application/json" });
    const exported = JSON.parse(file.content!.toString("utf8")) as Json;
    expect(exported.account.id).toBe(ids.anna);
    expect(exported.accountExportsSent).toHaveLength(1);
    expect(file.content!.toString("utf8")).not.toContain(REASON);

    const [job] = await db.select().from(jobs).where(eq(jobs.dedupeKey, `${EMAIL_JOB_TYPE}:${delivery.id}`));
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.eventType, "admin.account_export"), eq(auditLog.subjectId, ids.anna!)));
    expect(audit).toMatchObject({ actorUserId: ids.admin });
    expect(audit!.payload).toEqual({ exportRequestId: body.data.id, userId: ids.anna });
    for (const stored of [delivery.content, job!.payload, audit!.payload]) expect(JSON.stringify(stored)).not.toMatch(/signInMethods|google-4711|FOR-ANNA/);
    expect((await db.select().from(accountExportRequests).where(eq(accountExportRequests.id, body.data.id)))[0]).toMatchObject({ reason: REASON, requestedBy: ids.admin });
  });

  it("refuses an unverified address, and sends nothing when the address changed after the request", async () => {
    await db.update(user).set({ emailVerified: false }).where(eq(user.id, ids.fresh!));
    const refused = await sendExport("admin", ids.fresh!);
    expect(refused.status).toBe(409);
    expect(await codeOf(refused)).toBe("email_not_verified");
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, ids.fresh!));

    const { data } = (await (await sendExport("admin", ids.fresh!)).json()) as Json;
    await db.update(user).set({ email: `other-${sfx}@example.com` }).where(eq(user.id, ids.fresh!));
    expect(await deliver(data.id)).toMatchObject({ status: "skipped", errorCode: "address_not_verified" });
    expect(sent).toHaveLength(0);
  });

  it("is refused for a week after an admin changed the address of the account", async () => {
    const base = process.env.BACKEND_URL ?? "http://localhost:3000";
    const res = await auth.handler(
      new Request(`${base}/api/auth/admin/update-user`, { method: "POST", headers: { cookie: cookies.admin!, origin: "http://localhost:3001", "content-type": "application/json" }, body: JSON.stringify({ userId: ids.moved, data: { email: `grabbed-${sfx}@example.com`, emailVerified: true } }) }),
    );
    expect(res.status).toBe(200);
    // the new address is unverified although the admin sent `emailVerified: true`
    expect(await codeOf(await sendExport("admin", ids.moved!))).toBe("email_not_verified");
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, ids.moved!));
    // the waiting period does not depend on the security notice
    await db.delete(messageDeliveries).where(and(eq(messageDeliveries.userId, ids.moved!), eq(messageDeliveries.eventKey, "account.email_changed")));
    const refused = await sendExport("admin", ids.moved!);
    expect(refused.status).toBe(409);
    expect(await codeOf(refused)).toBe("email_recently_changed");

    await db.update(accountEmailChanges).set({ changedAt: new Date(Date.now() - 7 * 86_400_000 - 1000) }).where(eq(accountEmailChanges.userId, ids.moved!));
    expect((await sendExport("admin", ids.moved!)).status).toBe(202);
  });

  it("records every real change of an address in the same transaction, and nothing else", async () => {
    const changes = () => db.select().from(accountEmailChanges).where(eq(accountEmailChanges.userId, ids.owner!));
    await db.update(user).set({ name: "Axp Owner", email: emailOf("owner").toUpperCase() }).where(eq(user.id, ids.owner!));
    expect(await changes()).toEqual([]);
    await expect(db.transaction(async (tx) => {
      await tx.update(user).set({ email: `rolled-back-${sfx}@example.com` }).where(eq(user.id, ids.owner!));
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await changes()).toEqual([]);
    await db.update(user).set({ email: `next-${sfx}@example.com` }).where(eq(user.id, ids.owner!));
    expect(await changes()).toHaveLength(1);
    await db.update(user).set({ email: emailOf("owner") }).where(eq(user.id, ids.owner!));
    expect(await changes()).toHaveLength(1);
    await db.delete(accountEmailChanges).where(eq(accountEmailChanges.userId, ids.owner!));
  });

  it("is refused from an impersonated session, without a mail transport, and above three exports per account and day", async () => {
    await db.update(session).set({ impersonatedBy: ids.owner! }).where(eq(session.userId, ids.admin!));
    expect(await codeOf(await sendExport("admin", ids.ben!))).toBe("impersonation_not_allowed");
    await db.update(session).set({ impersonatedBy: null }).where(eq(session.userId, ids.admin!));

    setMailSender(null);
    const noMail = await sendExport("admin", ids.ben!);
    expect(noMail.status).toBe(503);
    expect(await codeOf(noMail)).toBe("mail_not_configured");
    setMailSender(async () => undefined);

    for (let i = 0; i < 3; i++) expect((await sendExport("admin", ids.ben!)).status).toBe(202);
    expect((await sendExport("admin", ids.ben!)).status).toBe(429);
  });

  it("leaves no record, delivery or audit entry behind when the mail cannot be queued", async () => {
    const traces = async () => [
      await db.$count(accountExportRequests, eq(accountExportRequests.userId, ids.anna!)),
      await db.$count(messageDeliveries, and(eq(messageDeliveries.userId, ids.anna!), eq(messageDeliveries.eventKey, ACCOUNT_EXPORT_EVENT_KEY))),
      await db.$count(auditLog, and(eq(auditLog.eventType, "admin.account_export"), eq(auditLog.subjectId, ids.anna!))),
    ];
    const before = await traces();
    queue.fail = true;
    try {
      expect((await sendExport("admin", ids.anna!)).status).toBe(500);
    } finally {
      queue.fail = false;
    }
    expect(await traces()).toEqual(before);
  });

  it("limits the exports of one admin per hour", async () => {
    process.env.ACCOUNT_EXPORT_ADMIN_PER_HOUR = "1";
    try {
      expect((await sendExport("admin", ids.owner!)).status).toBe(202);
      expect((await sendExport("admin", ids.anna!)).status).toBe(429);
    } finally {
      delete process.env.ACCOUNT_EXPORT_ADMIN_PER_HOUR;
    }
  });

  it("removes the record after three years", async () => {
    const [old] = await db.insert(accountExportRequests).values({ userId: ids.owner!, reason: REASON, createdAt: new Date(Date.now() - 1100 * 86_400_000) }).returning();
    await purgeAccountExportRequests();
    const left = await db.select().from(accountExportRequests).where(eq(accountExportRequests.userId, ids.owner!));
    expect(left.map((r) => r.id)).not.toContain(old!.id);
    expect(left.length).toBeGreaterThan(0);
  });
});
