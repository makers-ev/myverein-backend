import { randomUUID } from "node:crypto";

import { and, eq, inArray, like, sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { organization, user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { clubDeletionRequests, deletedClubs, slugReservations } from "../db/schema/club-deletion.js";
import { jobs } from "../db/schema/jobs.js";
import { adminClubDeletionRoutes } from "../routes/admin-club-deletions.js";
import { adminJobRoutes } from "../routes/admin-jobs.js";
import { createClub, dropClubs, installErrorHandler, requester, signUpAndVerify, type Account } from "../routes/forms-test-support.js";
import { requestClubDeletion } from "./club-deletion.js";
import { CLUB_DELETION_EXECUTE_JOB_TYPE, ensureDeletionJob, EXECUTE_JOB_MAX_ATTEMPTS, handleClubDeletionExecute, runClubDeletion, type DeletionStep } from "./club-deletion-job.js";
import { runClubDeletionSweep } from "./club-deletion-sweep.js";
import { JobRegistry, type JobHandler } from "./jobs/registry.js";
import { JobWorker } from "./jobs/worker.js";

vi.mock("../lib/email.js", () => ({ sendEmail: async () => undefined }));

/**
 * Wave 18 review B1: the execution through the REAL queue (table `jobs`, `JobWorker`, sweeper, admin routes). A finished or dead job
 * must never keep a deletion from running again, however often it was held, killed or failed.
 */

const suffix = Date.now();
const DAY = 86_400_000;
const REASON = "Rechtliche Anforderung nach Art. 17 DSGVO";
const app = new Hono();
app.route("/admin/club-deletions", adminClubDeletionRoutes);
app.route("/admin/jobs", adminJobRoutes);
installErrorHandler(app);
const call = requester(app);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed response helper
const json = async (res: Response) => (await res.json()) as any;

describe("club deletion through the queue", () => {
  let admin: Account;
  let admin2: Account;
  const clubs: Array<Awaited<ReturnType<typeof createClub>>> = [];
  const requestIds: string[] = [];

  beforeAll(async () => {
    admin = await signUpAndVerify(`delqueue-admin-${suffix}@example.com`, "Admin");
    admin2 = await signUpAndVerify(`delqueue-admin2-${suffix}@example.com`, "Admin Zwei");
    await db.update(user).set({ role: "admin" }).where(inArray(user.id, [admin.userId, admin2.userId]));
  }, 60_000);

  afterAll(async () => {
    for (const id of requestIds) {
      await db.delete(jobs).where(like(jobs.dedupeKey, `%${id}%`));
      const tombs = await db.delete(deletedClubs).where(eq(deletedClubs.requestId, id)).returning({ slugHash: deletedClubs.slugHash });
      for (const t of tombs) await db.delete(slugReservations).where(eq(slugReservations.slugHash, t.slugHash));
      await db.delete(clubDeletionRequests).where(eq(clubDeletionRequests.id, id));
      await db.execute(sql`DELETE FROM audit_log WHERE subject_id = ${id}`);
    }
    await dropClubs(clubs.map((c) => c.clubId), [...clubs.flatMap((c) => c.userIds), admin.userId, admin2.userId]);
    await closeDatabase();
  }, 60_000);

  /** A worker of the real queue that only sees the execution jobs of this request (the test database is shared). */
  const workerFor = (requestId: string, handler: JobHandler = handleClubDeletionExecute) => {
    const registry = new JobRegistry();
    registry.registerJob(CLUB_DELETION_EXECUTE_JOB_TYPE, handler);
    return new JobWorker({ registry, backoffBaseMs: 0, only: sql`${jobs.payload}->>'requestId' = ${requestId}` });
  };
  const dueClub = async (label: string) => {
    const club = await createClub(`dq${label}`, suffix);
    clubs.push(club);
    const request = await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: null });
    requestIds.push(request.id);
    await setDue(request.id);
    return { ...club, requestId: request.id };
  };
  const patch = (id: string, set: Partial<typeof clubDeletionRequests.$inferInsert>) => db.update(clubDeletionRequests).set(set).where(eq(clubDeletionRequests.id, id));
  const setDue = (id: string) => patch(id, { scheduledFor: new Date(Date.now() - 1000) });
  const load = async (id: string) => (await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, id)))[0]!;
  const executeJobs = (id: string) => db.select().from(jobs).where(and(eq(jobs.type, CLUB_DELETION_EXECUTE_JOB_TYPE), sql`${jobs.payload}->>'requestId' = ${id}`)).orderBy(jobs.createdAt);
  const clubExists = async (clubId: string) => (await db.select({ id: organization.id }).from(organization).where(eq(organization.id, clubId))).length > 0;
  const post = (who: Account, path: string) => call(who, path, { method: "POST", body: { reason: REASON } });

  it("(a) a job that ran while the request was on hold does not block the run after the release", async () => {
    const c = await dueClub("hold");
    await runClubDeletionSweep();
    expect(await executeJobs(c.requestId)).toHaveLength(1);
    // The admin holds before the worker gets to it: the job finds nothing to do and is done.
    expect((await post(admin, `/admin/club-deletions/${c.requestId}/hold`)).status).toBe(200);
    await workerFor(c.requestId).drain();
    expect((await executeJobs(c.requestId)).map((j) => j.status)).toEqual(["done"]);
    expect(await clubExists(c.clubId)).toBe(true);
    expect(await load(c.requestId)).toMatchObject({ status: "on_hold", attempts: 0 });

    expect((await post(admin, `/admin/club-deletions/${c.requestId}/unhold`)).status).toBe(200);
    await setDue(c.requestId); // two days later
    await runClubDeletionSweep();
    await runClubDeletionSweep(); // a second instance adds nothing
    expect((await executeJobs(c.requestId)).map((j) => j.status)).toEqual(["done", "queued"]);
    await workerFor(c.requestId).drain();
    expect(await load(c.requestId)).toMatchObject({ status: "deleted", attempts: 1 });
    expect(await clubExists(c.clubId)).toBe(false);
  }, 60_000);

  it("(b) two kills in the middle of the run: the queue takes it up again each time and finishes", async () => {
    const c = await dueClub("kill");
    // A killed process: the handler stops for good after `step`, neither the job nor the request is ever released.
    const killedAfter = (step: DeletionStep): Promise<void> =>
      new Promise((resolve) => {
        const worker = workerFor(c.requestId, async (job) => {
          await runClubDeletion(job.payload.requestId as string, {
            afterStep: (done) => {
              if (done !== step) return;
              resolve();
              return new Promise<void>(() => undefined);
            },
          });
        });
        void worker.pollOnce();
      });
    /** Five minutes pass: the lease of the JOB is over, the lease of the REQUEST (10 minutes) is not. */
    const jobLeaseOver = () => db.update(jobs).set({ lockedUntil: new Date(Date.now() - 1000) }).where(and(eq(jobs.status, "running"), sql`${jobs.payload}->>'requestId' = ${c.requestId}`));
    /** The lease of the request ends too; the follow-up job is due. */
    const requestLeaseOver = async () => {
      await patch(c.requestId, { lockedUntil: new Date(Date.now() - 1000) });
      await db.update(jobs).set({ runAt: new Date(Date.now() - 1000) }).where(and(eq(jobs.status, "queued"), sql`${jobs.payload}->>'requestId' = ${c.requestId}`));
    };

    await runClubDeletionSweep();
    await killedAfter("lock");
    expect(await load(c.requestId)).toMatchObject({ status: "deleting", step: "lock", attempts: 1 }); // a kill counts as an attempt
    await jobLeaseOver();
    await workerFor(c.requestId).pollOnce();
    await vi.waitFor(async () => expect((await executeJobs(c.requestId)).map((j) => j.status)).toEqual(["done", "queued"])); // re-scheduled for the end of the lease
    const followUp = (await executeJobs(c.requestId))[1]!;
    expect(followUp.runAt.getTime()).toBeGreaterThan(Date.now() + 5 * 60_000);
    expect(followUp.runAt.getTime()).toBeGreaterThan((await load(c.requestId)).lockedUntil!.getTime());
    expect((await load(c.requestId)).attempts).toBe(1);

    await requestLeaseOver();
    await killedAfter("restrict");
    expect(await load(c.requestId)).toMatchObject({ status: "deleting", step: "restrict", attempts: 2 });
    await jobLeaseOver();
    await workerFor(c.requestId).pollOnce();
    await vi.waitFor(async () => expect((await executeJobs(c.requestId)).map((j) => j.status)).toEqual(["done", "done", "queued"]));

    await requestLeaseOver();
    await workerFor(c.requestId).drain();
    expect(await load(c.requestId)).toMatchObject({ status: "deleted", attempts: 3, lockedUntil: null, lockToken: null });
    expect(await clubExists(c.clubId)).toBe(false);
  }, 60_000);

  it("(b) without any job left, the sweeper and the admin can restart a stuck deletion; a live runner is refused", async () => {
    const c = await dueClub("stuck");
    await patch(c.requestId, { status: "deleting", step: "lock", attempts: 2, snapshot: { clubName: "Stuck", slugHash: "h", memberCount: 1, fileCount: 0, ownerUserIds: [] }, lockedUntil: new Date(Date.now() + 60_000), lockToken: "live" });
    const refused = await post(admin, `/admin/club-deletions/${c.requestId}/expedite`);
    expect(refused.status).toBe(409);
    expect((await json(refused)).error.details.code).toBe("deletion_running");
    expect(await executeJobs(c.requestId)).toHaveLength(0);

    // The runner is gone, but the backoff of a failure still runs: the sweeper waits, the admin does not have to.
    await patch(c.requestId, { lockedUntil: null, lockToken: null, lastError: "step jobs: Error", nextAttemptAt: new Date(Date.now() + 30 * 60_000) });
    await runClubDeletionSweep();
    expect(await executeJobs(c.requestId)).toHaveLength(0);
    expect((await json(await call(admin, `/admin/club-deletions/${c.requestId}`))).data.stuck).toBe(true);
    const restarted = await post(admin, `/admin/club-deletions/${c.requestId}/expedite`);
    expect(restarted.status).toBe(202);
    expect((await json(restarted)).data).toMatchObject({ status: "deleting" });
    expect((await executeJobs(c.requestId)).map((j) => j.status)).toEqual(["queued"]);
    await workerFor(c.requestId).drain();
    expect(await load(c.requestId)).toMatchObject({ status: "deleted", attempts: 3 });
  }, 60_000);

  it("(c) a first step that fails until the job is dead blocks nothing: the sweeper starts a new job, and an admin can retry the dead one", async () => {
    const c = await dueClub("lock");
    // The lock step cannot find its club (stands for any failure before the state change).
    await patch(c.requestId, { clubId: `missing-${c.clubId}` });
    expect(await ensureDeletionJob(c.requestId)).toBe(true);
    expect(await ensureDeletionJob(c.requestId)).toBe(false); // counted only when a job was really created
    for (let i = 0; i < EXECUTE_JOB_MAX_ATTEMPTS + 2; i += 1) await workerFor(c.requestId).drain();
    const [dead] = await executeJobs(c.requestId);
    expect(dead).toMatchObject({ status: "dead", attempts: EXECUTE_JOB_MAX_ATTEMPTS, lastError: "ClubDeletionStepError: step lock: CodedError club_not_found" });
    expect(await load(c.requestId)).toMatchObject({ status: "requested", attempts: EXECUTE_JOB_MAX_ATTEMPTS, lastError: "step lock: CodedError club_not_found", snapshot: null, lockedUntil: null });

    // The admin retries the dead job in the queue view; it fails once more and goes back to waiting.
    const retry = await app.request(`/admin/jobs/${dead!.id}/retry`, { method: "POST", headers: { cookie: admin.cookie, "x-forwarded-for": randomUUID() } });
    expect(retry.status).toBe(200);
    expect((await executeJobs(c.requestId))[0]!.status).toBe("queued");
    for (let i = 0; i < EXECUTE_JOB_MAX_ATTEMPTS + 2; i += 1) await workerFor(c.requestId).drain();
    expect((await executeJobs(c.requestId)).map((j) => j.status)).toEqual(["dead"]);

    // The cause is fixed and the backoff over: the next sweep creates a fresh job although a dead one exists.
    await patch(c.requestId, { clubId: c.clubId, nextAttemptAt: new Date(Date.now() - 1000) });
    await runClubDeletionSweep();
    expect((await executeJobs(c.requestId)).map((j) => j.status)).toEqual(["dead", "queued"]);
    await workerFor(c.requestId).drain();
    expect(await load(c.requestId)).toMatchObject({ status: "deleted" });
    expect(await clubExists(c.clubId)).toBe(false);
  }, 60_000);

  it("a runner that lost its lease stops without touching the state of the new owner (token check)", async () => {
    const c = await dueClub("token");
    const outcome = await runClubDeletion(c.requestId, {
      afterStep: async (step) => {
        if (step === "jobs") await patch(c.requestId, { lockToken: "other-runner", lockedUntil: new Date(Date.now() + 5 * DAY) });
      },
    });
    expect(outcome).toBe("busy");
    expect(await load(c.requestId)).toMatchObject({ status: "deleting", step: "jobs", lockToken: "other-runner", lastError: null });
    expect((await load(c.requestId)).lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 4 * DAY);
    expect(await clubExists(c.clubId)).toBe(true);
    await patch(c.requestId, { lockedUntil: null, lockToken: null });
    expect(await runClubDeletion(c.requestId)).toBe("done");
  }, 60_000);

  it("a hold that arrives while the first step prepares wins: nothing is deleted and no snapshot stays behind", async () => {
    const c = await dueClub("race");
    const run = runClubDeletion(c.requestId, { now: new Date() });
    // Whoever is first, the state stays consistent: either held without a snapshot, or running to the end.
    const held = await post(admin, `/admin/club-deletions/${c.requestId}/hold`);
    const outcome = await run;
    const row = await load(c.requestId);
    if (held.status === 200) {
      expect(["cancelled", "skipped"]).toContain(outcome);
      expect(row).toMatchObject({ status: "on_hold", snapshot: null, lockedUntil: null, lockToken: null });
      expect(await clubExists(c.clubId)).toBe(true);
    } else {
      expect(outcome).toBe("done");
      expect(row.status).toBe("deleted");
    }
  }, 60_000);

  it("stores and logs only step, class and code of an error, never its message (W7)", async () => {
    const c = await dueClub("err");
    const secret = `Erika Musterfrau ${suffix}`;
    // A real database error whose message contains the parameters of the statement.
    const real = await db.execute(sql`SELECT ${secret}::uuid`).then(() => null, (e: unknown) => e as Error);
    expect(`${real!.message} ${String(real!.cause)}`).toContain(secret);
    const worker = workerFor(c.requestId, async (job) => {
      await runClubDeletion(job.payload.requestId as string, {
        afterStep: (step) => {
          if (step === "jobs") throw real;
        },
      });
    });
    await runClubDeletionSweep();
    await worker.pollOnce();
    await vi.waitFor(async () => expect((await load(c.requestId)).lastError).toBe("step jobs: DrizzleQueryError 22P02"));
    await vi.waitFor(async () => expect((await executeJobs(c.requestId))[0]!.lastError).toBe("ClubDeletionStepError: step jobs: DrizzleQueryError 22P02"));
    const [row] = (await db.execute(sql`SELECT count(*)::int AS n FROM jobs WHERE jobs::text LIKE ${`%${secret}%`}`)).rows as Array<{ n: number }>;
    expect(row!.n).toBe(0);
  }, 60_000);
});
