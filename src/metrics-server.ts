import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { Hono } from "hono";

import { logger } from "./lib/logger.js";
import "./lib/jobs-metrics.js"; // registers app_jobs_pending
import { registry } from "./lib/metrics.js";

/** Minimal app: GET /metrics only, everything else 404. No auth, so it must never be exposed outside the cluster. */
export const metricsApp = new Hono();

metricsApp.get("/metrics", async (c) => {
  const body = await registry.metrics();
  return c.body(body, 200, { "Content-Type": registry.contentType });
});

/** Validates `METRICS_PORT` (throws on an invalid value or a clash with `PORT`); returns null when unset. Call before starting anything else. */
export function parseMetricsPort(): number | null {
  const raw = process.env.METRICS_PORT;
  if (!raw) return null;
  // 0 = ephemeral port (tests); `onListen` reports the real one.
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`METRICS_PORT is not a valid port: ${raw}`);
  const appPort = Number(process.env.PORT ?? 3000);
  if (port === appPort) throw new Error(`METRICS_PORT (${port}) must differ from PORT (${appPort}): the metrics listener needs its own port`);
  return port;
}

/** Starts the metrics listener only when `METRICS_PORT` is set; returns null otherwise (no second port, no side effects). */
export function startMetricsServer(onListen?: (port: number) => void, parsedPort: number | null = parseMetricsPort()): ServerType | null {
  if (parsedPort === null) return null;
  const port = parsedPort;
  const server = serve({ fetch: metricsApp.fetch, port, hostname: "0.0.0.0" }, (info) => onListen?.(info.port));
  // Without a listener an EADDRINUSE would crash the process as an unhandled 'error' event; the app itself keeps running.
  server.on("error", (err: NodeJS.ErrnoException) => {
    logger.error(`Metrics listener failed on 0.0.0.0:${port} (${err.code ?? "error"}): ${err.message}. The app keeps running without metrics.`);
  });
  return server;
}
