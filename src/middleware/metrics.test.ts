import { describe, expect, it } from "vitest";
import { Hono } from "hono";

import { registry } from "../lib/metrics.js";
import { metrics } from "./metrics.js";

async function scrape(): Promise<string> {
  return registry.metrics();
}

function build() {
  const a = new Hono();
  a.use("*", metrics);
  a.get("/members/:id", (c) => c.json({ id: c.req.param("id") }));
  const sub = new Hono();
  sub.get("/:id/items", (c) => c.text("ok"));
  a.route("/groups", sub);
  return a;
}

describe("metrics middleware", () => {
  it("labels by route pattern, not by raw path, and leaves the response alone", async () => {
    const a = build();
    const res = await a.request("/members/12345-secret-id");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "12345-secret-id" });
    await a.request("/groups/987/items");
    const text = await scrape();
    expect(text).toContain('http_requests_total{method="GET",route="/members/:id",status="200"}');
    expect(text).toContain('route="/groups/:id/items"');
    expect(text).toContain("http_request_duration_seconds_bucket");
    expect(text).not.toContain("12345-secret-id");
    expect(text).not.toContain('route="/groups/987/items"');
  });

  it("labels unmatched requests as unmatched", async () => {
    const a = build();
    const res = await a.request("/nope/abc-unique-path");
    expect(res.status).toBe(404);
    const text = await scrape();
    expect(text).toContain('http_requests_total{method="GET",route="unmatched",status="404"}');
    expect(text).not.toContain("abc-unique-path");
  });

  it("does not collapse endpoints of sub-apps with use('*') and labels sub-app 404s unmatched", async () => {
    const a = new Hono();
    a.use("*", metrics);
    const one = new Hono();
    one.use("*", async (_c, next) => next());
    one.get("/alpha", (c) => c.text("a"));
    const two = new Hono();
    two.use("*", async (_c, next) => next());
    two.get("/beta/:id", (c) => c.text("b"));
    a.route("/adm", one);
    a.route("/adm", two);
    await a.request("/adm/alpha");
    await a.request("/adm/beta/77");
    expect((await a.request("/adm/ghost-xyz")).status).toBe(404);
    const text = await scrape();
    expect(text).toContain('route="/adm/alpha"');
    expect(text).toContain('route="/adm/beta/:id"');
    expect(text).not.toContain('route="/adm/*"');
    expect(text).toContain('http_requests_total{method="GET",route="unmatched",status="404"}');
    expect(text).not.toContain("ghost-xyz");
  });

  it("records 500 and a duration when onError handles a throw, and 401 from a guard", async () => {
    const a = new Hono();
    a.use("*", metrics);
    a.onError((_err, c) => c.json({ error: "boom" }, 500));
    a.get("/boom-route", () => {
      throw new Error("boom");
    });
    a.get("/odd-route", () => {
      throw "not-an-error"; // non-Error throws bypass onError and propagate
    });
    a.use("/guarded/*", async (c) => c.json({ error: "no" }, 401));
    a.get("/guarded/x", (c) => c.text("never"));
    expect((await a.request("/boom-route")).status).toBe(500);
    expect((await a.request("/guarded/x")).status).toBe(401);
    await expect(a.request("/odd-route")).rejects.toBe("not-an-error");
    const text = await scrape();
    expect(text).toContain('http_requests_total{method="GET",route="/boom-route",status="500"}');
    expect(text).toMatch(/http_request_duration_seconds_count\{method="GET",route="\/boom-route",status="500"\} 1/);
    expect(text).toContain('status="401"');
    expect(text).toContain('http_requests_total{method="GET",route="/odd-route",status="500"}');
  });

  it("labels with the first concrete handler (/stats before /:id) and guards answering first keep the endpoint pattern", async () => {
    const a = new Hono();
    a.use("*", metrics);
    a.use("/things/*", async (_c, next) => next());
    a.get("/things/stats", (c) => c.text("stats"));
    a.get("/things/:id", (c) => c.text("id"));
    a.use("/locked/*", async (c) => c.json({ error: "no" }, 401));
    a.get("/locked/area", (c) => c.text("never"));
    await a.request("/things/stats");
    await a.request("/things/42");
    expect((await a.request("/locked/area")).status).toBe(401);
    const text = await scrape();
    expect(text).toContain('http_requests_total{method="GET",route="/things/stats",status="200"}');
    expect(text).toContain('http_requests_total{method="GET",route="/things/:id",status="200"}');
    expect(text).toContain('http_requests_total{method="GET",route="/locked/area",status="401"}');
  });

  it("labels OPTIONS without a matched handler as preflight", async () => {
    const a = new Hono();
    a.use("*", metrics);
    a.use("*", async (c, next) => {
      if (c.req.method === "OPTIONS") return c.body(null, 204);
      await next();
    });
    a.get("/pf-target", (c) => c.text("ok"));
    expect((await a.request("/pf-target", { method: "OPTIONS" })).status).toBe(204);
    const text = await scrape();
    expect(text).toContain('http_requests_total{method="OPTIONS",route="preflight",status="204"}');
  });

  it("normalises unusual methods to other", async () => {
    const a = new Hono();
    a.use("*", metrics);
    a.get("/m", (c) => c.text("ok"));
    await a.request("/m", { method: "PURGE" });
    const text = await scrape();
    expect(text).toContain('method="other"');
    expect(text).not.toContain('method="PURGE"');
  });
});
