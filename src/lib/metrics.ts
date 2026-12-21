import type { Pool } from "pg";
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/**
 * Prometheus metrics. Own registry, scraped via the separate `METRICS_PORT` listener (`src/metrics-server.ts`), never via
 * the app port. Only low-cardinality labels: no user names, e-mails or ids, no raw paths.
 *
 * This module must stay free of heavy imports (no db client, no logger) so every code path can count without side effects.
 */
export const registry = new Registry();

/** Labels the scraper attaches itself (Alloy/Prometheus relabeling); defining them here would clash or be overwritten. */
export const RESERVED_LABELS = ["app", "env", "job", "instance", "pod", "namespace", "component", "container"] as const;

export function assertAllowedLabels(labelNames: readonly string[]): void {
  const bad = labelNames.filter((l) => (RESERVED_LABELS as readonly string[]).includes(l));
  if (bad.length > 0) throw new Error(`Reserved metric label(s) not allowed: ${bad.join(", ")}`);
}

collectDefaultMetrics({ register: registry });

/** Guarded factories: every metric is created through these so the reserved-label check cannot be bypassed. */
export function defineHistogram<L extends string>(config: { name: string; help: string; labelNames: readonly L[]; buckets: number[] }): Histogram<L> {
  assertAllowedLabels(config.labelNames);
  return new Histogram<L>({ ...config, labelNames: [...config.labelNames], registers: [registry] });
}

export function defineGauge<L extends string>(config: { name: string; help: string; labelNames: readonly L[]; collect?: (this: Gauge<L>) => void }): Gauge<L> {
  assertAllowedLabels(config.labelNames);
  return new Gauge<L>({ ...config, labelNames: [...config.labelNames], registers: [registry] });
}

const requestLabels = ["method", "route", "status"] as const;

export const httpRequestsTotal = defineHttpCounter();

function defineHttpCounter(): Counter<"method" | "route" | "status"> {
  assertAllowedLabels(requestLabels);
  return new Counter({
    name: "http_requests_total",
    help: "HTTP requests handled by the app port",
    labelNames: [...requestLabels],
    registers: [registry],
  });
}

export const httpRequestDuration = defineHistogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: requestLabels,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
});

/** Business counters: name `app_<thing>_total`, fixed low-cardinality label set per counter. */
const businessCounters = {
  app_logins_total: { help: "Logins by result: success = a session was created (incl. 2FA completion, social sign-in, sign-up session); failure = a rejected e-mail sign-in", labelNames: ["result"] },
  app_signups_total: { help: "Accounts created", labelNames: [] },
  app_mail_sent_total: { help: "Outgoing mails by result (sent = transport accepted, failed = transport error, skipped = no transport configured)", labelNames: ["result"] },
  app_beta_requests_total: { help: "Outcomes of the public beta request intake (the HTTP answer is the same for most of them)", labelNames: ["result"] },
  app_beta_decisions_total: { help: "Beta request decisions that really succeeded", labelNames: ["decision"] },
  app_job_runs_total: { help: "Job queue handler runs (one per attempt) by job type", labelNames: ["type", "result"] },
  app_media_uploads_total: { help: "Files accepted by the media upload layer", labelNames: [] },
  app_push_total: { help: "Push deliveries settled by the push channel", labelNames: ["result"] },
} as const satisfies Record<string, { help: string; labelNames: readonly string[] }>;

export type BusinessCounterName = keyof typeof businessCounters;

const counters = new Map<string, Counter<string>>();

export function defineCounter(name: string, help: string, labelNames: readonly string[]): Counter<string> {
  if (!/^app_[a-z0-9_]+_total$/.test(name)) throw new Error(`Business counter must be named app_<thing>_total: ${name}`);
  assertAllowedLabels(labelNames);
  const existing = counters.get(name);
  if (existing) return existing;
  const counter = new Counter({ name, help, labelNames: [...labelNames], registers: [registry] });
  counters.set(name, counter);
  return counter;
}

for (const [name, def] of Object.entries(businessCounters)) defineCounter(name, def.help, def.labelNames);

export const LOGIN_RESULTS = ["success", "failure"] as const;
export const MAIL_RESULTS = ["sent", "failed", "skipped"] as const;
export const BETA_REQUEST_RESULTS = ["received", "duplicate", "existing_account", "honeypot", "rate_limited", "daily_cap", "invalid"] as const;
export const BETA_DECISIONS = ["accepted", "declined"] as const;

/** Every known label combination starts at 0 so `rate()`/`increase()` work from the first event. */
function preinitialize(): void {
  for (const result of LOGIN_RESULTS) counters.get("app_logins_total")?.inc({ result }, 0);
  counters.get("app_signups_total")?.inc(0);
  for (const result of MAIL_RESULTS) counters.get("app_mail_sent_total")?.inc({ result }, 0);
  for (const result of BETA_REQUEST_RESULTS) counters.get("app_beta_requests_total")?.inc({ result }, 0);
  for (const decision of BETA_DECISIONS) counters.get("app_beta_decisions_total")?.inc({ decision }, 0);
}
preinitialize();

/** Increment a predefined business counter. Never throws: metrics must not break a request. */
export function incCounter(name: BusinessCounterName, labels: Record<string, string> = {}): void {
  try {
    counters.get(name)?.inc(labels);
  } catch {
    /* ignore */
  }
}

export const recordMail = (result: (typeof MAIL_RESULTS)[number]): void => incCounter("app_mail_sent_total", { result });
export const recordBetaRequest = (result: (typeof BETA_REQUEST_RESULTS)[number]): void => incCounter("app_beta_requests_total", { result });
export const recordBetaDecision = (decision: (typeof BETA_DECISIONS)[number]): void => incCounter("app_beta_decisions_total", { decision });

/** Last successful handler run per job type in this process. `type` (not `job`, which is reserved) is the registered job type. */
export const jobLastSuccess = defineGauge({
  name: "app_job_last_success_timestamp_seconds",
  help: "Unix time of the last successful run of a job type in this process",
  labelNames: ["type"],
});

/** Record one job handler run: counts it and, on success, stamps the last-success time. */
export function recordJobRun(type: string, result: "success" | "failure"): void {
  try {
    incCounter("app_job_runs_total", { type, result });
    if (result === "success") jobLastSuccess.set({ type }, Date.now() / 1000);
  } catch {
    /* metrics must never break a job */
  }
}

/** Exposes the pg pool state, read at scrape time. Called once from `src/db/client.ts`. */
export function registerDbPoolMetrics(pool: Pick<Pool, "totalCount" | "idleCount" | "waitingCount">): void {
  defineGauge({
    name: "app_db_pool_connections",
    help: "pg pool connections by state",
    labelNames: ["state"],
    collect() {
      this.set({ state: "total" }, pool.totalCount);
      this.set({ state: "idle" }, pool.idleCount);
      this.set({ state: "waiting" }, pool.waitingCount);
    },
  });
}
