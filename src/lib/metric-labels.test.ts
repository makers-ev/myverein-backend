import { describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: { transaction: vi.fn() } }));
vi.mock("./logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

// Importing both modules registers every metric of the app (http, pool, business, jobs).
const { registry, RESERVED_LABELS, registerDbPoolMetrics } = await import("./metrics.js");
await import("./jobs-metrics.js");
registerDbPoolMetrics({ totalCount: 0, idleCount: 0, waitingCount: 0 });

describe("metric label names", () => {
  it("never use a label the cluster scraper sets itself", () => {
    const metrics = registry.getMetricsAsArray();
    expect(metrics.length).toBeGreaterThan(10);
    for (const metric of metrics) {
      const labelNames = (metric as unknown as { labelNames?: string[] }).labelNames ?? [];
      for (const label of labelNames) {
        expect(RESERVED_LABELS as readonly string[], `${metric.name} uses reserved label "${label}"`).not.toContain(label);
      }
    }
  });

  it("covers the app metrics, named like the template", () => {
    const names = registry.getMetricsAsArray().map((m) => m.name);
    for (const expected of [
      "http_requests_total",
      "http_request_duration_seconds",
      "app_db_pool_connections",
      "app_logins_total",
      "app_signups_total",
      "app_mail_sent_total",
      "app_beta_requests_total",
      "app_beta_decisions_total",
      "app_jobs_pending",
    ]) {
      expect(names).toContain(expected);
    }
    expect(names).not.toContain("app_emails_total");
  });

  it("names every business counter app_<thing>_total", () => {
    for (const m of registry.getMetricsAsArray()) {
      if (m.name.startsWith("app_") && (m as unknown as { type?: string }).type === "counter") expect(m.name).toMatch(/^app_[a-z0-9_]+_total$/);
    }
  });
});
