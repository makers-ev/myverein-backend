import { describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: { transaction: vi.fn() } }));
vi.mock("./logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const { createJobsReader, jobsPending } = await import("./jobs-metrics.js");
const { db } = await import("../db/client.js");

describe("createJobsReader", () => {
  it("caches for the TTL and shares an in-flight read", async () => {
    let t = 0;
    const query = vi.fn().mockResolvedValue({ pending: 3, overdue: 1 });
    const read = createJobsReader(query, { ttlMs: 15_000, now: () => t });
    const [a, b] = await Promise.all([read(), read()]);
    expect(a).toEqual({ pending: 3, overdue: 1 });
    expect(b).toEqual(a);
    expect(query).toHaveBeenCalledTimes(1);
    t = 14_000;
    await read();
    expect(query).toHaveBeenCalledTimes(1);
    t = 16_000;
    await read();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("keeps previous values on a failure, drops them after 5 minutes and never throws", async () => {
    let t = 0;
    const query = vi.fn().mockResolvedValueOnce({ pending: 2, overdue: 0 }).mockRejectedValue(new Error("db down"));
    const read = createJobsReader(query, { ttlMs: 15_000, maxAgeMs: 300_000, now: () => t });
    expect(await read()).toEqual({ pending: 2, overdue: 0 });
    t = 20_000;
    expect(await read()).toEqual({ pending: 2, overdue: 0 });
    t = 301_000;
    expect(await read()).toBeNull();
  });

  it("returns null when there was never a successful read, and times out a hanging query", async () => {
    const read = createJobsReader(() => new Promise(() => undefined), { timeoutMs: 10, now: () => 0 });
    expect(await read()).toBeNull();
  });
});

describe("app_jobs_pending gauge", () => {
  it("exports pending/overdue from the (mocked) db at scrape time", async () => {
    vi.mocked(db.transaction).mockResolvedValueOnce({ pending: 4, overdue: 2 } as never);
    const out = await jobsPending.get();
    expect(out.values).toEqual(
      expect.arrayContaining([
        { labels: { state: "pending" }, value: 4 },
        { labels: { state: "overdue" }, value: 2 },
      ]),
    );
  });

  it("does not fail the scrape when the db throws", async () => {
    vi.mocked(db.transaction).mockRejectedValue(new Error("down"));
    await expect(jobsPending.get()).resolves.toBeDefined();
  });
});
