import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { matchedRoutes } from "hono/route";

import { httpRequestDuration, httpRequestsTotal } from "../lib/metrics.js";

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/**
 * Counts requests and observes durations. `route` is the matched route pattern (`/accounts/:id`), never the raw path,
 * so ids cannot blow up label cardinality; requests that match no handler are labelled `unmatched`.
 * Does not touch the response and never throws because of metrics.
 */
export const metrics = createMiddleware(async (c, next) => {
  const start = performance.now();
  let threw = false;
  try {
    await next();
  } catch (err) {
    threw = true;
    throw err;
  } finally {
    try {
      // c.error is set when onError handled the throw; if the handler threw and no response exists yet, it is a 500.
      const status = threw && !c.error && c.res.status < 400 ? 500 : c.res.status;
      const labels = { method: normaliseMethod(c.req.method), route: resolveRoute(c), status: String(status) };
      httpRequestsTotal.inc(labels);
      httpRequestDuration.observe(labels, (performance.now() - start) / 1000);
    } catch {
      /* metrics must never break a request */
    }
  }
});

function normaliseMethod(method: string): string {
  const upper = method.toUpperCase();
  return METHODS.has(upper) ? upper : "other";
}

/**
 * Last matched entry with a concrete method. Catch-all `use("*")` middleware (method ALL, e.g. of sub-apps mounted on a
 * prefix) is skipped so endpoints do not collapse into `<prefix>/*` and sub-app 404s are `unmatched`.
 */
function resolveRoute(c: Context): string {
  try {
    const handlers = matchedRoutes(c).filter((r) => r.method !== "ALL");
    return handlers.at(-1)?.path || "unmatched";
  } catch {
    return "unmatched";
  }
}
