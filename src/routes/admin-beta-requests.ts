import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import { z } from "zod";

import { acceptBetaRequest, betaCounts, declineBetaRequest, listBetaRequests, resendBetaCredentials, shapeBetaRequest } from "../lib/beta-requests.js";
import { ValidationError } from "../lib/errors.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { adminGuard, type SessionEnv } from "../middleware/session-guard.js";

/**
 * Platform admin side of the beta access flow (Wave 21): list, badge count, accept (creates the verified account and mails the
 * initial password), decline (optionally with a mail), send the credentials again. Platform admins only (`adminGuard`).
 * Reasons of 409: `error.details.code` = `beta_request_not_pending`, `beta_request_not_accepted`, `account_exists`.
 */
export const adminBetaRequestRoutes = new Hono<SessionEnv>();

adminBetaRequestRoutes.use("*", rateLimit({ windowMs: 60_000, max: 60 }));
adminBetaRequestRoutes.use("*", adminGuard);

const listQuery = z.object({
  status: z.enum(["pending", "accepted", "declined", "all"]).default("pending"),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
const declineBody = z.object({ sendMail: z.boolean().default(true) });

adminBetaRequestRoutes.get("/", zValidator("query", listQuery, (r) => {
  if (!r.success) throw new ValidationError("Invalid request", { details: r.error.issues });
}), async (c) => {
  const q = c.req.valid("query");
  const { rows, total, counts } = await listBetaRequests(q);
  return c.json({ data: rows.map(shapeBetaRequest), page: q.page, pageSize: q.pageSize, total, counts });
});

adminBetaRequestRoutes.get("/count", async (c) => {
  const counts = await betaCounts();
  return c.json({ data: { pending: counts.pending } });
});

adminBetaRequestRoutes.post("/:id/accept", async (c) => {
  return c.json({ data: await acceptBetaRequest(c.req.param("id"), c.get("user").id) });
});

async function optionalJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("Invalid JSON body");
  }
}

adminBetaRequestRoutes.post("/:id/decline", async (c) => {
  const parsed = declineBody.safeParse(await optionalJson(c));
  if (!parsed.success) throw new ValidationError("Invalid request body", { details: parsed.error.issues });
  return c.json({ data: await declineBetaRequest(c.req.param("id"), c.get("user").id, parsed.data.sendMail) });
});

adminBetaRequestRoutes.post("/:id/resend", async (c) => {
  return c.json({ data: await resendBetaCredentials(c.req.param("id"), c.get("user").id) });
});
