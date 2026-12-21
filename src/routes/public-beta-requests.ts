import { createHmac } from "node:crypto";

import { count, eq, gt } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";

import { user } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { betaRequests } from "../db/schema/beta-requests.js";
import { InternalError, isUniqueViolation, TooManyRequestsError, ValidationError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { recordBetaRequest } from "../lib/metrics.js";
import { publicCaller, publicTrustedLimit } from "../lib/public-profile.js";
import { DAY_MS, enforceLimit, envInt, HOUR_MS } from "../lib/rate-limits.js";
import { cleanText } from "../lib/text-policy.js";

/**
 * Public entrance of the beta access flow (Wave 21), mounted at `/public`. NO session. The answer is ALWAYS the same `202`
 * (new request, duplicate, existing account, filled honeypot): no oracle for addresses or accounts. A duplicate open request or an
 * existing account creates nothing, and nothing is mailed to the given address. Limits: per client
 * (`BETA_REQUEST_IP_LIMIT_PER_HOUR`, 5) and per address and day (`BETA_REQUEST_EMAIL_LIMIT_PER_DAY`, 3) -> 429. A global daily cap of new requests (`BETA_REQUEST_GLOBAL_LIMIT_PER_DAY`, 200) answers the same 202 and stores nothing.
 */
export const publicBetaRequestRoutes = new Hono();

const ipLimit = () => envInt("BETA_REQUEST_IP_LIMIT_PER_HOUR", 5);
const emailLimit = () => envInt("BETA_REQUEST_EMAIL_LIMIT_PER_DAY", 3);
/** New requests per day over all visitors; beyond it the answer stays the same 202 but nothing is stored. */
const globalLimit = () => envInt("BETA_REQUEST_GLOBAL_LIMIT_PER_DAY", 200);

/** Salted hash of the address for the per-address limit (the table never holds a raw address), like the client hash of `publicCaller`. */
const emailSubject = (email: string): string =>
  createHmac("sha256", process.env.UNSUBSCRIBE_SECRET || process.env.BETTER_AUTH_SECRET || "rate-limit").update(`public-beta-email:${email}`).digest("hex").slice(0, 32);

const bodySchema = z.object({
  name: cleanText(z.string().trim().min(1).max(100)),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  referral: z.union([cleanText(z.string().trim().max(300), true), z.null()]).optional(),
});

/** `enforceLimit` that counts a refusal as `rate_limited` (any other error passes through untouched). */
async function limit(spec: Parameters<typeof enforceLimit>[0]): Promise<void> {
  try {
    await enforceLimit(spec);
  } catch (err) {
    if (err instanceof TooManyRequestsError) recordBetaRequest("rate_limited");
    throw err;
  }
}

async function readJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text.length > 16 * 1024) {
    recordBetaRequest("invalid");
    throw new ValidationError("Request body too large");
  }
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    recordBetaRequest("invalid");
    throw new ValidationError("Invalid JSON body");
  }
}

publicBetaRequestRoutes.post("/beta-requests", async (c) => {
  c.header("Cache-Control", "no-store");
  c.header("X-Robots-Tag", "noindex, nofollow");
  const caller = publicCaller(c);
  await limit({ bucket: "public_beta.ip", subject: caller.subject, windowMs: HOUR_MS, max: caller.subject === "trusted-server" ? publicTrustedLimit() : ipLimit() });
  const raw = await readJson(c);
  const honeypot = typeof raw === "object" && raw !== null ? (raw as { honeypot?: unknown }).honeypot : undefined;
  // A bot filled the invisible field: the same answer as a real request, nothing happens.
  if (typeof honeypot === "string" && honeypot.trim() !== "") {
    recordBetaRequest("honeypot");
    return c.json({ data: { status: "received" } }, 202);
  }
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    recordBetaRequest("invalid");
    throw new ValidationError("Invalid request body", { details: parsed.error.issues });
  }
  const body = parsed.data;
  await limit({ bucket: "public_beta.email", subject: emailSubject(body.email), windowMs: DAY_MS, max: emailLimit() });
  const [existing] = await db.select({ id: user.id }).from(user).where(eq(user.email, body.email)).limit(1);
  if (existing) recordBetaRequest("existing_account");
  if (!existing) {
    const [today] = await db.select({ n: count() }).from(betaRequests).where(gt(betaRequests.createdAt, new Date(Date.now() - DAY_MS)));
    if ((today?.n ?? 0) >= globalLimit()) {
      // Flood protection: same answer, nothing stored. Counts only, no personal data.
      logger.warn({ limit: globalLimit(), last24h: today?.n }, "[beta-request] daily intake limit reached, request dropped");
      recordBetaRequest("daily_cap");
      return c.json({ data: { status: "received" } }, 202);
    }
    try {
      await db.insert(betaRequests).values({ name: body.name, email: body.email, referral: body.referral || null });
      recordBetaRequest("received");
    } catch (err) {
      // An open request of this address exists already (partial unique index): same answer, no second row.
      if (isUniqueViolation(err)) recordBetaRequest("duplicate");
      else {
        // No `cause`: database error texts carry the parameters (name, address).
        logger.error({ errName: (err as Error)?.name }, "[beta-request] could not store a request");
        throw new InternalError("The request could not be stored");
      }
    }
  }
  return c.json({ data: { status: "received" } }, 202);
});
