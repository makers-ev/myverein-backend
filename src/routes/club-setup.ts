import { zValidator } from "@hono/zod-validator";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

import { db } from "../db/client.js";
import { clubSettings } from "../db/schema/club-settings.js";
import { writeAudit } from "../lib/audit.js";
import { ACKABLE_SETUP_KEYS, CLUB_SETUP_KEYS, canEditSetupStep, loadSetupView, type ClubSetupKey } from "../lib/club-setup.js";
import { hasClubPermission } from "../lib/club-permissions.js";
import { ForbiddenError, ValidationError } from "../lib/errors.js";
import { clubGuard, type ClubEnv } from "../middleware/club-guard.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { sessionGuard } from "../middleware/session-guard.js";

/**
 * `GET|PATCH /clubs/:clubId/setup` (Wave 17): progress of the club setup ("Erste Schritte") and its three switches
 * (hide the checklist, "Habe ich geprueft", intro seen). Both need `club_info:write` and a non-guest account; a
 * non-member gets 404 from `clubGuard`. The response holds only booleans and states, never club content.
 */
export const clubSetupRoutes = new Hono<ClubEnv>();

clubSetupRoutes.use("/:clubId/setup/*", rateLimit({ windowMs: 60_000, max: 120 }));
clubSetupRoutes.use("/:clubId/setup/*", sessionGuard);
clubSetupRoutes.use("/:clubId/setup/*", clubGuard);
// Per user (after sessionGuard), on top of the per-IP limit, so a shared NAT does not throttle a whole club.
const perUser = (bucket: string, max: number) => rateLimit({ windowMs: 60_000, max, key: (c) => `${bucket}:${c.get("user")?.id ?? "anonymous"}` });
clubSetupRoutes.get("/:clubId/setup", perUser("club-setup-read", 60));
clubSetupRoutes.patch("/:clubId/setup", perUser("club-setup-write", 30));

function requireSetupAccess(c: { get(k: "membership"): { role: string }; get(k: "clubRoleTypes"): string[] }): void {
  if (c.get("membership").role === "guest" || !hasClubPermission(c.get("clubRoleTypes"), "club_info:write")) throw new ForbiddenError("Missing club_info:write permission");
}

const patchSchema = z
  .object({
    dismissed: z.boolean().optional(),
    acknowledge: z.array(z.enum(CLUB_SETUP_KEYS)).max(CLUB_SETUP_KEYS.length).optional(),
    unacknowledge: z.array(z.enum(CLUB_SETUP_KEYS)).max(CLUB_SETUP_KEYS.length).optional(),
    // Only `true` has an effect (the intro was seen); `false` is accepted and ignored, the flag cannot be raised again.
    introSeen: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: "At least one field is required" });

clubSetupRoutes.get("/:clubId/setup", async (c) => {
  requireSetupAccess(c);
  c.header("Cache-Control", "private, no-store");
  return c.json({ data: await loadSetupView(c.get("clubId"), c.get("clubRoleTypes")) });
});

clubSetupRoutes.patch(
  "/:clubId/setup",
  // Rights before the body is looked at: a caller without club_info:write gets 403, never a 422 that reveals the schema.
  async (c, next) => {
    requireSetupAccess(c);
    await next();
  },
  zValidator("json", patchSchema, (result) => {
    if (!result.success) throw new ValidationError("Invalid request body", { details: result.error.issues });
  }),
  async (c) => {
    requireSetupAccess(c);
    const clubId = c.get("clubId");
    const roleTypes = c.get("clubRoleTypes");
    const body = c.req.valid("json");
    const add = [...new Set(body.acknowledge ?? [])];
    const remove = [...new Set(body.unacknowledge ?? [])];
    if (add.some((k) => remove.includes(k))) throw new ValidationError("A step cannot be acknowledged and unacknowledged at once", { details: { code: "conflicting_keys" } });

    // Only steps that cannot be measured from data can be confirmed by hand (one line so the error-code scan finds it).
    const notAckable = [...add, ...remove].filter((k) => !ACKABLE_SETUP_KEYS.includes(k));
    if (notAckable.length > 0) throw new ValidationError("These steps cannot be acknowledged", { details: { code: "not_ackable", keys: notAckable } });
    // No privilege escalation: confirming a step is a statement about its target, so it needs the right to edit that target.
    for (const key of [...add, ...remove]) if (!canEditSetupStep(key, roleTypes)) throw new ForbiddenError(`Missing the permission to edit the step ${key}`);

    await db.transaction(async (tx) => {
      // Lock the row (or create it) so two parallel patches merge one after the other instead of overwriting each other.
      await tx.insert(clubSettings).values({ clubId }).onConflictDoNothing();
      const [locked] = await tx
        .select({ acknowledged: clubSettings.setupAcknowledged, dismissedAt: clubSettings.setupDismissedAt, introPending: clubSettings.setupIntroPending })
        .from(clubSettings)
        .where(eq(clubSettings.clubId, clubId))
        .for("update");

      const stored = (locked?.acknowledged ?? []).filter((k) => ACKABLE_SETUP_KEYS.includes(k));
      const current = new Set<string>(stored);
      for (const key of add) current.add(key);
      for (const key of remove) current.delete(key);
      const acknowledged = CLUB_SETUP_KEYS.filter((k) => current.has(k));

      const before = new Set(stored);
      const added = acknowledged.filter((k) => !before.has(k));
      const removed = stored.filter((k) => !current.has(k)).sort() as ClubSetupKey[];
      const changed: string[] = [];
      const set: Partial<typeof clubSettings.$inferInsert> = {};
      if (JSON.stringify(acknowledged) !== JSON.stringify(CLUB_SETUP_KEYS.filter((k) => stored.includes(k)))) {
        set.setupAcknowledged = acknowledged;
        changed.push("acknowledged");
      }
      if (body.dismissed !== undefined && body.dismissed !== (locked?.dismissedAt != null)) {
        set.setupDismissedAt = body.dismissed ? new Date() : null;
        changed.push("dismissed");
      }
      if (body.introSeen === true && locked?.introPending) {
        set.setupIntroPending = false;
        changed.push("introSeen");
      }
      if (changed.length === 0) return;
      await tx.update(clubSettings).set({ ...set, updatedAt: new Date() }).where(eq(clubSettings.clubId, clubId));
      await writeAudit(tx, {
        eventType: "club_setup.update",
        subjectId: clubId,
        payload: { clubId, changedBy: c.get("membership").id, changedFields: changed, acknowledged: added, unacknowledged: removed },
      });
    });

    c.header("Cache-Control", "private, no-store");
    return c.json({ data: await loadSetupView(clubId, roleTypes) });
  },
);
