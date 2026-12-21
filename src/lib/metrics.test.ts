import { describe, expect, it } from "vitest";

import { assertAllowedLabels, defineCounter, defineGauge, defineHistogram, incCounter, recordBetaDecision, recordBetaRequest, recordJobRun, recordMail, registerDbPoolMetrics, registry, RESERVED_LABELS } from "./metrics.js";

describe("metrics label guard", () => {
  it("rejects every reserved label", () => {
    for (const label of RESERVED_LABELS) {
      expect(() => assertAllowedLabels(["result", label])).toThrow(/Reserved metric label/);
      expect(() => defineCounter(`app_guard_${label}_total`, "x", [label])).toThrow(/Reserved metric label/);
    }
  });

  it("accepts ordinary labels and enforces the app_<thing>_total name", () => {
    expect(() => assertAllowedLabels(["method", "route", "status", "result"])).not.toThrow();
    expect(() => defineCounter("logins", "x", [])).toThrow(/app_<thing>_total/);
  });

  it("registers no metric with a reserved label name", async () => {
    // labelNames is what each metric was declared with (even before any sample exists).
    const all = registry.getMetricsAsArray() as unknown as { name: string; labelNames?: string[] }[];
    expect(all.map((m) => m.name)).toEqual(
      expect.arrayContaining(["http_requests_total", "http_request_duration_seconds", "app_job_last_success_timestamp_seconds", "app_logins_total"]),
    );
    for (const m of all) {
      expect((m.labelNames ?? []).filter((l) => (RESERVED_LABELS as readonly string[]).includes(l)), m.name).toEqual([]);
    }
  });

  it("guards histograms and gauges too", () => {
    expect(() => defineGauge({ name: "g_bad", help: "x", labelNames: ["job"] })).toThrow(/Reserved metric label/);
    expect(() => defineHistogram({ name: "h_bad", help: "x", labelNames: ["pod"], buckets: [1] })).toThrow(/Reserved metric label/);
  });

  it("registers the pool gauge through the guarded factory", () => {
    registerDbPoolMetrics({ totalCount: 1, idleCount: 1, waitingCount: 0 });
    const g = registry.getSingleMetric("app_db_pool_connections") as unknown as { labelNames: string[] };
    expect(g.labelNames).toEqual(["state"]);
  });

  it("incCounter counts without throwing on unknown labels", async () => {
    incCounter("app_signups_total");
    expect(await registry.getSingleMetricAsString("app_signups_total")).toMatch(/app_signups_total 1/);
  });

  it("recordJobRun counts runs per type and stamps the last success only on success", async () => {
    recordJobRun("unit.job", "failure");
    recordJobRun("unit.job", "success");
    const runs = await registry.getSingleMetricAsString("app_job_runs_total");
    expect(runs).toContain('app_job_runs_total{type="unit.job",result="failure"} 1');
    expect(runs).toContain('app_job_runs_total{type="unit.job",result="success"} 1');
    expect(await registry.getSingleMetricAsString("app_job_last_success_timestamp_seconds")).toMatch(/\{type="unit.job"\} 1\d{9}/);
  });
});

describe("business record helpers", () => {
  const read = async (name: string, key: string, value: string) => {
    const m = (await registry.getMetricsAsJSON()).find((x) => x.name === name);
    return m?.values.find((v) => v.labels[key] === value)?.value ?? 0;
  };

  it("pre-initializes every known label combination to 0", async () => {
    for (const r of ["sent", "failed", "skipped"]) expect(await read("app_mail_sent_total", "result", r)).toBeGreaterThanOrEqual(0);
    const text = await registry.getSingleMetricAsString("app_beta_requests_total");
    for (const r of ["received", "duplicate", "existing_account", "honeypot", "rate_limited", "daily_cap", "invalid"]) expect(text).toContain(`result="${r}"`);
    expect(await registry.getSingleMetricAsString("app_beta_decisions_total")).toContain('decision="declined"');
  });

  it("counts mail, beta requests and beta decisions", async () => {
    const [m, b, d] = [await read("app_mail_sent_total", "result", "skipped"), await read("app_beta_requests_total", "result", "honeypot"), await read("app_beta_decisions_total", "decision", "accepted")];
    recordMail("skipped");
    recordBetaRequest("honeypot");
    recordBetaDecision("accepted");
    expect(await read("app_mail_sent_total", "result", "skipped")).toBe(m + 1);
    expect(await read("app_beta_requests_total", "result", "honeypot")).toBe(b + 1);
    expect(await read("app_beta_decisions_total", "decision", "accepted")).toBe(d + 1);
  });
});
