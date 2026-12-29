import { randomUUID } from "node:crypto";

import { and, eq, inArray, like } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { clubDeletionEvents, clubDeletionProposals, clubDeletionRequests } from "../db/schema/club-deletion.js";
import { messageDeliveries } from "../db/schema/communication.js";
import { jobs } from "../db/schema/jobs.js";
import { cancelClubDeletion, requestClubDeletion } from "../lib/club-deletion.js";
import { cancelDeletionByPlatform } from "../lib/club-deletion-admin.js";
import { deletionWorker } from "../lib/club-deletion-test-support.js";
import { runClubDeletionSweep } from "../lib/club-deletion-sweep.js";
import { adminClubDeletionRoutes } from "./admin-club-deletions.js";
import { clubDeletionRoutes } from "./club-deletion.js";
import { createClub, dropClubs, installErrorHandler, requester, signUpAndVerify, type Account } from "./forms-test-support.js";

vi.mock("../lib/email.js", () => ({ sendEmail: async () => undefined }));

/**
 * Wave 18 B7: the platform side of the club deletion. Rights matrix (only platform admins; owners of the club, members and
 * guests get 401), reasons are mandatory, four eyes for a deletion without a request, hold / expedite / cancel, the overview with
 * step, last error and "stuck", and the audit trail without free text.
 */

const app = new Hono();
app.route("/admin/club-deletions", adminClubDeletionRoutes);
app.route("/clubs", clubDeletionRoutes);
installErrorHandler(app);
const call = requester(app);
const suffix = Date.now();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed response helper
const json = async (res: Response) => (await res.json()) as any;
const REASON = "Rechtliche Anforderung nach Art. 17 DSGVO";

describe("admin club deletions (Wave 18 B7)", () => {
  let club: Awaited<ReturnType<typeof createClub>>;
  let other: Awaited<ReturnType<typeof createClub>>;
  let admin1: Account;
  let admin2: Account;
  let admin3: Account;
  const tidy: string[] = [];

  const open = async (clubId: string) => (await db.select().from(clubDeletionRequests).where(and(eq(clubDeletionRequests.clubId, clubId), inArray(clubDeletionRequests.status, ["requested", "on_hold", "deleting"]))))[0];
  const reset = async () => {
    const reqs = await db.select({ id: clubDeletionRequests.id }).from(clubDeletionRequests).where(inArray(clubDeletionRequests.clubId, [club.clubId, other.clubId]));
    tidy.push(...reqs.map((r) => r.id));
    await db.delete(clubDeletionProposals).where(inArray(clubDeletionProposals.clubId, [club.clubId, other.clubId]));
    await db.delete(clubDeletionRequests).where(inArray(clubDeletionRequests.clubId, [club.clubId, other.clubId]));
  };

  beforeAll(async () => {
    club = await createClub("deladm", suffix, { plain: null });
    other = await createClub("deladm-other", suffix);
    admin1 = await signUpAndVerify(`deladm-1-${suffix}@example.com`, "Admin Eins");
    admin2 = await signUpAndVerify(`deladm-2-${suffix}@example.com`, "Admin Zwei");
    admin3 = await signUpAndVerify(`deladm-3-${suffix}@example.com`, "Admin Drei");
    await db.update(user).set({ role: "admin" }).where(inArray(user.id, [admin1.userId, admin2.userId, admin3.userId]));
    // Sessions carry the role from the session lookup, sign in again is not needed: the guard reads the user row.
  }, 60_000);

  afterAll(async () => {
    await reset();
    await db.delete(jobs).where(like(jobs.dedupeKey, `%${suffix}%`));
    for (const id of tidy) await db.delete(jobs).where(like(jobs.dedupeKey, `%${id}%`));
    await db.delete(auditLog).where(inArray(auditLog.eventType, ["admin.club_deletion_propose", "admin.club_deletion_confirm", "admin.club_deletion_expedite", "admin.club_deletion_hold", "admin.club_deletion_unhold", "admin.club_deletion_cancel", "admin.club_deletion_reject"]));
    await dropClubs([club.clubId, other.clubId], [...club.userIds, ...other.userIds, admin1.userId, admin2.userId, admin3.userId]);
    await closeDatabase();
  });

  describe("rights matrix", () => {
    const fakeId = randomUUID();
    const endpoints: Array<[string, () => string, unknown]> = [
      ["GET", () => "/admin/club-deletions", undefined],
      ["GET", () => `/admin/club-deletions/${fakeId}`, undefined],
      ["POST", () => "/admin/club-deletions", { clubId: "x", reason: REASON }],
      ["POST", () => `/admin/club-deletions/${fakeId}/expedite`, { reason: REASON }],
      ["POST", () => `/admin/club-deletions/${fakeId}/hold`, { reason: REASON }],
      ["POST", () => `/admin/club-deletions/${fakeId}/unhold`, { reason: REASON }],
      ["POST", () => `/admin/club-deletions/${fakeId}/cancel`, { reason: REASON }],
      ["POST", () => `/admin/club-deletions/proposals/${fakeId}/confirm`, undefined],
      ["POST", () => `/admin/club-deletions/proposals/${fakeId}/reject`, undefined],
    ];
    const send = (who: Account | null, method: string, path: string, body: unknown) =>
      app.request(path, { method, headers: { ...(who ? { cookie: who.cookie } : {}), "content-type": "application/json", "x-forwarded-for": randomUUID() }, body: body === undefined ? undefined : JSON.stringify(body) });

    it.each(endpoints.map(([m, p], i) => [`${m} ${p().replace(fakeId, ":id")}`, i] as const))("%s: no session, club owner, board and plain member are refused with 401", async (_label, i) => {
      const [method, path, body] = endpoints[i]!;
      const accounts: Array<Account | null> = [null, club.founder, club.members.plain!, other.founder];
      for (const who of accounts) expect((await send(who, method, path(), body)).status, `${method} ${path()}`).toBe(401);
    });

    it("a platform admin passes the guard everywhere (an unknown id answers 404, never 401/403)", async () => {
      for (const [method, path, body] of endpoints) {
        const status = (await send(admin1, method, path(), body)).status;
        expect([200, 201, 202, 404], `${method} ${path()}`).toContain(status);
      }
    });

    it("rejects a malformed id with 404 and a missing or short reason with 422", async () => {
      expect((await call(admin1, "/admin/club-deletions/not-a-uuid")).status).toBe(404);
      expect((await call(admin1, `/admin/club-deletions/${randomUUID()}/hold`, { method: "POST", body: { reason: "kurz" } })).status).toBe(422);
      expect((await call(admin1, `/admin/club-deletions/${randomUUID()}/expedite`, { method: "POST", body: {} })).status).toBe(422);
      expect((await call(admin1, "/admin/club-deletions", { method: "POST", body: { clubId: club.clubId, reason: "kurz" } })).status).toBe(422);
    });
  });

  describe("deletion without a request: four eyes", () => {
    it("needs a second admin: the proposer cannot confirm, the other admin creates the normal request", async () => {
      await reset();
      expect((await call(admin1, "/admin/club-deletions", { method: "POST", body: { clubId: "gibt-es-nicht", reason: REASON } })).status).toBe(404);
      const proposed = await call(admin1, "/admin/club-deletions", { method: "POST", body: { clubId: club.clubId, reason: REASON } });
      expect(proposed.status).toBe(201);
      const proposal = (await json(proposed)).data;
      expect(proposal).toMatchObject({ status: "pending", clubId: club.clubId });
      // The club is not locked by a proposal.
      expect(await open(club.clubId)).toBeUndefined();
      expect((await call(club.founder, "/my-clubs")).status).toBeLessThan(500);
      // One proposal per club.
      const again = await call(admin2, "/admin/club-deletions", { method: "POST", body: { clubId: club.clubId, reason: REASON } });
      expect(again.status).toBe(409);
      expect((await json(again)).error.details.code).toBe("proposal_pending");

      const self = await call(admin1, `/admin/club-deletions/proposals/${proposal.id}/confirm`, { method: "POST" });
      expect(self.status).toBe(403);
      expect((await json(self)).error.details.code).toBe("second_admin_required");
      expect(await open(club.clubId)).toBeUndefined();

      const confirmed = await call(admin2, `/admin/club-deletions/proposals/${proposal.id}/confirm`, { method: "POST" });
      expect(confirmed.status).toBe(200);
      const body = (await json(confirmed)).data;
      expect(body.proposal).toMatchObject({ status: "confirmed" });
      expect(body.request).toMatchObject({ status: "requested", origin: "platform", clubId: club.clubId });
      expect(new Date(body.request.scheduledFor).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
      expect(body.request.events).toEqual([expect.objectContaining({ action: "confirm", reason: REASON, actor: expect.objectContaining({ userId: admin2.userId }) })]);
      // The ordinary announcement to all members was scheduled with the request.
      expect(await db.select().from(jobs).where(eq(jobs.dedupeKey, `club_deletion_notify:${body.request.id}:announce`))).toHaveLength(1);
      // A decided proposal cannot be decided again.
      expect((await json(await call(admin2, `/admin/club-deletions/proposals/${proposal.id}/confirm`, { method: "POST" }))).error.details.code).toBe("proposal_decided");
      expect((await json(await call(admin2, `/admin/club-deletions/proposals/${proposal.id}/reject`, { method: "POST" }))).error.details.code).toBe("proposal_decided");
    });

    it("the owner sees where it comes from and cannot take a platform deletion back; the platform can", async () => {
      const status = (await json(await call(club.founder, `/clubs/${club.clubId}/deletion`))).data;
      expect(status).toMatchObject({ pending: true, status: "requested", origin: "platform" });
      const refused = await call(club.founder, `/clubs/${club.clubId}/deletion`, { method: "DELETE" });
      expect(refused.status).toBe(403);
      expect((await json(refused)).error.details.code).toBe("platform_deletion");
      expect(await open(club.clubId)).toBeDefined();

      const req = (await open(club.clubId))!;
      const cancelled = await call(admin1, `/admin/club-deletions/${req.id}/cancel`, { method: "POST", body: { reason: "Anforderung zurückgezogen" } });
      expect(cancelled.status).toBe(200);
      expect((await json(cancelled)).data).toMatchObject({ status: "cancelled" });
      expect(await open(club.clubId)).toBeUndefined();
      expect((await json(await call(admin1, `/admin/club-deletions/${req.id}/cancel`, { method: "POST", body: { reason: "Anforderung zurückgezogen" } }))).error.details.code).toBe("deletion_not_open");
    });

    it("a rejected or expired proposal does nothing; the sweeper expires it", async () => {
      await reset();
      const p1 = (await json(await call(admin1, "/admin/club-deletions", { method: "POST", body: { clubId: club.clubId, reason: REASON } }))).data;
      expect((await call(admin2, `/admin/club-deletions/proposals/${p1.id}/reject`, { method: "POST" })).status).toBe(200);
      const p2 = (await json(await call(admin1, "/admin/club-deletions", { method: "POST", body: { clubId: club.clubId, reason: REASON } }))).data;
      await db.update(clubDeletionProposals).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(clubDeletionProposals.id, p2.id));
      const late = await call(admin2, `/admin/club-deletions/proposals/${p2.id}/confirm`, { method: "POST" });
      expect(late.status).toBe(409);
      expect((await json(late)).error.details.code).toBe("proposal_expired");
      await runClubDeletionSweep();
      const [row] = await db.select().from(clubDeletionProposals).where(eq(clubDeletionProposals.id, p2.id));
      expect(row).toMatchObject({ status: "expired", reason: null });
      expect((await db.select().from(clubDeletionProposals).where(eq(clubDeletionProposals.id, p1.id)))[0]).toMatchObject({ status: "rejected", reason: null });
      expect(await open(club.clubId)).toBeUndefined();
      // A club with an open request cannot be proposed again.
      await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: null });
      expect((await json(await call(admin1, "/admin/club-deletions", { method: "POST", body: { clubId: club.clubId, reason: REASON } }))).error.details.code).toBe("deletion_already_requested");
    });
  });

  describe("hold, expedite and the overview", () => {
    let requestId = "";
    beforeAll(async () => {
      await reset();
      requestId = (await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: "interne Notiz des Vorsitzes" })).id;
    });

    it("holds and releases the countdown with a reason; a held request is not due and the date never lies closer than 2 days after the release", async () => {
      const held = await call(admin1, `/admin/club-deletions/${requestId}/hold`, { method: "POST", body: { reason: REASON } });
      expect(held.status).toBe(200);
      expect((await json(held)).data.status).toBe("on_hold");
      expect((await json(await call(admin1, `/admin/club-deletions/${requestId}/hold`, { method: "POST", body: { reason: REASON } }))).error.details.code).toBe("deletion_already_on_hold");
      // The owner sees the hold as the same grace period (state "on_hold", date unchanged); cancelling stays possible.
      expect((await json(await call(club.founder, `/clubs/${club.clubId}/deletion`))).data.status).toBe("on_hold");

      await db.update(clubDeletionRequests).set({ scheduledFor: new Date(Date.now() - 5 * 86_400_000) }).where(eq(clubDeletionRequests.id, requestId));
      const released = await call(admin1, `/admin/club-deletions/${requestId}/unhold`, { method: "POST", body: { reason: "Prüfung abgeschlossen" } });
      expect(released.status).toBe(200);
      const data = (await json(released)).data;
      expect(data.status).toBe("requested");
      const left = new Date(data.scheduledFor).getTime() - Date.now();
      expect(left).toBeGreaterThan(1.9 * 86_400_000);
      expect(left).toBeLessThan(2.1 * 86_400_000);
      expect(data.events.map((e: { action: string }) => e.action)).toEqual(["hold", "unhold"]);
      // The members are told the new date.
      const notices = await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_notify:${requestId}:rescheduled%`));
      expect(notices).toHaveLength(1);
      expect((await json(await call(admin1, `/admin/club-deletions/${requestId}/unhold`, { method: "POST", body: { reason: "Prüfung abgeschlossen" } }))).error.details.code).toBe("deletion_not_on_hold");
    });

    it("lists the open request with step, attempts, last error and stuck; the internal reason of the owner is not shown", async () => {
      await db.update(clubDeletionRequests).set({ status: "deleting", step: "files", attempts: 2, lastError: "step restrict: Error ENOSPC", lockedUntil: new Date(Date.now() + 60_000), snapshot: { clubName: "x", slugHash: "h", memberCount: 4, fileCount: 9, ownerUserIds: [] } }).where(eq(clubDeletionRequests.id, requestId));
      const list = (await json(await call(admin1, "/admin/club-deletions"))).data;
      const item = list.requests.find((r: { id: string }) => r.id === requestId);
      expect(item).toMatchObject({ status: "deleting", step: "files", attempts: 2, lastError: "step restrict: Error ENOSPC", stuck: true, clubName: club ? expect.any(String) : null, hasReason: true, counts: { members: 4, files: 9 }, origin: "owner" });
      expect(JSON.stringify(list)).not.toContain("interne Notiz");
      // A hold of a running deletion is refused.
      expect((await json(await call(admin1, `/admin/club-deletions/${requestId}/hold`, { method: "POST", body: { reason: REASON } }))).error.details.code).toBe("deletion_not_holdable");
      expect((await json(await call(admin1, `/admin/club-deletions/${requestId}/expedite`, { method: "POST", body: { reason: REASON } }))).error.details.code).toBe("deletion_running");
      await db.update(clubDeletionRequests).set({ status: "requested", step: null, attempts: 0, lastError: null, snapshot: null, lockedUntil: null }).where(eq(clubDeletionRequests.id, requestId));
    });

    it("expedites with a reason: at the earliest in 48 hours, the members are told, everything is recorded", async () => {
      // The release above left the date within the minimum notice: there is nothing to speed up.
      expect((await json(await call(admin2, `/admin/club-deletions/${requestId}/expedite`, { method: "POST", body: { reason: REASON } }))).error.details.code).toBe("deletion_already_imminent");
      await db.update(clubDeletionRequests).set({ scheduledFor: new Date(Date.now() + 20 * 86_400_000) }).where(eq(clubDeletionRequests.id, requestId));
      const res = await call(admin2, `/admin/club-deletions/${requestId}/expedite`, { method: "POST", body: { reason: REASON } });
      expect(res.status).toBe(202);
      const data = (await json(res)).data;
      const left = new Date(data.scheduledFor).getTime() - Date.now();
      expect(left).toBeGreaterThan(47.9 * 3_600_000);
      expect(left).toBeLessThanOrEqual(48 * 3_600_000);
      // Nothing runs before the date; the members get the new date through the queue.
      await runClubDeletionSweep();
      expect(await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_execute:${requestId}:%`))).toHaveLength(0);
      await deletionWorker(requestId).drain();
      const told = await db.select().from(messageDeliveries).where(and(eq(messageDeliveries.refId, `${requestId}#${data.scheduledFor}`), eq(messageDeliveries.channel, "email")));
      expect(told.map((d) => d.userId).sort()).toEqual([...club.userIds].sort());
      expect(JSON.stringify(told[0]!.content)).toContain("Der Termin hat sich geändert");
      expect(data.events.at(-1)).toMatchObject({ action: "expedite", reason: REASON, actor: { userId: admin2.userId } });
      // Audit: ids only, no club id, no free text.
      const trail = await db.select().from(auditLog).where(and(eq(auditLog.subjectId, requestId), like(auditLog.eventType, "admin.club_deletion_%")));
      expect(trail.map((t) => t.eventType).sort()).toEqual(["admin.club_deletion_expedite", "admin.club_deletion_hold", "admin.club_deletion_unhold"]);
      for (const t of trail) {
        expect(t.clubId).toBeNull();
        expect(t.actorUserId).not.toBeNull();
        expect(JSON.stringify(t.payload)).not.toContain(REASON);
        expect(JSON.stringify(t.payload)).not.toContain(club.clubId);
      }
      const events = await db.select().from(clubDeletionEvents).where(eq(clubDeletionEvents.requestId, requestId));
      expect(events.map((e) => e.action).sort()).toEqual(["expedite", "hold", "unhold"]);
    });

    it("also lets the platform cancel an owner request in the grace period, and refuses the owner's second cancel", async () => {
      await db.update(clubDeletionRequests).set({ status: "requested", scheduledFor: new Date(Date.now() + 10 * 86_400_000) }).where(eq(clubDeletionRequests.id, requestId));
      expect((await call(admin1, `/admin/club-deletions/${requestId}/cancel`, { method: "POST", body: { reason: "Auf Wunsch des Vereins" } })).status).toBe(200);
      await expect(cancelClubDeletion({ clubId: club.clubId, userId: club.founder.userId })).rejects.toMatchObject({ status: 404 });
      const detail = (await json(await call(admin1, `/admin/club-deletions/${requestId}`))).data;
      // Every earlier free text is forgotten with the cancel, only the reason of the cancel itself stays.
      expect(detail.events.map((e: { action: string; reason: string | null }) => [e.action, e.reason])).toEqual([["hold", null], ["unhold", null], ["expedite", null], ["cancel", "Auf Wunsch des Vereins"]]);
      const [row] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, requestId));
      expect(row).toMatchObject({ status: "cancelled", reason: null, snapshot: null, lockedUntil: null, lockToken: null });
    });

    it("the record of a platform cancel is atomic: when it cannot be written, the deletion is not cancelled either", async () => {
      await reset();
      const req = await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: "bleibt" });
      // The actor does not exist: the foreign key of the event refuses the record.
      await expect(cancelDeletionByPlatform(req.id, "gibt-es-nicht", REASON)).rejects.toThrow();
      expect(await open(club.clubId)).toMatchObject({ id: req.id, status: "requested", reason: "bleibt" });
      expect(await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_notify:${req.id}:cancelled%`))).toHaveLength(0);
      expect(await db.select().from(auditLog).where(and(eq(auditLog.subjectId, req.id), like(auditLog.eventType, "%cancel")))).toHaveLength(0);
    });

    it("the admins who proposed or confirmed a deletion of the platform cannot shorten its notice, a third one can", async () => {
      await reset();
      const proposal = (await json(await call(admin1, "/admin/club-deletions", { method: "POST", body: { clubId: club.clubId, reason: REASON } }))).data;
      const id = (await json(await call(admin2, `/admin/club-deletions/proposals/${proposal.id}/confirm`, { method: "POST" }))).data.request.id as string;
      const expedite = (who: Account) => call(who, `/admin/club-deletions/${id}/expedite`, { method: "POST", body: { reason: REASON } });
      for (const who of [admin1, admin2]) {
        const res = await expedite(who);
        expect(res.status).toBe(403);
        expect((await json(res)).error.details.code).toBe("independent_admin_required");
      }
      // Neither does a detour over hold help.
      expect((await call(admin1, `/admin/club-deletions/${id}/hold`, { method: "POST", body: { reason: REASON } })).status).toBe(200);
      expect((await expedite(admin2)).status).toBe(403);
      expect((await open(club.clubId))!.scheduledFor.getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
      const res = await expedite(admin3);
      expect(res.status).toBe(202);
      expect((await json(res)).data.status).toBe("requested");
      // Once it is due, restarting a run that is stuck shortens nothing: everybody may.
      await db.update(clubDeletionRequests).set({ scheduledFor: new Date(Date.now() - 1000), lastError: "step lock: Error" }).where(eq(clubDeletionRequests.id, id));
      expect((await expedite(admin1)).status).toBe(202);
      expect(await db.select().from(jobs).where(like(jobs.dedupeKey, `club_deletion_execute:${id}:%`))).toHaveLength(1);
      // Done with it: nothing runs in this test.
      await db.delete(jobs).where(like(jobs.dedupeKey, `club_deletion_execute:${id}:%`));
      expect((await call(admin1, `/admin/club-deletions/${id}/cancel`, { method: "POST", body: { reason: REASON } })).status).toBe(200);
      expect((await db.select().from(clubDeletionProposals).where(eq(clubDeletionProposals.id, proposal.id)))[0]!.reason).toBeNull();
    });
  });
});
