import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDatabase, db } from "../db/client.js";
import { clubPlatformStatus } from "../db/schema/club-platform.js";
import { messageDeliveries, pushTokens } from "../db/schema/communication.js";
import { jobs } from "../db/schema/jobs.js";
import { requestClubDeletion } from "../lib/club-deletion.js";
import { deletionWorker, dropDeletion, patchRequest } from "../lib/club-deletion-test-support.js";
import { JobRegistry } from "../lib/jobs/registry.js";
import { JobWorker } from "../lib/jobs/worker.js";
import { EMAIL_JOB_TYPE, handleEmailDelivery, handlePushDelivery, notify, PUSH_JOB_TYPE, setMailSender, setPushFetch } from "../lib/notify/index.js";
import { clubDeletionRoutes } from "./club-deletion.js";
import { clubMemberRoutes } from "./club-members.js";
import { createClub, dropClubs, installErrorHandler, requester } from "./forms-test-support.js";

/** Wave 18 review W1: a suspended club is told about its deletion, and its owner can still see, export and cancel. Real queue. */

const suffix = Date.now();
const app = new Hono();
app.route("/clubs", clubDeletionRoutes);
app.route("/club-members", clubMemberRoutes);
installErrorHandler(app);
const call = requester(app);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed response helper
const json = async (res: Response) => (await res.json()) as any;

describe("deletion of a suspended club", () => {
  let club: Awaited<ReturnType<typeof createClub>>;
  let requestId = "";
  const mails: string[] = [];
  const pushes: string[] = [];

  beforeAll(async () => {
    club = await createClub("delsus", suffix, { plain: null });
    await db.insert(pushTokens).values({ userId: club.members.plain!.userId, token: `ExponentPushToken[delsus-${suffix}]`, platform: "ios" });
    await db.insert(clubPlatformStatus).values({ clubId: club.clubId, suspendedAt: new Date(), suspensionReason: "Test", suspensionNote: null });
    setMailSender(async (mail) => {
      mails.push(mail.to);
    });
    setPushFetch((async (_url: string, init: { body: string }) => {
      const messages = JSON.parse(init.body) as Array<{ to: string }>;
      pushes.push(...messages.map((m) => m.to));
      return new Response(JSON.stringify({ data: messages.map((_, i) => ({ status: "ok", id: `t-${suffix}-${i}` })) }), { status: 200, headers: { "content-type": "application/json" } });
    }) as never);
  }, 60_000);

  afterAll(async () => {
    setMailSender(null);
    setPushFetch(null);
    await dropDeletion(requestId);
    await db.delete(jobs).where(sql`${jobs.payload}::text LIKE ${`%t-${suffix}-%`}`);
    await dropClubs([club.clubId], club.userIds);
    await closeDatabase();
  });

  const code = async (res: Response) => [res.status, (await json(res)).error?.code];

  it("is locked completely while no deletion is announced", async () => {
    for (const [method, path] of [["GET", "deletion"], ["DELETE", "deletion"], ["GET", "archive-export"]] as const) expect(await code(await call(club.founder, `/clubs/${club.clubId}/${path}`, { method }))).toEqual([403, "CLUB_SUSPENDED"]);
    expect(await code(await call(club.members.plain!, "/club-members/me/data-export", { clubId: club.clubId }))).toEqual([403, "CLUB_SUSPENDED"]);
  });

  it("sends the announcement by e-mail and push, although every other message of the club is dropped", async () => {
    requestId = (await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: null })).id;
    await deletionWorker(requestId).drain();
    const registry = new JobRegistry();
    registry.registerJob(EMAIL_JOB_TYPE, handleEmailDelivery);
    registry.registerJob(PUSH_JOB_TYPE, handlePushDelivery);
    const mine = sql`(SELECT id::text FROM message_deliveries WHERE club_id = ${club.clubId})`;
    await new JobWorker({ registry, only: sql`(${jobs.payload}->>'deliveryId' IN ${mine} OR ${jobs.payload}->'deliveryIds'->>0 IN ${mine})` }).drain();
    const rows = await db.select().from(messageDeliveries).where(eq(messageDeliveries.clubId, club.clubId));
    expect(rows.filter((r) => r.channel === "email").map((r) => r.status)).toEqual(["sent", "sent"]);
    expect(rows.some((r) => r.errorCode === "club_suspended")).toBe(false);
    expect(mails.sort()).toEqual([`forms-delsus-founder-${suffix}@example.com`, `forms-delsus-plain-${suffix}@example.com`]);
    expect(pushes).toEqual([`ExponentPushToken[delsus-${suffix}]`]);
    const other = await notify({ clubId: club.clubId, class: "mandatory", eventKey: "club_application.approved", recipients: [{ userId: club.founder.userId, name: "x", email: "x@example.com" }], content: { title: "t", body: "b" }, channels: ["email"] });
    expect(other).toMatchObject({ recipients: 0, queuedEmail: 0 });
  });

  it("lets the owner see the state, export the archive and cancel; members can export their data; everything else stays locked", async () => {
    expect((await json(await call(club.founder, `/clubs/${club.clubId}/deletion`))).data).toMatchObject({ pending: true, status: "requested" });
    const archive = await call(club.founder, `/clubs/${club.clubId}/archive-export`, { method: "POST" });
    expect(archive.status).toBe(202);
    expect((await call(club.founder, `/clubs/${club.clubId}/archive-export`)).status).toBe(200);
    expect(await code(await call(club.members.plain!, `/clubs/${club.clubId}/archive-export`))).toEqual([403, "FORBIDDEN"]); // the exemption grants no right
    expect((await call(club.members.plain!, "/club-members/me/data-export", { clubId: club.clubId })).status).toBe(200);
    expect(await code(await call(club.founder, "/club-members", { clubId: club.clubId }))).toEqual([403, "CLUB_SUSPENDED"]);
    expect(await code(await call(club.founder, `/clubs/${club.clubId}/deletion`, { method: "POST", body: {} }))).toEqual([403, "CLUB_SUSPENDED"]);
    // Running: still nothing but the state.
    await patchRequest(requestId, { status: "deleting" });
    expect(await code(await call(club.founder, `/clubs/${club.clubId}/archive-export`))).toEqual([403, "CLUB_DELETION_PENDING"]);
    await patchRequest(requestId, { status: "requested" });
    expect((await call(club.founder, `/clubs/${club.clubId}/deletion`, { method: "DELETE" })).status).toBe(200);
    expect(await code(await call(club.founder, `/clubs/${club.clubId}/deletion`))).toEqual([403, "CLUB_SUSPENDED"]);
    expect(await db.select().from(clubPlatformStatus).where(and(eq(clubPlatformStatus.clubId, club.clubId)))).toHaveLength(1);
  });
});
