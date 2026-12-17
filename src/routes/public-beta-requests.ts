import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";

import { user } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { betaRequests } from "../db/schema/beta-requests.js";
import { isUniqueViolation, ValidationError } from "../lib/errors.js";
import { publicCaller, publicTrustedLimit } from "../lib/public-profile.js";
import { DAY_MS, enforceLimit, envInt, HOUR_MS } from "../lib/rate-limits.js";
import { cleanText } from "../lib/text-policy.js";

/**
 * Public entrance of the beta access flow (Wave 21), mounted at `/public`. NO session. The answer is ALWAYS the same `202`
 * (new request, duplicate, existing account, filled honeypot): no oracle for addresses or accounts. A duplicate open request or an
 * existing account creates nothing, and nothing is mailed to the given address. Limits: per client
 * (`BETA_REQUEST_IP_LIMIT_PER_HOUR`, 5) and per address and day (`BETA_REQUEST_EMAIL_LIMIT_PER_DAY`, 3) -> 429.
 */
export const publicBetaRequestRoutes = new Hono();

const ipLimit = () => envInt("BETA_REQUEST_IP_LIMIT_PER_HOUR", 5);
const emailLimit = () => envInt("BETA_REQUEST_EMAIL_LIMIT_PER_DAY", 3);

const bodySchema = z.object({
  name: cleanText(z.string().trim().min(1).max(100)),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  referral: z.union([cleanText(z.string().trim().max(300), true), z.null()]).optional(),
});

async function readJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text.length > 16 * 1024) throw new ValidationError("Request body too large");
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("Invalid JSON body");
  }
}

publicBetaRequestRoutes.post("/beta-requests", async (c) => {
  c.header("Cache-Control", "no-store");
  c.header("X-Robots-Tag", "noindex, nofollow");
  const caller = publicCaller(c);
  await enforceLimit({ bucket: "public_beta.ip", subject: caller.subject, windowMs: HOUR_MS, max: caller.subject === "trusted-server" ? publicTrustedLimit() : ipLimit() });
  const raw = await readJson(c);
  const honeypot = typeof raw === "object" && raw !== null ? (raw as { honeypot?: unknown }).honeypot : undefined;
  // A bot filled the invisible field: the same answer as a real request, nothing happens.
  if (typeof honeypot === "string" && honeypot.trim() !== "") return c.json({ data: { status: "received" } }, 202);
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError("Invalid request body", { details: parsed.error.issues });
  const body = parsed.data;
  await enforceLimit({ bucket: "public_beta.email", subject: createHash("sha256").update(body.email).digest("hex").slice(0, 32), windowMs: DAY_MS, max: emailLimit() });
  const [existing] = await db.select({ id: user.id }).from(user).where(sql`lower(${user.email}) = ${body.email}`).limit(1);
  if (!existing) {
    try {
      await db.insert(betaRequests).values({ name: body.name, email: body.email, referral: body.referral || null });
    } catch (err) {
      // An open request of this address exists already (partial unique index): same answer, no second row.
      if (!isUniqueViolation(err)) throw err;
    }
  }
  return c.json({ data: { status: "received" } }, 202);
});
