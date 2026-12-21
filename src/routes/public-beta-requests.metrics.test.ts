import { beforeEach, describe, expect, it, vi } from "vitest";

// DB-free: every collaborator of the route is mocked; only the metric recording is under test.
const state = { existing: false, today: 0, insertError: null as unknown, limited: false, call: 0 };

vi.mock("../db/client.js", () => {
  const chain = (rows: () => unknown[]) => {
    const c: Record<string, unknown> = {};
    c.from = () => c;
    c.where = () => c;
    c.limit = () => Promise.resolve(rows());
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(rows()).then(res);
    return c;
  };
  return {
    db: {
      select: () => {
        state.call += 1;
        const n = state.call;
        return chain(() => (n % 2 === 1 ? (state.existing ? [{ id: "u1" }] : []) : [{ n: state.today }]));
      },
      insert: () => ({
        values: () => (state.insertError ? Promise.reject(state.insertError) : Promise.resolve()),
      }),
    },
  };
});
vi.mock("../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../lib/public-profile.js", () => ({ publicCaller: () => ({ subject: "client" }), publicTrustedLimit: () => 100 }));
vi.mock("../lib/rate-limits.js", async () => {
  const { TooManyRequestsError } = await import("../lib/errors.js");
  return {
    DAY_MS: 86_400_000,
    HOUR_MS: 3_600_000,
    envInt: (_n: string, d: number) => d,
    enforceLimit: async () => {
      if (state.limited) throw new TooManyRequestsError("slow down");
    },
  };
});
vi.mock("../lib/errors.js", async (orig) => ({ ...(await orig<typeof import("../lib/errors.js")>()), isUniqueViolation: (e: unknown) => (e as { code?: string })?.code === "23505" }));

const { Hono } = await import("hono");
const { publicBetaRequestRoutes } = await import("./public-beta-requests.js");
const { registry } = await import("../lib/metrics.js");

const app = new Hono().route("/public", publicBetaRequestRoutes);
app.onError((err, c) => c.json({ error: err.name }, (err as { status?: number }).status ?? 500));

const count = async (result: string) => (await registry.getMetricsAsJSON()).find((m) => m.name === "app_beta_requests_total")?.values.find((v) => v.labels.result === result)?.value ?? 0;
const post = (body: unknown) => app.request("/public/beta-requests", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
const valid = { name: "Test", email: "a@example.com" };

async function expectCounted(result: string, run: () => Promise<Response>): Promise<Response> {
  const before = await count(result);
  const res = await run();
  expect(await count(result)).toBe(before + 1);
  return res;
}

describe("app_beta_requests_total", () => {
  beforeEach(() => Object.assign(state, { existing: false, today: 0, insertError: null, limited: false, call: 0 }));

  it("counts a stored request as received", async () => {
    expect((await expectCounted("received", () => post(valid))).status).toBe(202);
  });
  it("counts a unique violation as duplicate (same 202)", async () => {
    state.insertError = { code: "23505" };
    expect((await expectCounted("duplicate", () => post(valid))).status).toBe(202);
  });
  it("counts an existing account (same 202)", async () => {
    state.existing = true;
    expect((await expectCounted("existing_account", () => post(valid))).status).toBe(202);
  });
  it("counts a filled honeypot", async () => {
    expect((await expectCounted("honeypot", () => post({ ...valid, honeypot: "x" }))).status).toBe(202);
  });
  it("counts the global daily cap", async () => {
    state.today = 200;
    expect((await expectCounted("daily_cap", () => post(valid))).status).toBe(202);
  });
  it("counts a rate-limited request", async () => {
    state.limited = true;
    expect((await expectCounted("rate_limited", () => post(valid))).status).toBe(429);
  });
  it("counts invalid bodies (schema, JSON)", async () => {
    expect((await expectCounted("invalid", () => post({ name: "", email: "nope" }))).status).toBe(422);
    expect((await expectCounted("invalid", () => post("{not json"))).status).toBe(422);
  });
});
