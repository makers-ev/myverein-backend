import { eq, like, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { clubDeletionProposals, clubDeletionRequests, deletedClubs, slugReservations, type ClubDeletionRequestRow } from "../db/schema/club-deletion.js";
import { jobs } from "../db/schema/jobs.js";
import { CLUB_DELETION_EXECUTE_JOB_TYPE, handleClubDeletionExecute } from "./club-deletion-job.js";
import { CLUB_DELETION_NOTIFY_JOB_TYPE, handleClubDeletionNotify } from "./club-deletion-notify.js";
import { runClubDeletionSweep } from "./club-deletion-sweep.js";
import { JobRegistry, type JobHandler } from "./jobs/registry.js";
import { JobWorker } from "./jobs/worker.js";

/** Test support for the integration tests of the club deletion (real queue, real sweeper). Not imported by production code. */

/** A worker of the real queue that only sees the deletion jobs of this request (the test database is shared by parallel test files). */
export function deletionWorker(requestId: string, handlers: { execute?: JobHandler; notify?: JobHandler | null } = {}): JobWorker {
  const registry = new JobRegistry();
  registry.registerJob(CLUB_DELETION_EXECUTE_JOB_TYPE, handlers.execute ?? handleClubDeletionExecute);
  if (handlers.notify !== null) registry.registerJob(CLUB_DELETION_NOTIFY_JOB_TYPE, handlers.notify ?? handleClubDeletionNotify);
  return new JobWorker({ registry, backoffBaseMs: 0, only: sql`${jobs.payload}->>'requestId' = ${requestId}` });
}

export const patchRequest = (id: string, set: Partial<typeof clubDeletionRequests.$inferInsert>) => db.update(clubDeletionRequests).set(set).where(eq(clubDeletionRequests.id, id));
export const loadRequest = async (id: string): Promise<ClubDeletionRequestRow> => (await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, id)))[0]!;

/** The grace period is over: the sweeper creates the job, the worker runs it (and the notices). */
export async function runDueDeletion(requestId: string): Promise<ClubDeletionRequestRow> {
  await patchRequest(requestId, { scheduledFor: new Date(Date.now() - 1000), nextAttemptAt: null });
  await runClubDeletionSweep();
  await deletionWorker(requestId).drain();
  return loadRequest(requestId);
}

/** Tables (public schema) whose rows contain one of the needles anywhere, as `table: n` (rows read as text, every column type). */
export async function fullTextScan(needles: readonly string[]): Promise<Record<string, number>> {
  const tables = (await db.execute(sql`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`)).rows as Array<{ name: string }>;
  const out: Record<string, number> = {};
  for (const { name } of tables) {
    const hit = or(...needles.map((n) => sql`position(lower(${n}) in lower(t::text)) > 0`));
    const [row] = (await db.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(name)} t WHERE ${hit}`)).rows as Array<{ n: number }>;
    if (row!.n > 0) out[name] = row!.n;
  }
  return out;
}

/** Removes everything a deletion leaves behind for one request. */
export async function dropDeletion(requestId: string): Promise<void> {
  await db.delete(jobs).where(like(jobs.dedupeKey, `%${requestId}%`));
  const tombs = await db.delete(deletedClubs).where(eq(deletedClubs.requestId, requestId)).returning({ slugHash: deletedClubs.slugHash });
  for (const t of tombs) await db.delete(slugReservations).where(eq(slugReservations.slugHash, t.slugHash));
  await db.execute(sql`DELETE FROM message_deliveries WHERE ref_id LIKE ${`${requestId}%`}`);
  await db.execute(sql`DELETE FROM audit_log WHERE subject_id = ${requestId}`);
  await db.delete(clubDeletionProposals).where(eq(clubDeletionProposals.requestId, requestId));
  await db.delete(clubDeletionRequests).where(eq(clubDeletionRequests.id, requestId));
}
