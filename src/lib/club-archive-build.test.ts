import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { unzipSync } from "fflate";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { closeDatabase, db } from "../db/client.js";
import { clubArchiveExports } from "../db/schema/club-archive.js";
import { jobs } from "../db/schema/jobs.js";
import { mediaFiles } from "../db/schema/media-files.js";
import { clubDeletionRoutes } from "../routes/club-deletion.js";
import { createClub, dropClubs, installErrorHandler, requester } from "../routes/forms-test-support.js";
import { ARCHIVE_EXPORT_JOB_TYPE, handleArchiveExport, handleArchiveSweep } from "./club-archive.js";
import * as eventNotify from "./event-notify.js";
import { JobRegistry, type JobHandler } from "./jobs/registry.js";
import { JobWorker } from "./jobs/worker.js";
import { logger } from "./logger.js";
import { maxArchiveBytes } from "./media.js";
import { UPLOADS_DIR } from "./storage.js";

vi.mock("../lib/email.js", () => ({ sendEmail: async () => undefined }));
// Pass-through spy: lets a test hold or break the archive build in the middle.
vi.mock("./event-notify.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./event-notify.js")>();
  return { ...original, clubTimezone: vi.fn(original.clubTimezone) };
});

/** Wave 18 review W4, W5, W7: builds that crashed, one build at a time, ZIP written piece by piece, errors without data. Real queue, real routes. */

const suffix = Date.now();
const app = new Hono();
app.route("/clubs", clubDeletionRoutes);
installErrorHandler(app);
const call = requester(app);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed response helper
const json = async (res: Response) => (await res.json()) as any;

describe("building the club archive", () => {
  const clubs: Array<Awaited<ReturnType<typeof createClub>>> = [];

  beforeAll(async () => {
    for (const label of ["a", "b", "c", "d"]) clubs.push(await createClub(`arcb${label}`, suffix));
  }, 60_000);
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await db.delete(jobs).where(sql`${jobs.type} = ${ARCHIVE_EXPORT_JOB_TYPE} AND ${jobs.payload}->>'exportId' IN (SELECT id::text FROM club_archive_exports WHERE club_id IN ${clubs.map((c) => c.clubId)})`);
    await dropClubs(clubs.map((c) => c.clubId), clubs.flatMap((c) => c.userIds));
    await closeDatabase();
  }, 60_000);

  const worker = (exportId: string, handler: JobHandler = handleArchiveExport, backoffBaseMs = 0) => {
    const registry = new JobRegistry();
    registry.registerJob(ARCHIVE_EXPORT_JOB_TYPE, handler);
    return new JobWorker({ registry, backoffBaseMs, only: sql`${jobs.payload}->>'exportId' = ${exportId}` });
  };
  const request = async (i: number) => call(clubs[i]!.founder, `/clubs/${clubs[i]!.clubId}/archive-export`, { method: "POST" });
  const exportRow = async (id: string) => (await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, id)))[0]!;
  const jobsOf = (id: string) => db.select().from(jobs).where(sql`${jobs.payload}->>'exportId' = ${id}`).orderBy(jobs.createdAt);
  const zipFiles = (clubId: string): string[] => {
    const dir = path.join(UPLOADS_DIR, clubId, "archive");
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  /** The process dies in the middle of the build and again on the last attempt: the worker declares the job dead. */
  const crashForGood = async (exportId: string) => {
    await new Promise<void>((resolve) => {
      vi.mocked(eventNotify.clubTimezone).mockImplementationOnce(() => {
        resolve();
        return new Promise(() => undefined);
      });
      void worker(exportId).pollOnce();
    });
    expect((await exportRow(exportId)).status).toBe("running");
    await db.update(jobs).set({ attempts: sql`${jobs.maxAttempts}`, lockedUntil: new Date(Date.now() - 1000) }).where(sql`${jobs.payload}->>'exportId' = ${exportId}`);
    await worker(exportId).pollOnce();
    expect((await jobsOf(exportId))[0]!.status).toBe("dead");
    expect((await exportRow(exportId)).status).toBe("running"); // nobody told the export
  };

  it("a build whose process died for good does not block the next request", async () => {
    const id = (await json(await request(0))).data.id as string;
    expect((await json(await request(0))).error.details.code).toBe("archive_in_progress"); // a waiting one does
    await crashForGood(id);
    const next = await request(0);
    expect(next.status).toBe(202);
    expect(await exportRow(id)).toMatchObject({ status: "failed", errorCode: "archive_failed" });
    const nextId = (await json(next)).data.id as string;
    await worker(nextId).drain();
    expect(await exportRow(nextId)).toMatchObject({ status: "ready" });
  }, 60_000);

  it("the hourly sweep fails such a build too, with whatever it had stored, and leaves living ones alone", async () => {
    const dead = (await json(await request(1))).data.id as string;
    const waiting = (await json(await request(2))).data.id as string;
    await crashForGood(dead);
    // It had even registered its file before it died.
    await db.insert(mediaFiles).values({ clubId: clubs[1]!.clubId, storageKey: `${clubs[1]!.clubId}/archive/half.zip`, ownerType: "club_archive", ownerId: dead, kind: "document", mimeType: "application/zip", sizeBytes: 4, sha256: "x", originalFilename: "a.zip", sensitive: true, visibility: "private" } as typeof mediaFiles.$inferInsert);
    await handleArchiveSweep();
    expect(await exportRow(dead)).toMatchObject({ status: "failed", errorCode: "archive_failed" });
    expect((await db.select().from(mediaFiles).where(eq(mediaFiles.ownerId, dead)))[0]!.deletedAt).toBeInstanceOf(Date);
    expect(await exportRow(waiting)).toMatchObject({ status: "queued" });
  }, 60_000);

  it("builds one archive at a time: the second waits in the queue and is built afterwards", async () => {
    const [latest] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.clubId, clubs[2]!.clubId));
    const first = latest!.id;
    const second = (await json(await request(3))).data.id as string;
    let go: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (go = resolve));
    const started = new Promise<void>((resolve) => {
      vi.mocked(eventNotify.clubTimezone).mockImplementationOnce(async () => {
        resolve();
        await gate;
        return "Europe/Berlin";
      });
    });
    const building = worker(first).drain();
    await started;
    expect(zipFiles(clubs[2]!.clubId)).toHaveLength(1); // written while it is built, not at the end

    await worker(second).drain();
    expect(await exportRow(second)).toMatchObject({ status: "queued" });
    const [done, waiting] = await jobsOf(second);
    expect(done!.status).toBe("done");
    expect(waiting!.status).toBe("queued");
    expect(waiting!.runAt.getTime()).toBeGreaterThan(Date.now() + 10_000);
    // Waiting for its turn is not "abandoned".
    await handleArchiveSweep();
    expect(await exportRow(second)).toMatchObject({ status: "queued" });

    go();
    await building;
    expect(await exportRow(first)).toMatchObject({ status: "ready" });
    vi.stubEnv("ARCHIVE_EXPORT_TTL_DAYS", "3");
    await vi.waitFor(
      async () => {
        // Another test file may be building an archive at this very moment: then it waits once more.
        await db.update(jobs).set({ runAt: new Date() }).where(sql`${jobs.payload}->>'exportId' = ${second} AND ${jobs.status} = 'queued'`);
        await worker(second).drain();
        expect((await exportRow(second)).status).toBe("ready");
      },
      { timeout: 20_000, interval: 200 },
    );
    const row = await exportRow(second);
    const res = await call(clubs[3]!.founder, `/clubs/${clubs[3]!.clubId}/archive-export/${second}/download`);
    const zip = new Uint8Array(await res.arrayBuffer());
    expect(zip.length).toBe(row.sizeBytes);
    const [media] = await db.select().from(mediaFiles).where(eq(mediaFiles.storageKey, row.storageKey!));
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(zip).digest("hex")).toBe(media!.sha256);
    // The text names the configured days, not a fixed number.
    expect(Buffer.from(unzipSync(zip)["LIESMICH.txt"]!).toString("utf8")).toContain("Der Download steht 3 Tage zur Verfügung");
  }, 60_000);

  it("an unexpected error is stored and logged without its message, is retried, and leaves no file", async () => {
    const res = await request(3);
    const id = (await json(res)).data.id as string;
    const before = zipFiles(clubs[3]!.clubId);
    const secret = `Erika Mustermann ${suffix}`;
    const log = vi.spyOn(logger, "error");
    // A real database error: its message carries the statement and its parameters.
    vi.mocked(eventNotify.clubTimezone).mockImplementationOnce(async () => {
      await db.execute(sql`SELECT ${secret}::integer`);
      return "";
    });
    await vi.waitFor(async () => {
      await db.update(jobs).set({ runAt: new Date() }).where(sql`${jobs.payload}->>'exportId' = ${id} AND ${jobs.status} = 'queued'`);
      await worker(id, handleArchiveExport, 60_000).drain();
      expect((await jobsOf(id)).at(-1)!.status).toBe("failed");
    }, { timeout: 20_000, interval: 200 });
    expect((await jobsOf(id)).at(-1)!.lastError).toBe("Error: archive build failed (DrizzleQueryError 22P02)");
    expect(JSON.stringify(log.mock.calls)).toContain("22P02");
    expect(JSON.stringify(log.mock.calls)).not.toContain("Mustermann");
    log.mockRestore();
    expect(zipFiles(clubs[3]!.clubId)).toEqual(before);
    expect(await exportRow(id)).toMatchObject({ status: "queued" });

    // Above the cap: final, and the partial file is gone as well.
    vi.stubEnv("ARCHIVE_EXPORT_MAX_BYTES", "2048");
    await vi.waitFor(async () => {
      await db.update(jobs).set({ runAt: new Date() }).where(sql`${jobs.payload}->>'exportId' = ${id} AND ${jobs.status} IN ('queued', 'failed')`);
      await worker(id).drain();
      expect((await exportRow(id)).status).toBe("failed");
    }, { timeout: 20_000, interval: 200 });
    expect(await exportRow(id)).toMatchObject({ errorCode: "archive_too_large", storageKey: null });
    expect(zipFiles(clubs[3]!.clubId)).toEqual(before);
  }, 60_000);

  it("the cap is 256 MiB by default and never above what the registry can hold", () => {
    expect(maxArchiveBytes()).toBe(256 * 1024 * 1024);
    vi.stubEnv("ARCHIVE_EXPORT_MAX_BYTES", "99999999999");
    expect(maxArchiveBytes()).toBe(2_147_483_647);
  });
});
