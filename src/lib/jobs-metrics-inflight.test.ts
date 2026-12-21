import { describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: { transaction: vi.fn() } }));
vi.mock("./logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const { createJobsReader } = await import("./jobs-metrics.js");

describe("createJobsReader unsettled query guard", () => {
  it("does not start a new query while the previous one is unsettled after the timeout", async () => {
    let t = 0;
    let release: (v: { pending: number; overdue: number }) => void = () => undefined;
    const query = vi.fn(() => new Promise<{ pending: number; overdue: number }>((r) => (release = r)));
    const read = createJobsReader(query, { ttlMs: 100, timeoutMs: 5, now: () => t });
    expect(await read()).toBeNull(); // timed out, query still hanging
    t = 1_000;
    expect(await read()).toBeNull();
    t = 2_000;
    expect(await read()).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
    release({ pending: 1, overdue: 0 });
    await new Promise((r) => setTimeout(r, 0));
    t = 3_000;
    await read();
    expect(query).toHaveBeenCalledTimes(2);
  });
});
