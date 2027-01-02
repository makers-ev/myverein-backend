import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";

import { db } from "../db/client.js";
import { writeAudit } from "../lib/audit.js";
import { ForbiddenError, ValidationError } from "../lib/errors.js";
import { accountExportFilename, renderAccountExport } from "../lib/privacy/account-export.js";
import { listAccountExportRequests, requestAccountExport } from "../lib/privacy/account-export-request.js";
import { dbRateLimit, envInt, HOUR_MS } from "../lib/rate-limits.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { adminGuard, sessionGuard, type SessionEnv } from "../middleware/session-guard.js";

/**
 * Export of the account data (Art. 15 GDPR), without any club content (`lib/privacy/account-export.ts`).
 *
 *   GET  /me/account-export            the caller's own account as a JSON download
 *   POST /admin/data-export/:userId    platform admin: mail it to the verified address of the account (never to the admin)
 *   GET  /admin/data-export/requests   platform admin: the requests and whether their mail went out
 */

const userSubject = (c: Context) => (c as Context<SessionEnv>).get("user").id;

/** A platform admin acting as somebody else must not get at the content through the self-service route. */
const noImpersonation = createMiddleware<SessionEnv>(async (c, next) => {
  if (c.get("session").impersonatedBy) throw new ForbiddenError("Not possible while acting as another user", { details: { code: "impersonation_not_allowed" } });
  await next();
});

export const accountExportRoutes = new Hono<SessionEnv>();
accountExportRoutes.use("*", rateLimit({ windowMs: 60_000, max: 30 }));
accountExportRoutes.use("*", sessionGuard);

accountExportRoutes.get(
  "/account-export",
  noImpersonation,
  dbRateLimit({ bucket: "account-export.user", windowMs: HOUR_MS, max: () => envInt("ACCOUNT_EXPORT_PER_HOUR", 5), subject: userSubject, message: "Too many exports, try again later" }),
  async (c) => {
    const userId = c.get("user").id;
    const body = await renderAccountExport(userId);
    await writeAudit(db, { eventType: "account.export", subjectId: userId, clubId: null, actorUserId: userId, payload: { userId, bytes: Buffer.byteLength(body, "utf8") } });
    c.header("Cache-Control", "private, no-store");
    c.header("Content-Type", "application/json; charset=UTF-8");
    c.header("Content-Disposition", `attachment; filename="${accountExportFilename()}"`);
    return c.body(body);
  },
);

export const adminDataExportRoutes = new Hono<SessionEnv>();
adminDataExportRoutes.use("*", rateLimit({ windowMs: 60_000, max: 30 }));
adminDataExportRoutes.use("*", adminGuard);

// strict: an address in the body is an error, not something to ignore silently.
const exportBody = z.strictObject({ reason: z.string().trim().min(10).max(1000) });

adminDataExportRoutes.get(
  "/requests",
  zValidator("query", z.object({ userId: z.string().min(1).max(200).optional() }), (result) => {
    if (!result.success) throw new ValidationError("Invalid query", { details: result.error.issues });
  }),
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json({ data: await listAccountExportRequests(c.req.valid("query").userId) });
  },
);

adminDataExportRoutes.post(
  "/:userId",
  noImpersonation,
  zValidator("json", exportBody, (result) => {
    if (!result.success) throw new ValidationError("Invalid request body", { details: result.error.issues });
  }),
  dbRateLimit({ bucket: "account-export.admin", windowMs: HOUR_MS, max: () => envInt("ACCOUNT_EXPORT_ADMIN_PER_HOUR", 20), subject: userSubject, message: "Too many exports, try again later" }),
  async (c) => {
    const request = await requestAccountExport({ userId: c.req.param("userId"), adminId: c.get("user").id, reason: c.req.valid("json").reason });
    c.header("Cache-Control", "private, no-store");
    return c.json({ data: { id: request.id, status: "queued", createdAt: request.createdAt } }, 202);
  },
);
