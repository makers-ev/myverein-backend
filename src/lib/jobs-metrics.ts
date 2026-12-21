import { sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { logger } from "./logger.js";
import { defineGauge } from "./metrics.js";

/**
 * Job queue backlog as a DB-derived gauge, evaluated at scrape time. The queue lives in the `jobs` table and may be worked by a
 * different process than the one being scraped, so the table is the shared truth (the in-process `app_job_*` counters only
 * describe their own process). `pending` = jobs the worker would claim now (see `claim()` in jobs/worker.ts): `queued`/`failed` with
 * `run_at` due, plus `running` jobs whose lease expired (`locked_until <= now()`, i.e. a crashed worker). Future-scheduled jobs
 * are not backlog. `overdue` = the subset waiting for more than 5 minutes (age = `run_at`, or `locked_until` for expired leases):
 * `overdue > 0` for a while means no worker is claiming jobs. The `status` prefix of `jobs_status_run_at_idx` serves both branches
 * (bitmap OR); the `running` set is small.
 */

export const JOBS_CACHE_TTL_MS = 15_000;
export const JOBS_QUERY_TIMEOUT_MS = 2_000;
/** Values older than this are no longer exported (a persistent DB failure must not hide behind stale numbers). */
export const JOBS_MAX_AGE_MS = 5 * 60_000;

export interface JobsBacklog {
  pending: number;
  overdue: number;
}

async function queryJobsBacklog(): Promise<JobsBacklog> {
  // SET LOCAL needs a transaction; it bounds the statement on the server side.
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${JOBS_QUERY_TIMEOUT_MS}`));
    const res = await tx.execute(sql`
      SELECT count(*)::int AS pending,
             count(*) FILTER (
               WHERE (CASE WHEN status = 'running' THEN locked_until ELSE run_at END) < now() - interval '5 minutes'
             )::int AS overdue
      FROM jobs
      WHERE (status IN ('queued', 'failed') AND run_at <= now())
         OR (status = 'running' AND locked_until <= now())
    `);
    const row = res.rows[0] as { pending?: number; overdue?: number } | undefined;
    return { pending: Number(row?.pending ?? 0), overdue: Number(row?.overdue ?? 0) };
  });
}

/** Wraps a query function with a TTL cache, in-flight sharing, a hard timeout and error swallowing. */
export function createJobsReader(
  query: () => Promise<JobsBacklog>,
  opts: { ttlMs?: number; timeoutMs?: number; maxAgeMs?: number; now?: () => number } = {},
): () => Promise<JobsBacklog | null> {
  const ttlMs = opts.ttlMs ?? JOBS_CACHE_TTL_MS;
  const timeoutMs = opts.timeoutMs ?? JOBS_QUERY_TIMEOUT_MS + 1_000;
  const maxAgeMs = opts.maxAgeMs ?? JOBS_MAX_AGE_MS;
  const now = opts.now ?? Date.now;
  let last: JobsBacklog | null = null;
  let lastOkAt = Number.NEGATIVE_INFINITY;
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<JobsBacklog | null> | null = null;
  let queryPending = false;
  const current = (): JobsBacklog | null => (last && now() - lastOkAt <= maxAgeMs ? last : null);

  return async () => {
    if (now() - fetchedAt < ttlMs) return current();
    if (inflight) return inflight;
    // The underlying query may still be unsettled after the JS timeout (pool exhausted, connection hanging): never start another
    // one until it settles, so checkouts cannot pile up. Serve the cached values meanwhile.
    if (queryPending) return current();
    inflight = (async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("jobs_query_timeout")), timeoutMs);
        });
        queryPending = true;
        const q = query();
        void Promise.resolve(q).then(
          () => { queryPending = false; },
          () => { queryPending = false; },
        );
        last = await Promise.race([q, timeout]);
        lastOkAt = now();
      } catch (err) {
        // Keep the previous values (or none). Name only: no query text into the log.
        logger.warn({ errName: (err as Error)?.name, errMessage: (err as Error)?.message === "jobs_query_timeout" ? "timeout" : undefined }, "[metrics] jobs gauge query failed");
      } finally {
        if (timer) clearTimeout(timer);
        // Failures are cached for one TTL as well, so a broken DB is not hammered on every scrape.
        fetchedAt = now();
        inflight = null;
      }
      return current();
    })();
    return inflight;
  };
}

const readJobsBacklog = createJobsReader(queryJobsBacklog);

export const jobsPending = defineGauge({
  name: "app_jobs_pending",
  help: "Job queue backlog by state: pending (claimable now: queued/failed with run_at due, or running with an expired lease = crashed worker) and overdue (pending for more than 5 minutes). Cached 15 s.",
  labelNames: ["state"],
  async collect() {
    try {
      const counts = await readJobsBacklog();
      if (!counts) return;
      this.set({ state: "pending" }, counts.pending);
      this.set({ state: "overdue" }, counts.overdue);
    } catch {
      /* a scrape must never fail because of this gauge */
    }
  },
});
