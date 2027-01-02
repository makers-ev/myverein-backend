import { zValidator } from "@hono/zod-validator";
import { and, count, eq, lt, or } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";

import { db } from "../db/client.js";
import { pushTokens } from "../db/schema/communication.js";
import { TooManyRequestsError, ValidationError } from "../lib/errors.js";
import { dbRateLimit, envInt, HOUR_MS } from "../lib/rate-limits.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { sessionGuard, type SessionEnv } from "../middleware/session-guard.js";

/**
 * Expo push tokens (Wave 9 B8). A token belongs to the CALLER's account: registering a token that is stored for another
 * account re-assigns it (shared device, re-login) and the response never reveals the previous owner; no route reads
 * tokens back. Sending happens in `src/lib/notify/push.ts`.
 */
export const pushTokenRoutes = new Hono<SessionEnv>();

pushTokenRoutes.use("*", rateLimit({ windowMs: 60_000, max: 60 }));
pushTokenRoutes.use("*", sessionGuard);

// DB-backed (B14): per account and per client IP, shared by all instances and surviving restarts.
const perUserLimit = dbRateLimit({ bucket: "push_token.user", windowMs: HOUR_MS, max: () => envInt("PUSH_TOKEN_REGISTRATIONS_PER_HOUR", 30), subject: (c) => (c as Context<SessionEnv>).get("user").id, message: "Too many push token registrations, try again later" });
const perIpLimit = dbRateLimit({ bucket: "push_token.ip", windowMs: HOUR_MS, max: () => envInt("PUSH_TOKEN_IP_LIMIT_PER_HOUR", 120), message: "Too many push token requests from this address, try again later" });
pushTokenRoutes.use("*", perIpLimit);

const EXPO_TOKEN = /^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]{8,200}\]$/;

const registerSchema = z.object({
  token: z.string().trim().max(300).regex(EXPO_TOKEN, "token must be an Expo push token"),
  platform: z.enum(["ios", "android"]),
  appVersion: z.string().trim().min(1).max(40).optional(),
  /** Language the app is set to (`de`, `en`, `de-AT`); stored as the base language, used for the text of platform pushes. */
  language: z
    .string()
    .trim()
    .max(20)
    .regex(/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/, "language must be a language tag such as de or en")
    .transform((v) => v.split(/[-_]/)[0]!.toLowerCase())
    .optional(),
});

const validationHook = (result: { success: boolean; error?: { issues: unknown } }) => {
  if (!result.success) throw new ValidationError("Invalid request", { details: result.error?.issues });
};

/** Maximum devices per account (`PUSH_TOKENS_MAX_PER_USER`, default 10). */
export function maxTokensPerUser(): number {
  const n = Number(process.env.PUSH_TOKENS_MAX_PER_USER ?? 10);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : 10;
}

const STALE_TOKEN_MS = 90 * 24 * 60 * 60 * 1000;

pushTokenRoutes.post("/", perUserLimit, zValidator("json", registerSchema, validationHook), async (c) => {
  const userId = c.get("user").id;
  const body = c.req.valid("json");
  const now = new Date();
  await db.transaction(async (tx) => {
    const [existing] = await tx.select({ userId: pushTokens.userId }).from(pushTokens).where(eq(pushTokens.token, body.token));
    if (!existing || existing.userId !== userId) {
      // Make room first: disabled and long-unseen tokens of this account are dead weight.
      await tx.delete(pushTokens).where(and(eq(pushTokens.userId, userId), or(lt(pushTokens.lastSeenAt, new Date(now.getTime() - STALE_TOKEN_MS)), lt(pushTokens.disabledAt, now))));
      const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(pushTokens).where(eq(pushTokens.userId, userId));
      if (n >= maxTokensPerUser()) throw new TooManyRequestsError("Too many devices are registered for push notifications on this account", { details: { limit: maxTokensPerUser() } });
    }
    await tx
      .insert(pushTokens)
      .values({ userId, token: body.token, platform: body.platform, appVersion: body.appVersion ?? null, language: body.language ?? null, lastSeenAt: now })
      .onConflictDoUpdate({ target: pushTokens.token, set: { userId, platform: body.platform, appVersion: body.appVersion ?? null, ...(body.language ? { language: body.language } : {}), lastSeenAt: now, disabledAt: null } });
  });
  c.header("Cache-Control", "private, no-store");
  return c.json({ data: { registered: true } });
});

/** Logout of a device. Only the caller's own token is removed; any other token is a silent no-op (no existence oracle). */
pushTokenRoutes.delete("/:token", async (c) => {
  await db.delete(pushTokens).where(and(eq(pushTokens.token, c.req.param("token")), eq(pushTokens.userId, c.get("user").id)));
  return c.body(null, 204);
});
