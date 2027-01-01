import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { and, eq, inArray, like, sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closeDatabase, db } from "../db/client.js";
import { ballots } from "../db/schema/assembly.js";
import { auditLog } from "../db/schema/audit-log.js";
import { clubArchiveExports } from "../db/schema/club-archive.js";
import { messageDeliveries } from "../db/schema/communication.js";
import { formSubmissionFiles, formSubmissions } from "../db/schema/forms.js";
import { jobs } from "../db/schema/jobs.js";
import { mediaFiles } from "../db/schema/media-files.js";
import { formRoutes } from "../routes/forms.js";
import { createClub, dropClubs, installErrorHandler, requester, signUpAndVerify, type Account } from "../routes/forms-test-support.js";
import { formSubmissionRoutes } from "../routes/form-submissions.js";
import { ARCHIVE_EXPORT_JOB_TYPE, handleArchiveExport, requestArchiveExport } from "./club-archive.js";
import { requestClubDeletion } from "./club-deletion.js";
import { clubJobs, JOB_CLUB_SCOPE } from "./club-deletion-club-jobs.js";
import { runClubDeletion } from "./club-deletion-job.js";
import { deletionWorker, dropDeletion, loadRequest, patchRequest, runDueDeletion } from "./club-deletion-test-support.js";
import { deletionLeftovers } from "./club-deletion-verify.js";
import * as eventNotify from "./event-notify.js";
import { registerAllJobs } from "./jobs/handlers.js";
import { defaultRegistry, JobRegistry } from "./jobs/registry.js";
import { JobWorker } from "./jobs/worker.js";
import { handleMediaOrphanSweep } from "./media-jobs.js";
import { UPLOADS_DIR } from "./storage.js";

vi.mock("../lib/email.js", () => ({ sendEmail: async () => undefined }));
// Pass-through spy: lets a test hold the archive build in the middle.
vi.mock("./event-notify.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./event-notify.js")>();
  return { ...original, clubTimezone: vi.fn(original.clubTimezone) };
});

/**
 * Wave 18 review B3: files and jobs that appear while a deletion is on its way (running archive build, uploads into the forms of the
 * club, I/O errors), and the completion check of the last step. Real queue, real routes, real files.
 */

const suffix = Date.now();
const app = new Hono();
app.route("/forms", formRoutes);
app.route("/form-submissions", formSubmissionRoutes);
installErrorHandler(app);
const call = requester(app);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed response helper
const json = async (res: Response) => (await res.json()) as any;
const PDF = Buffer.from("%PDF-1.4\n%personalausweis\n");
const onDisk = (key: string) => existsSync(path.join(UPLOADS_DIR, key));
const write = async (key: string) => {
  await mkdir(path.dirname(path.join(UPLOADS_DIR, key)), { recursive: true });
  await writeFile(path.join(UPLOADS_DIR, key), "late");
};

describe("files and jobs around a running deletion", () => {
  const clubs: Array<Awaited<ReturnType<typeof createClub>>> = [];
  const requestIds: string[] = [];
  const others: Account[] = [];

  afterAll(async () => {
    vi.restoreAllMocks();
    for (const id of requestIds) await dropDeletion(id);
    for (const c of clubs) await rm(path.join(UPLOADS_DIR, "forms", c.clubId), { recursive: true, force: true });
    await dropClubs(clubs.map((c) => c.clubId), [...clubs.flatMap((c) => c.userIds), ...others.map((o) => o.userId)]);
    await closeDatabase();
  }, 60_000);

  const newClub = async (label: string) => {
    const club = await createClub(`df${label}`, suffix);
    clubs.push(club);
    return club;
  };
  const requestFor = async (club: { clubId: string; founder: Account }) => {
    const request = await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: null });
    requestIds.push(request.id);
    return request.id;
  };
  const makeDue = (id: string) => patchRequest(id, { scheduledFor: new Date(Date.now() - 1000) });

  it("waits for an archive build that is running and lets it store nothing", async () => {
    const club = await newClub("arch");
    const archive = await requestArchiveExport({ clubId: club.clubId, userId: club.founder.userId });
    // The build stops in the middle until the test lets it go on.
    let go: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (go = resolve));
    const started = new Promise<void>((resolve) => {
      vi.mocked(eventNotify.clubTimezone).mockImplementationOnce(async () => {
        resolve();
        await gate;
        return "Europe/Berlin";
      });
    });
    const registry = new JobRegistry();
    registry.registerJob(ARCHIVE_EXPORT_JOB_TYPE, handleArchiveExport);
    const archiveWorker = new JobWorker({ registry, only: sql`${jobs.payload}->>'exportId' = ${archive.id}` });
    const building = archiveWorker.drain();
    await started;

    const id = await requestFor(club);
    await makeDue(id);
    // Still building: the step gives up after its waiting time and is retried, nothing was deleted yet.
    await expect(runClubDeletion(id, { jobWaitMs: 100 })).rejects.toThrow("step jobs: CodedError club_jobs_running");
    expect(await loadRequest(id)).toMatchObject({ status: "deleting", step: "lock", lastError: "step jobs: CodedError club_jobs_running" });
    // The next run waits long enough; the build finishes meanwhile, notices the deletion and stores nothing.
    const running = runDueDeletion(id);
    setTimeout(go, 700);
    expect(await running).toMatchObject({ status: "deleted", lastError: null });
    await building;
    expect(onDisk(club.clubId)).toBe(false);
    expect(await db.select().from(mediaFiles).where(eq(mediaFiles.ownerId, archive.id))).toHaveLength(0);
    expect(await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, archive.id))).toHaveLength(0);
    expect(await db.select().from(jobs).where(sql`${jobs.payload}->>'exportId' = ${archive.id}`)).toHaveLength(0);
  }, 60_000);

  it("finds the jobs of a club in every payload shape and leaves those of other clubs alone", async () => {
    // Every registered job type is either a recurring sweep (no payload) or listed with the way it refers to a club.
    registerAllJobs();
    const recurring = new Set(defaultRegistry.recurringSpecs().map((s) => s.type));
    expect(defaultRegistry.types().filter((t) => !recurring.has(t)).sort()).toEqual(Object.keys(JOB_CLUB_SCOPE).sort());

    const [mine, foreign] = [await newClub("jobsa"), await newClub("jobsb")];
    const seed = async (club: typeof mine) => {
      const delivery = async (n: number) =>
        (await db.insert(messageDeliveries).values({ clubId: club.clubId, eventKey: "test.jobs", refId: `${club.clubId}-${n}`, channel: "email", address: `jobs-${n}-${club.clubId}@example.com`, status: "queued", content: { title: "t", body: "b", template: "notice", category: "decisions", class: "mandatory", urgent: false, recipientName: null, ctaLabel: null, ctaUrl: null } }).returning())[0]!.id;
      const [d1, d2] = [await delivery(1), await delivery(2)];
      const [ballot] = await db.insert(ballots).values({ clubId: club.clubId, title: "Wahl", kind: "resolution", mode: "digital_member" } as typeof ballots.$inferInsert).returning();
      const [archive] = await db.insert(clubArchiveExports).values({ clubId: club.clubId }).returning();
      const { rows: roles } = await db.execute<{ id: string }>(sql`SELECT r.id FROM club_roles r JOIN member m ON m.id = r.member_id WHERE m.organization_id = ${club.clubId}`);
      const { rows: render } = await db.execute<{ id: string }>(sql`INSERT INTO render_jobs (club_id, template_id, template_version) VALUES (${club.clubId}, 'x', 1) RETURNING id`);
      const { rows: people } = await db.execute<{ id: string }>(sql`SELECT id FROM club_members WHERE club_id = ${club.clubId} LIMIT 1`);
      const payloads: Record<string, unknown>[] = [{ clubId: club.clubId }, { deliveryId: d1 }, { deliveryIds: [d2] }, { ballotId: ballot!.id }, { exportId: archive!.id }, { roleId: roles[0]!.id }, { jobId: render[0]!.id }, { clubMemberId: people[0]!.id }, { memberId: people[0]!.id }];
      return (await db.insert(jobs).values(payloads.map((payload, i) => ({ type: "test_shape", payload, runAt: new Date(Date.now() + 86_400_000), status: i % 2 ? "dead" : "queued", dedupeKey: `shape:${club.clubId}:${i}` }))).returning()).map((j) => j.id).sort();
    };
    const [mineIds, foreignIds] = [await seed(mine), await seed(foreign)];
    const found = (await db.select({ id: jobs.id }).from(jobs).where(clubJobs(mine.clubId))).map((j) => j.id);
    expect(found).toEqual(expect.arrayContaining(mineIds));
    expect(found.some((id) => foreignIds.includes(id))).toBe(false);

    const id = await requestFor(mine);
    expect(await runDueDeletion(id)).toMatchObject({ status: "deleted" });
    expect(await db.select().from(jobs).where(inArray(jobs.id, mineIds))).toHaveLength(0);
    expect(await db.select().from(jobs).where(inArray(jobs.id, foreignIds))).toHaveLength(foreignIds.length);
    await db.delete(jobs).where(inArray(jobs.id, foreignIds));
  }, 60_000);

  describe("uploads into the forms of the club", () => {
    let club: Awaited<ReturnType<typeof createClub>>;
    let who: Account;
    let draft = "";
    let file = "";
    let requestId = "";
    const upload = () => {
      const form = new FormData();
      form.set("file", new File([PDF], "personalausweis.pdf", { type: "application/pdf" }));
      form.set("fieldKey", "scan");
      return call(who, `/form-submissions/${draft}/files`, { method: "POST", form });
    };
    const code = async (res: Response) => [res.status, (await json(res)).error?.code];

    beforeAll(async () => {
      club = await newClub("form");
      who = await signUpAndVerify(`df-applicant-${suffix}@example.com`, "Bewerberin");
      others.push(who);
      const aufnahme = ((await json(await call(club.founder, "/forms", { clubId: club.clubId }))).data as Array<{ id: string; purpose: string }>).find((f) => f.purpose === "aufnahme")!.id;
      const fields = [
        { key: "category", type: "select", label: "Mitgliedschaft", required: true, optionsSource: "member_categories", mapsTo: "category" },
        { key: "scan", type: "file", label: "Ausweis" },
        { key: "privacy_notice", type: "info", infoKind: "privacy_notice", label: "Datenschutz" },
      ];
      expect((await call(club.founder, `/forms/${aufnahme}/draft`, { method: "PUT", clubId: club.clubId, body: { fields } })).status).toBe(200);
      expect((await call(club.founder, `/forms/${aufnahme}/publish`, { method: "POST", clubId: club.clubId })).status).toBe(200);
      const created = await call(who, "/form-submissions", { method: "POST", body: { clubId: club.clubId } });
      expect(created.status).toBe(201);
      draft = (await json(created)).data.submission.id;
      const res = await upload();
      expect(res.status).toBe(201);
      file = (await json(res)).data.file.id;
    }, 60_000);

    it("refuses new files and answers in the grace period; reading and removing the own data stay possible", async () => {
      const [stored] = await db.select().from(formSubmissionFiles).where(eq(formSubmissionFiles.submissionId, draft));
      expect(stored!.storageKey.startsWith(`forms/${club.clubId}/`)).toBe(true);
      requestId = await requestFor(club);
      expect(await code(await upload())).toEqual([403, "CLUB_DELETION_PENDING"]);
      expect(await code(await call(who, `/form-submissions/${draft}`, { method: "PATCH", body: { answers: { category: "aktiv" } } }))).toEqual([403, "CLUB_DELETION_PENDING"]);
      expect(await code(await call(who, `/form-submissions/${draft}/submit`, { method: "POST", body: {} }))).toEqual([403, "CLUB_DELETION_PENDING"]);
      expect(await db.select().from(formSubmissionFiles).where(eq(formSubmissionFiles.submissionId, draft))).toHaveLength(1);
      expect((await call(who, `/form-submissions/${draft}`)).status).toBe(200);
      expect((await call(who, `/form-submissions/${draft}/files/${file}`)).status).toBe(200);
      expect((await call(who, `/form-submissions/${draft}/files/${file}`, { method: "DELETE" })).status).toBe(204);

      // An upload that was already being processed when the deletion was requested: refused under the lock, nothing stays on the disk.
      await patchRequest(requestId, { status: "cancelled" });
      const original = db.transaction.bind(db);
      const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async (...args: Parameters<typeof db.transaction>) => {
        const row = await original(...args); // the registry row of the stored file
        await patchRequest(requestId, { status: "requested" });
        return row;
      });
      expect(await code(await upload())).toEqual([403, "CLUB_DELETION_PENDING"]);
      spy.mockRestore();
      expect(await db.select().from(formSubmissionFiles).where(eq(formSubmissionFiles.submissionId, draft))).toHaveLength(0);
      const live = await db.select().from(mediaFiles).where(and(eq(mediaFiles.clubId, club.clubId), sql`${mediaFiles.deletedAt} IS NULL`));
      expect(live).toEqual([]);
    });

    it("closes everything while the deletion runs", async () => {
      await patchRequest(requestId, { status: "deleting" });
      for (const [method, sub] of [["GET", ""], ["PATCH", ""], ["DELETE", ""], ["POST", "/submit"], ["POST", "/withdraw"], ["GET", `/files/${file}`]] as const) {
        const res = await call(who, `/form-submissions/${draft}${sub}`, { method, body: method === "GET" || method === "DELETE" ? undefined : {} });
        expect(await code(res), `${method} ${sub}`).toEqual([403, "CLUB_DELETION_PENDING"]);
      }
      expect(await code(await upload())).toEqual([403, "CLUB_DELETION_PENDING"]);
      expect((await json(await call(who, "/form-submissions/mine"))).data).toEqual([]);
      await patchRequest(requestId, { status: "requested" });
    });

    it("deletes forms/<club> with the uploads, the audit entries about them, and what a late upload leaves behind", async () => {
      await patchRequest(requestId, { status: "cancelled" });
      const res = await upload();
      expect(res.status).toBe(201);
      const second = (await json(res)).data.file.id as string;
      expect((await call(who, `/form-submissions/${draft}/files/${second}`)).status).toBe(200); // audited download
      await patchRequest(requestId, { status: "requested" });
      const [stored] = await db.select().from(formSubmissionFiles).where(eq(formSubmissionFiles.submissionId, draft));
      expect(onDisk(stored!.storageKey)).toBe(true);
      expect((await db.select().from(auditLog).where(and(eq(auditLog.subjectId, draft), like(auditLog.eventType, "form_submission.file%"))))[0]!.clubId).toBe(club.clubId);

      await makeDue(requestId);
      const outcome = await runClubDeletion(requestId, {
        // Uploads that were still running write their file after the files step, even after the organization is gone.
        afterStep: async (step) => {
          if (step === "files") await write(`forms/${club.clubId}/${draft}/late-1.pdf`);
          if (step === "organization") {
            await write(`forms/${club.clubId}/${draft}/late-2.pdf`);
            await write(`${club.clubId}/documents/late-3.pdf`);
          }
        },
      });
      expect(outcome).toBe("done");
      expect(onDisk(stored!.storageKey)).toBe(false);
      expect(onDisk(`forms/${club.clubId}`)).toBe(false);
      expect(onDisk(club.clubId)).toBe(false);
      expect(await db.select().from(formSubmissions).where(eq(formSubmissions.id, draft))).toHaveLength(0);
      expect(await db.select().from(auditLog).where(eq(auditLog.subjectId, draft))).toHaveLength(0);
      expect(await deletionLeftovers({ clubId: club.clubId, snapshot: null })).toEqual([]);

      // Even later (a hanging write after the check): the daily sweep knows the ids of deleted clubs.
      await write(`forms/${club.clubId}/${draft}/late-4.pdf`);
      expect(await deletionLeftovers({ clubId: club.clubId, snapshot: null })).toEqual(["files"]);
      await handleMediaOrphanSweep();
      expect(onDisk(`forms/${club.clubId}`)).toBe(false);
    }, 60_000);
  });

  it("an I/O error fails the step and keeps the registry row, so the next run deletes the file", async () => {
    const club = await newClub("ioerr");
    const key = `${club.clubId}/documents/blocked.pdf`;
    await write(`${key}/not-a-file.txt`); // a directory where the file should be: removing it as a file fails
    await db.insert(mediaFiles).values({ clubId: club.clubId, storageKey: key, ownerType: "document", kind: "document", mimeType: "application/pdf", sizeBytes: 4, sha256: "x", originalFilename: "blocked.pdf", visibility: "private" } as typeof mediaFiles.$inferInsert);
    const id = await requestFor(club);
    await makeDue(id);
    await expect(runClubDeletion(id)).rejects.toThrow(/^step files: \w+ E\w+$/);
    expect(await db.select().from(mediaFiles).where(eq(mediaFiles.storageKey, key))).toHaveLength(1);
    expect(await loadRequest(id)).toMatchObject({ status: "deleting", step: "jobs" });
    await rm(path.join(UPLOADS_DIR, key), { recursive: true });
    await write(key);
    expect(await runDueDeletion(id)).toMatchObject({ status: "deleted" });
    expect(onDisk(club.clubId)).toBe(false);
  }, 60_000);

  it("never reports a deletion as done while something is left", async () => {
    const club = await newClub("left");
    const id = await requestFor(club);
    await makeDue(id);
    // A row the purges do not know (jobs of the deletion itself are never purged), with the club id in it.
    const [stray] = await db.insert(jobs).values({ type: "club_deletion_unknown", payload: { note: club.clubId }, dedupeKey: `stray:${club.clubId}` }).returning();
    await expect(runClubDeletion(id)).rejects.toThrow("step finalize: CodedError leftovers: jobs");
    expect(await loadRequest(id)).toMatchObject({ status: "deleting", step: "organization", executedAt: null });
    await db.delete(jobs).where(eq(jobs.id, stray!.id));
    await patchRequest(id, { nextAttemptAt: null });
    await deletionWorker(id).drain();
    expect(await runDueDeletion(id)).toMatchObject({ status: "deleted", lastError: null });
  }, 60_000);
});
