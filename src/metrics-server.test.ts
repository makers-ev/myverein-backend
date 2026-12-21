import { once } from "node:events";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { logger } from "./lib/logger.js";

import { metricsApp, startMetricsServer } from "./metrics-server.js";

const original = process.env.METRICS_PORT;

afterEach(() => {
  if (original === undefined) delete process.env.METRICS_PORT;
  else process.env.METRICS_PORT = original;
});

describe("metrics server", () => {
  it("does not start without METRICS_PORT", () => {
    delete process.env.METRICS_PORT;
    expect(startMetricsServer()).toBeNull();
  });

  it("serves Prometheus text on /metrics and 404 elsewhere", async () => {
    const res = await metricsApp.request("/metrics");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain; version=0\.0\.4/);
    expect(await res.text()).toContain("process_cpu_user_seconds_total");
    expect((await metricsApp.request("/")).status).toBe(404);
    expect((await metricsApp.request("/health")).status).toBe(404);
    expect((await metricsApp.request("/metrics", { method: "POST" })).status).toBe(404);
  });

  it("rejects invalid ports and a port equal to PORT", () => {
    process.env.METRICS_PORT = "99999";
    expect(() => startMetricsServer()).toThrow(/not a valid port/);
    process.env.METRICS_PORT = "abc";
    expect(() => startMetricsServer()).toThrow(/not a valid port/);
    const originalPort = process.env.PORT;
    process.env.PORT = "4321";
    process.env.METRICS_PORT = "4321";
    try {
      expect(() => startMetricsServer()).toThrow(/must differ from PORT/);
    } finally {
      if (originalPort === undefined) delete process.env.PORT;
      else process.env.PORT = originalPort;
    }
  });

  it("starts a real listener on all interfaces when METRICS_PORT is set", async () => {
    process.env.METRICS_PORT = "0";
    let boundPort = 0;
    const server = startMetricsServer((p) => (boundPort = p))!;
    expect(server).not.toBeNull();
    if (!server.listening) await once(server, "listening");
    expect((server.address() as AddressInfo).address).toBe("0.0.0.0");
    expect(boundPort).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${boundPort}/metrics`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("# HELP");
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("logs instead of crashing when the port is already taken", async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, "0.0.0.0", r));
    const taken = (blocker.address() as AddressInfo).port;
    const spy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    process.env.METRICS_PORT = String(taken);
    const server = startMetricsServer()!;
    await once(server, "error");
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("EADDRINUSE"));
    spy.mockRestore();
    await new Promise<void>((r) => blocker.close(() => r()));
  });
});
