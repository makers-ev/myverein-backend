import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { member, organization, user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { clubDeletionRequests, deletedClubs, slugReservations } from "../db/schema/club-deletion.js";
import { clubMembers } from "../db/schema/club-members.js";
import { messageDeliveries, notificationPreferences, pushTokens } from "../db/schema/communication.js";
import { jobs } from "../db/schema/jobs.js";
import { createClub, dropClubs } from "../routes/forms-test-support.js";
import { cancelClubDeletion, requestClubDeletion } from "./club-deletion.js";
import { slugHash } from "./club-slug.js";
import { runClubDeletion } from "./club-deletion-job.js";
import { CLUB_DELETION_NOTIFY_JOB_TYPE, handleClubDeletionNotify } from "./club-deletion-notify.js";
import { runClubDeletionSweep } from "./club-deletion-sweep.js";
import { auditLog } from "../db/schema/audit-log.js";

vi.mock("../lib/email.js", () => ({ sendEmail: async () => undefined }));

/**
 * Wave 18 B6: ONE message to all members when the request is created (e-mail + push, own event key, mandatory), reminders to the
 * owner 7 days after and 2 days before the date, the confirmation after the deletion (name, date, protocol number) and the sweeper
 * that schedules all of it. Real Postgres.
 */

const suffix = Date.now();
const DAY = 86_400_000;
const REASON = "streng-interne-notiz";
const jobOf = (id: string, payload: Record<string, unknown>) => ({ id: "j", type: CLUB_DELETION_NOTIFY_JOB_TYPE, payload: { requestId: id, ...payload }, attempt: 1, maxAttempts: 5 });

describe("club deletion notices (Wave 18 B6)", () => {
  let club: Awaited<ReturnType<typeof createClub>>;
  let clubName = "";
  let withPush: string;
  let optedOut: string;
  let noEmailMember: string;
  const extraUsers: string[] = [];

  beforeAll(async () => {
    club = await createClub("delnote", suffix, { push: null, optout: null });
    clubName = `Forms delnote ${suffix}`;
    withPush = club.members.push!.userId;
    optedOut = club.members.optout!.userId;
    await db.insert(pushTokens).values({ userId: withPush, token: `ExponentPushToken[delnote-${suffix}]`, platform: "ios" });
    // The one who switched everything off still gets the legal notice by e-mail (mandatory).
    const optedMember = await db.query.clubMembers.findFirst({ where: and(eq(clubMembers.clubId, club.clubId), eq(clubMembers.lastUserId, optedOut)) });
    await db.insert(notificationPreferences).values([
      { userId: optedOut, category: "announcements", channel: "email", enabled: false },
      { userId: optedOut, category: "announcements", channel: "push", enabled: false },
    ]);
    // Members without an account: one with a contact address, one without.
    await db.insert(clubMembers).values({ clubId: club.clubId, displayName: "Ohne Konto Mit Mail", contactEmail: `ohnekonto-${suffix}@example.com`, status: "aktiv", joinedAt: "2020-01-01" });
    noEmailMember = (await db.insert(clubMembers).values({ clubId: club.clubId, displayName: "Ohne Konto Ohne Mail", status: "aktiv", joinedAt: "2020-01-01" }).returning())[0]!.id;
    // A member who left is not told.
    await db.insert(clubMembers).values({ clubId: club.clubId, displayName: "Längst Weg", contactEmail: `weg-${suffix}@example.com`, status: "ausgetreten", joinedAt: "2010-01-01", leftAt: "2015-01-01" });
    expect(optedMember).toBeTruthy();
  }, 60_000);

  afterAll(async () => {
    const reqs = await db.select({ id: clubDeletionRequests.id }).from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, club.clubId));
    const ids = reqs.map((r) => r.id);
    if (ids.length > 0) {
      await db.delete(deletedClubs).where(inArray(deletedClubs.requestId, ids));
      await db.delete(jobs).where(like(jobs.dedupeKey, `%${ids[0]}%`));
      await db.delete(messageDeliveries).where(inArray(messageDeliveries.refId, ids));
    }
    await db.delete(messageDeliveries).where(eq(messageDeliveries.eventKey, "club_deletion.confirmed"));
    await db.delete(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, club.clubId));
    await db.delete(slugReservations).where(eq(slugReservations.slugHash, slugHash(club.slug)));
    await dropClubs([club.clubId], [...club.userIds, ...extraUsers]);
    await closeDatabase();
  }, 60_000);

  const deliveries = (eventKey: string, refId: string) => db.select().from(messageDeliveries).where(and(eq(messageDeliveries.eventKey, eventKey), eq(messageDeliveries.refId, refId)));

  it("schedules exactly one announcement together with the request, and nothing when the request is refused", async () => {
    const request = await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: REASON });
    await expect(requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: null })).rejects.toMatchObject({ details: { code: "deletion_already_requested" } });
    const queued = await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_notify:${request.id}:%`));
    expect(queued.map((j) => j.payload)).toEqual([{ requestId: request.id, kind: "announce" }]);
  });

  it("tells every member once: e-mail, push and the in-app banner copy, mandatory, with date and right of access, never the reason", async () => {
    const [request] = await db.select().from(clubDeletionRequests).where(and(eq(clubDeletionRequests.clubId, club.clubId), eq(clubDeletionRequests.status, "requested")));
    await handleClubDeletionNotify(jobOf(request!.id, { kind: "announce" }));
    const rows = await deliveries("club_deletion.announced", request!.id);
    const of = (channel: string) => rows.filter((r) => r.channel === channel);
    const date = request!.scheduledFor.toISOString().slice(0, 10).split("-").reverse().join(".");

    // E-mail: every account (founder, push, optout) and the account-less member with an address; the one without address is "skipped".
    const mails = of("email");
    expect(mails.filter((r) => r.status === "queued").map((r) => r.address).sort()).toEqual(
      [`forms-delnote-founder-${suffix}@example.com`, `forms-delnote-push-${suffix}@example.com`, `forms-delnote-optout-${suffix}@example.com`, `ohnekonto-${suffix}@example.com`].sort(),
    );
    expect(mails.filter((r) => r.clubMemberId === noEmailMember).map((r) => r.status)).toEqual(["skipped_no_address"]);
    expect(mails.some((r) => r.address === `weg-${suffix}@example.com`)).toBe(false);
    // Opting out of club messages does not suppress this notice (mandatory); push only where there is a token and push is not off.
    expect(mails.find((r) => r.userId === optedOut)!.status).toBe("queued");
    expect(of("push").find((r) => r.userId === withPush)!.status).toBe("queued");
    expect(of("push").find((r) => r.userId === optedOut)!.status).toBe("skipped_no_address"); // no device registered
    // The banner copy for everybody with an account.
    expect(of("in_app").map((r) => r.userId).sort()).toEqual([club.founder.userId, withPush, optedOut].sort());

    const content = mails[0]!.content as { title: string; body: string; class: string; category: string };
    expect(content.class).toBe("mandatory");
    expect(content.category).toBe("decisions");
    expect(content.title).toContain(clubName);
    expect(content.title).toContain(date);
    expect(content.body).toContain(date);
    expect(content.body).toMatch(/Auskunftsrecht/);
    expect(content.body).toMatch(/unwiderruflich/);
    expect(JSON.stringify(rows.map((r) => r.content))).not.toContain(REASON);

    // Idempotent: a repeated job (retry, double start) sends nothing new.
    await handleClubDeletionNotify(jobOf(request!.id, { kind: "announce" }));
    expect((await deliveries("club_deletion.announced", request!.id)).length).toBe(rows.length);
  });

  it("sends nothing for a request that was cancelled in the meantime", async () => {
    const owner = club.founder.userId;
    await cancelClubDeletion({ clubId: club.clubId, userId: owner });
    const second = await requestClubDeletion({ clubId: club.clubId, userId: owner, reason: null });
    await cancelClubDeletion({ clubId: club.clubId, userId: owner });
    await handleClubDeletionNotify(jobOf(second.id, { kind: "announce" }));
    expect(await deliveries("club_deletion.announced", second.id)).toHaveLength(0);
  });

  describe("reminders and the sweeper", () => {
    let id = "";

    it("reminds the owner 7 days after the request, once, and only the owner", async () => {
      const row = await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: null, now: new Date(Date.now() - 8 * DAY) });
      id = row.id;
      const summary = await runClubDeletionSweep();
      expect(summary.reminders).toBeGreaterThanOrEqual(1);
      await runClubDeletionSweep();
      const queued = await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_notify:${id}:reminder_7d:%`));
      expect(queued).toHaveLength(1);
      await handleClubDeletionNotify(jobOf(id, { kind: "reminder_7d" }));
      const rows = await deliveries("club_deletion.reminder", `${id}#reminder_7d`);
      expect([...new Set(rows.map((r) => r.userId))]).toEqual([club.founder.userId]);
      expect(rows.map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
      expect((rows[0]!.content as { class: string }).class).toBe("mandatory");
      await handleClubDeletionNotify(jobOf(id, { kind: "reminder_7d" }));
      expect(await deliveries("club_deletion.reminder", `${id}#reminder_7d`)).toHaveLength(rows.length);
    });

    it("reminds 2 days before the date instead (not both) and not for a request on hold", async () => {
      await db.update(clubDeletionRequests).set({ requestedAt: new Date(Date.now() - 28 * DAY), scheduledFor: new Date(Date.now() + 1.5 * DAY) }).where(eq(clubDeletionRequests.id, id));
      await runClubDeletionSweep();
      expect(await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_notify:${id}:reminder_2d:%`))).toHaveLength(1);
      await db.update(clubDeletionRequests).set({ status: "on_hold" }).where(eq(clubDeletionRequests.id, id));
      await handleClubDeletionNotify(jobOf(id, { kind: "reminder_2d" }));
      const refId = `${id}#reminder_2d#${new Date(Date.now() + 1.5 * DAY).toISOString().slice(0, 10)}`;
      expect(await deliveries("club_deletion.reminder", refId)).toHaveLength(0);
      await db.update(clubDeletionRequests).set({ status: "requested" }).where(eq(clubDeletionRequests.id, id));
      await handleClubDeletionNotify(jobOf(id, { kind: "reminder_2d" }));
      const sent = await deliveries("club_deletion.reminder", refId);
      expect(sent.length).toBeGreaterThan(0);
      // The text counts the real days, not the configured 2.
      expect((sent[0]!.content as { body: string }).body).toMatch(/Das ist (morgen|in 2 Tagen)\./);
    });

    it("starts a due deletion once, restarts a running one whose runner is gone, and leaves a held or busy one alone", async () => {
      await db.update(clubDeletionRequests).set({ scheduledFor: new Date(Date.now() - 1000) }).where(eq(clubDeletionRequests.id, id));
      await runClubDeletionSweep();
      await runClubDeletionSweep();
      const started = await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_execute:${id}:0:%`));
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ type: "club_deletion_execute", payload: { requestId: id }, maxAttempts: 10 });

      await db.update(clubDeletionRequests).set({ status: "on_hold" }).where(eq(clubDeletionRequests.id, id));
      await runClubDeletionSweep();
      expect(await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_execute:${id}%`))).toHaveLength(1);

      // Running, a failure recorded, lease gone, backoff over, the first job finished: a fresh job under a new key.
      await db.update(jobs).set({ status: "done", finishedAt: new Date() }).where(like(jobs.dedupeKey, `club_deletion_execute:${id}%`));
      await db.update(clubDeletionRequests).set({ status: "deleting", attempts: 2, lastError: "Error: x", lockedUntil: new Date(Date.now() - 1000), nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(clubDeletionRequests.id, id));
      await runClubDeletionSweep();
      expect(await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_execute:${id}:2:%`))).toHaveLength(1);
      // Lease still valid or backoff running: not restarted.
      await db.update(clubDeletionRequests).set({ attempts: 3, lockedUntil: new Date(Date.now() + 60_000) }).where(eq(clubDeletionRequests.id, id));
      await db.update(jobs).set({ status: "done", finishedAt: new Date() }).where(like(jobs.dedupeKey, `club_deletion_execute:${id}%`));
      await runClubDeletionSweep();
      expect(await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_execute:${id}:3:%`))).toHaveLength(0);
      await db.update(clubDeletionRequests).set({ attempts: 4, lockedUntil: null, nextAttemptAt: new Date(Date.now() + 60_000) }).where(eq(clubDeletionRequests.id, id));
      await runClubDeletionSweep();
      expect(await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_execute:${id}:4:%`))).toHaveLength(0);
      await db.update(clubDeletionRequests).set({ status: "requested", attempts: 0, lastError: null, lockedUntil: null, nextAttemptAt: null }).where(eq(clubDeletionRequests.id, id));
    });
  });

  it("confirms the deletion to the owner afterwards with name, date and protocol number only, and scrubs the job", async () => {
    const [request] = await db.select().from(clubDeletionRequests).where(and(eq(clubDeletionRequests.clubId, club.clubId), eq(clubDeletionRequests.status, "requested")));
    await db.update(clubDeletionRequests).set({ scheduledFor: new Date(Date.now() - 1000), requestedBy: club.founder.userId }).where(eq(clubDeletionRequests.id, request!.id));
    expect(await runClubDeletion(request!.id)).toBe("done");
    expect(await db.query.organization.findFirst({ where: eq(organization.id, club.clubId) })).toBeUndefined();
    const [tomb] = await db.select().from(deletedClubs).where(eq(deletedClubs.requestId, request!.id));
    const [job] = await db.select().from(jobs).where(eq(jobs.dedupeKey, `club_deletion_notify:${request!.id}:confirmation`));
    expect(job!.payload).toMatchObject({ kind: "confirmation", clubName, protocolId: tomb!.id, ownerUserIds: [club.founder.userId] });

    await handleClubDeletionNotify({ id: job!.id, type: CLUB_DELETION_NOTIFY_JOB_TYPE, payload: job!.payload, attempt: 1, maxAttempts: 5 });
    const rows = await deliveries("club_deletion.confirmed", request!.id);
    expect(rows.map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
    expect(rows.every((r) => r.clubId === null && r.userId === club.founder.userId)).toBe(true);
    const mail = rows.find((r) => r.channel === "email")!;
    expect(mail).toMatchObject({ address: `forms-delnote-founder-${suffix}@example.com`, status: "queued" });
    const content = mail.content as { title: string; body: string };
    expect(content.body).toContain(clubName);
    expect(content.body).toContain(tomb!.id);
    // The copy in the app stays stored: neutral.
    expect(JSON.stringify(rows.find((r) => r.channel === "in_app")!.content)).not.toContain(clubName);
    expect(JSON.stringify(rows.find((r) => r.channel === "in_app")!.content)).toContain(tomb!.id);
    expect(content.body).toMatch(/\d{2}\.\d{2}\.\d{4}/);
    // Nothing about members, files or the reason.
    expect(JSON.stringify(content)).not.toMatch(/Ohne Konto|Längst Weg/);
    // The name and the owners are not kept in the finished job.
    const [scrubbed] = await db.select().from(jobs).where(eq(jobs.id, job!.id));
    expect(scrubbed!.payload).toEqual({ requestId: request!.id, kind: "confirmation", scrubbed: true });
    // Sending it twice (retry) changes nothing.
    await handleClubDeletionNotify({ id: job!.id, type: CLUB_DELETION_NOTIFY_JOB_TYPE, payload: job!.payload, attempt: 2, maxAttempts: 5 });
    expect(await deliveries("club_deletion.confirmed", request!.id)).toHaveLength(2);
    await db.delete(auditLog).where(and(eq(auditLog.eventType, "club_deletion.execute"), eq(auditLog.subjectId, request!.id)));
    expect(await db.select().from(member).where(eq(member.organizationId, club.clubId))).toHaveLength(0);
    expect((await db.select().from(user).where(eq(user.id, club.founder.userId))).length).toBe(1); // the account stays
  }, 60_000);
});
