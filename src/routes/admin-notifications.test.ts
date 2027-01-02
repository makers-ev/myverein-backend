import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { auth } from "../auth/auth.js";
import { user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { messageDeliveries, notificationPreferences, pushTokens } from "../db/schema/communication.js";
import { jobs } from "../db/schema/jobs.js";
import { notification } from "../db/schema/notifications.js";
import { toAppError } from "../lib/errors.js";
import { platformPushText } from "../lib/notify/platform-text.js";
import { ADMIN_NOTIFICATION_PUSH_JOB_TYPE, handleAdminNotificationPush, handlePushDelivery, PLATFORM_NOTIFICATION_EVENT_KEY, PUSH_JOB_TYPE, PUSH_RECEIPTS_JOB_TYPE, setPushFetch } from "../lib/notify/index.js";
import { adminNotificationRoutes } from "./admin-notifications.js";
import { notificationPreferenceRoutes } from "./notification-preferences.js";

/** Platform notifications as push: audience counts, one push per device even when a job is repeated, opt-outs, language, rights. */

const app = new Hono();
app.route("/admin/notifications", adminNotificationRoutes);
app.route("/notification-preferences", notificationPreferenceRoutes);
app.onError((err, c) => {
  const e = toAppError(err);
  return c.json(e.toJSON(), e.status as 400);
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Message { to: string; title: string; body: string; data: Json }
const sfx = randomUUID().slice(0, 8);
const tokenOf = (label: string) => `ExponentPushToken[${sfx}${label}xxxxxxxx]`;
const translations = { de: { title: "Wartung am Samstag", body: "Wir sind kurz offline." }, en: { title: "Maintenance on Saturday", body: "We are offline for a moment." } };

let adminCookie: string;
let plainCookie: string;
const ids: Record<string, string> = {};
const notificationIds: string[] = [];
let sent: Message[] = [];
/** Failure of the next request: an HTTP status, or an error thrown by fetch AFTER Expo got the messages unless `cause` says otherwise. */
let failNext: number | Error | "no tickets" | null = null;
/** Broadcasts reach every account of the shared test database: only the devices of this file count. */
const mine = () => sent.filter((m) => m.to.includes(sfx));

async function signUp(label: string) {
  const email = `anp-${label}-${sfx}@example.com`;
  const { user: created } = await auth.api.createUser({ body: { email, password: "test-password-123!", name: label } });
  await db.update(user).set({ emailVerified: true, ...(label === "admin" ? { role: "admin" } : {}) }).where(eq(user.id, created.id));
  ids[label] = created.id;
  const res = await auth.api.signInEmail({ body: { email, password: "test-password-123!" }, asResponse: true });
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

const call = (cookie: string | null, path: string, init: { method?: string; body?: unknown } = {}) =>
  app.request(path, { method: init.method ?? "GET", headers: { ...(cookie ? { cookie } : {}), "x-forwarded-for": randomUUID(), "content-type": "application/json" }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });

async function create(body: Json): Promise<Json> {
  const res = await call(adminCookie, "/admin/notifications", { method: "POST", body: { translations, deletable: true, ...body } });
  expect(res.status).toBe(201);
  const { data } = (await res.json()) as Json;
  notificationIds.push(data.id);
  return data;
}

const fanOut = (notificationId: string, attempt = 1) => handleAdminNotificationPush({ id: randomUUID(), type: ADMIN_NOTIFICATION_PUSH_JOB_TYPE, payload: { notificationId }, attempt, maxAttempts: 3 });
const deliveriesOf = (notificationId: string) => db.select().from(messageDeliveries).where(and(eq(messageDeliveries.eventKey, PLATFORM_NOTIFICATION_EVENT_KEY), eq(messageDeliveries.refId, notificationId)));
async function sendJobsOf(notificationId: string): Promise<Array<Record<string, unknown>>> {
  const rows = await deliveriesOf(notificationId);
  const all = await db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.type, PUSH_JOB_TYPE));
  return all.map((j) => j.payload).filter((p) => rows.some((r) => (p.deliveryIds as string[]).includes(r.id)));
}
async function send(notificationId: string, attempt = 1) {
  for (const payload of await sendJobsOf(notificationId)) await handlePushDelivery({ id: randomUUID(), type: PUSH_JOB_TYPE, payload, attempt, maxAttempts: 3 });
}
const setPref = (label: string, category: string, enabled: boolean) => db.insert(notificationPreferences).values({ userId: ids[label]!, category, channel: "push", enabled });

beforeAll(async () => {
  adminCookie = await signUp("admin");
  plainCookie = await signUp("plain");
  for (const label of ["two", "english", "nodevice", "optout", "alloff", "banned"]) {
    ids[label] = `anp-${label}-${sfx}`;
    await db.insert(user).values({ id: ids[label]!, name: label, email: `${ids[label]}@example.test`, emailVerified: true, banned: label === "banned" });
  }
  await db.insert(pushTokens).values([
    { userId: ids.two!, token: tokenOf("two1"), platform: "ios" },
    { userId: ids.two!, token: tokenOf("two2"), platform: "android", language: "de" },
    { userId: ids.two!, token: tokenOf("twoOff"), platform: "android", disabledAt: new Date() },
    { userId: ids.english!, token: tokenOf("english"), platform: "ios", language: "en" },
    { userId: ids.optout!, token: tokenOf("optout"), platform: "ios" },
    { userId: ids.alloff!, token: tokenOf("alloff"), platform: "ios" },
    { userId: ids.banned!, token: tokenOf("banned"), platform: "ios" },
  ]);
  await setPref("optout", "platform", false);
  for (const category of ["announcements", "events", "reminders"]) await setPref("alloff", category, false);
}, 60_000);

beforeEach(() => {
  sent = [];
  failNext = null;
  setPushFetch(async (_url, init) => {
    const failure = failNext;
    failNext = null;
    if (typeof failure === "number") return { ok: false, status: failure, json: async () => ({}) };
    if (failure instanceof Error) throw failure;
    if (failure === "no tickets") return { ok: true, status: 200, json: async () => ({ data: [] }) };
    const messages = JSON.parse(init.body) as Message[];
    sent.push(...messages);
    return { ok: true, status: 200, json: async () => ({ data: messages.map(() => ({ status: "ok", id: randomUUID() })) }) };
  });
});
afterEach(() => setPushFetch(null));

afterAll(async () => {
  for (const id of notificationIds) {
    const rows = await deliveriesOf(id);
    for (const r of rows) await db.delete(jobs).where(and(eq(jobs.type, PUSH_JOB_TYPE), sql`${jobs.payload}::text like ${`%${r.id}%`}`));
    if (rows.length) await db.delete(messageDeliveries).where(inArray(messageDeliveries.id, rows.map((r) => r.id)));
    await db.delete(jobs).where(eq(jobs.dedupeKey, `${ADMIN_NOTIFICATION_PUSH_JOB_TYPE}:${id}`));
  }
  // Receipt jobs of the devices of this file (parallel test files have their own).
  for (const { id } of await db.select({ id: pushTokens.id }).from(pushTokens).where(inArray(pushTokens.userId, Object.values(ids)))) {
    await db.delete(jobs).where(and(eq(jobs.type, PUSH_RECEIPTS_JOB_TYPE), sql`${jobs.payload}::text like ${`%${id}%`}`));
  }
  if (notificationIds.length) await db.delete(notification).where(inArray(notification.id, notificationIds));
  await db.delete(user).where(inArray(user.id, Object.values(ids)));
  await closeDatabase();
});

describe("POST /admin/notifications with push", () => {
  it("is for platform admins only", async () => {
    for (const cookie of [null, plainCookie]) {
      expect((await call(cookie, "/admin/notifications/audience")).status).toBe(401);
      expect((await call(cookie, "/admin/notifications", { method: "POST", body: { translations, deletable: true } })).status).toBe(401);
    }
  });

  it("counts recipients and those with an active device, without personal data", async () => {
    const counts = async (label: string) => ((await (await call(adminCookie, `/admin/notifications/audience?targetUserId=${ids[label]}`)).json()) as Json).data;
    expect(await counts("two")).toEqual({ recipients: 1, recipientsWithPushToken: 1 });
    expect(await counts("nodevice")).toEqual({ recipients: 1, recipientsWithPushToken: 0 });
    expect(await counts("banned")).toEqual({ recipients: 0, recipientsWithPushToken: 0 });
    const all = ((await (await call(adminCookie, "/admin/notifications/audience")).json()) as Json).data;
    expect(Object.keys(all).sort()).toEqual(["recipients", "recipientsWithPushToken"]);
    expect(all.recipients).toBeGreaterThanOrEqual(7);
    expect(all.recipientsWithPushToken).toBeGreaterThanOrEqual(4);
    expect(all.recipientsWithPushToken).toBeLessThan(all.recipients);
    expect((await call(adminCookie, "/admin/notifications/audience?targetUserId=nope")).status).toBe(404);
    expect((await call(adminCookie, "/admin/notifications", { method: "POST", body: { translations, deletable: true, targetUserId: "nope" } })).status).toBe(404);
  });

  it("queues one push job by default and none with push: false; the audit entry carries no text", async () => {
    const jobOf = (id: string) => db.select().from(jobs).where(eq(jobs.dedupeKey, `${ADMIN_NOTIFICATION_PUSH_JOB_TYPE}:${id}`));
    const on = await create({ targetUserId: ids.two });
    expect(on).toMatchObject({ push: true, audience: { recipients: 1, recipientsWithPushToken: 1 } });
    expect((await jobOf(on.id)).map((j) => j.payload)).toEqual([{ notificationId: on.id }]);
    const off = await create({ targetUserId: ids.two, push: false });
    expect(off.push).toBe(false);
    expect(await jobOf(off.id)).toEqual([]);
    const [entry] = await db.select().from(auditLog).where(and(eq(auditLog.eventType, "admin.notification_create"), eq(auditLog.subjectId, on.id)));
    expect(entry!.payload).toMatchObject({ notificationId: on.id, broadcast: false, push: true, recipients: 1 });
    expect(JSON.stringify(entry!.payload)).not.toContain("Wartung");
  });

  it("broadcast: one push per device in its language, opening the inbox; opted-out, banned and device-less people get none", async () => {
    const n = await create({});
    await fanOut(n.id);
    await send(n.id);
    expect(mine().map((m) => m.to).sort()).toEqual([tokenOf("english"), tokenOf("two1"), tokenOf("two2")].sort());
    const byToken = new Map(mine().map((m) => [m.to, m]));
    expect(byToken.get(tokenOf("english"))).toMatchObject({ title: translations.en.title, body: translations.en.body });
    expect(byToken.get(tokenOf("two1"))).toMatchObject({ title: translations.de.title, data: { type: "message", source: "platform", notificationId: n.id, urgent: false } });
    const people = (await deliveriesOf(n.id)).map((d) => d.userId);
    for (const label of ["nodevice", "optout", "alloff", "banned"]) expect(people, label).not.toContain(ids[label]);
    // the delivery row holds no copy of the text
    expect(JSON.stringify(await deliveriesOf(n.id))).not.toContain("Wartung");
  });

  it("sends nothing twice when either job is repeated", async () => {
    const n = await create({ targetUserId: ids.two });
    await fanOut(n.id);
    await fanOut(n.id, 2);
    expect(await sendJobsOf(n.id)).toHaveLength(1);
    await send(n.id);
    await send(n.id, 2);
    await fanOut(n.id, 3);
    await send(n.id, 3);
    expect(mine().map((m) => m.to).sort()).toEqual([tokenOf("two1"), tokenOf("two2")].sort());
  });

  it.each([
    ["429", 429],
    ["400", 400],
    ["no connection", new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) })],
  ])("retries after a request that certainly sent nothing (%s) and then sends once", async (_name, failure) => {
    const n = await create({ targetUserId: ids.two });
    await fanOut(n.id);
    failNext = failure;
    await expect(send(n.id)).rejects.toThrow("push delivery failed");
    expect((await deliveriesOf(n.id))[0]!.status).toBe("queued");
    await send(n.id, 2);
    await send(n.id, 3);
    expect(mine()).toHaveLength(2);
    expect((await deliveriesOf(n.id))[0]!.status).toBe("sent");
  });

  it.each([
    ["timeout", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
    ["dropped connection", new TypeError("fetch failed", { cause: Object.assign(new Error("read"), { code: "ECONNRESET" }) })],
    ["503", 503],
    ["408", 408],
    ["missing tickets", "no tickets" as const],
  ])("does not repeat a push when it is unclear whether Expo took it (%s)", async (_name, failure) => {
    const n = await create({ targetUserId: ids.two });
    await fanOut(n.id);
    failNext = failure;
    await send(n.id);
    expect((await deliveriesOf(n.id))[0]).toMatchObject({ status: "failed", errorCode: "push_unconfirmed" });
    await send(n.id, 2);
    await fanOut(n.id, 2);
    expect(mine()).toHaveLength(0);
  });

  it("does not repeat a push whose sender died around the request, and two parallel runs send once", async () => {
    const n = await create({ targetUserId: ids.two });
    await fanOut(n.id);
    await db.update(messageDeliveries).set({ status: "sending", attempts: 1 }).where(eq(messageDeliveries.refId, n.id));
    await send(n.id, 2);
    expect(mine()).toHaveLength(0);
    expect((await deliveriesOf(n.id))[0]).toMatchObject({ status: "failed", errorCode: "push_unconfirmed" });

    const other = await create({ targetUserId: ids.two });
    await fanOut(other.id);
    await Promise.all([send(other.id), send(other.id)]);
    expect(mine()).toHaveLength(2);
  });

  it("checks opt-outs and the notification again at send time", async () => {
    const n = await create({ targetUserId: ids.english });
    await fanOut(n.id);
    const res = await app.request("/notification-preferences", { headers: { cookie: plainCookie, "x-forwarded-for": randomUUID() } });
    expect(res.status).toBe(200);
    for (const category of ["announcements", "events", "reminders"]) await setPref("english", category, false);
    await send(n.id);
    expect((await deliveriesOf(n.id))[0]!.status).toBe("skipped_optout");
    await db.delete(notificationPreferences).where(eq(notificationPreferences.userId, ids.english!));

    const gone = await create({ targetUserId: ids.english });
    await fanOut(gone.id);
    expect((await call(adminCookie, `/admin/notifications/${gone.id}`, { method: "DELETE" })).status).toBe(204);
    await send(gone.id);
    await fanOut(gone.id);
    expect((await deliveriesOf(gone.id))[0]).toMatchObject({ status: "skipped", errorCode: "withdrawn" });
    expect(mine()).toHaveLength(0);
  });
});

describe("a ban between the fan-out and the send", () => {
  it("stops the push; an expired ban does not", async () => {
    const n = await create({ targetUserId: ids.two });
    await fanOut(n.id);
    await db.update(user).set({ banned: true, banExpires: null }).where(eq(user.id, ids.two!));
    await send(n.id);
    expect((await deliveriesOf(n.id))[0]).toMatchObject({ status: "skipped", errorCode: "account_banned" });
    expect(mine()).toHaveLength(0);

    await db.update(user).set({ banExpires: new Date(Date.now() - 86_400_000) }).where(eq(user.id, ids.two!));
    const later = await create({ targetUserId: ids.two });
    await fanOut(later.id);
    await send(later.id);
    expect(mine()).toHaveLength(2);
    await db.update(user).set({ banned: false, banExpires: null }).where(eq(user.id, ids.two!));
  });
});

describe("preference `platform`", () => {
  const put = (preferences: unknown[], clubId?: string) => call(plainCookie, "/notification-preferences", { method: "PUT", body: { preferences, ...(clubId ? { clubId } : {}) } });

  it("is listed globally with push only, on by default, and can be switched", async () => {
    const data = ((await (await call(plainCookie, "/notification-preferences")).json()) as Json).data;
    expect(data.categories.find((c: Json) => c.category === "platform").channels).toEqual([{ channel: "in_app", enabled: true, switchable: false }, { channel: "push", enabled: true, switchable: true }]);
    expect(data.pushOffEverywhere).toBe(false);
    const off = ((await (await put([{ category: "platform", channel: "push", enabled: false }])).json()) as Json).data;
    expect(off.categories.find((c: Json) => c.category === "platform").channels[1].enabled).toBe(false);
    const all = ((await (await put(["announcements", "events", "reminders"].map((category) => ({ category, channel: "push", enabled: false })))).json()) as Json).data;
    expect(all.pushOffEverywhere).toBe(true);
  });

  it("has no e-mail channel and no club-specific value", async () => {
    const mail = await put([{ category: "platform", channel: "email", enabled: false }]);
    expect(mail.status).toBe(422);
    expect(((await mail.json()) as Json).error.details.code).toBe("channel_not_switchable");
    const club = await put([{ category: "platform", channel: "push", enabled: false }], "some-club");
    expect(club.status).toBe(422);
    expect(((await club.json()) as Json).error.details.code).toBe("category_not_per_club");
  });
});

describe("platformPushText", () => {
  it("falls back to German and shortens long texts", () => {
    expect(platformPushText(translations, "fr").title).toBe(translations.de.title);
    expect(platformPushText(translations, "constructor").title).toBe(translations.de.title);
    const long = platformPushText({ de: { title: "T".repeat(200), body: "ä".repeat(2000) } }, null);
    expect([...long.title]).toHaveLength(100);
    expect([...long.body]).toHaveLength(240);
    expect(long.body.endsWith("…")).toBe(true);
  });
});

