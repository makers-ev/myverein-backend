import { isAPIError } from "better-auth/api";

import { incCounter } from "../lib/metrics.js";

/**
 * Body of the Better Auth `hooks.after` middleware: counts failed email sign-ins for `app_logins_total{result="failure"}`.
 * Success is counted in `databaseHooks.session.create.after` (a session = a login). Only observes: never throws, always
 * returns undefined so the response is not altered. No identifiers are recorded.
 */
export function countFailedLogin(ctx: { path?: string; context?: { returned?: unknown } }): undefined {
  try {
    if (ctx.path !== "/sign-in/email") return undefined;
    const returned = ctx.context?.returned;
    if (isAPIError(returned) && returned.statusCode >= 400) incCounter("app_logins_total", { result: "failure" });
  } catch {
    /* metrics must never break a sign-in */
  }
  return undefined;
}
