import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";

import { db } from "../db/client.js";
import { archiveExportOf, latestArchiveExport, requestArchiveExport, shapeArchiveExport } from "../lib/club-archive.js";
import { assertConfirmName, assertOwner, cancelClubDeletion, openDeletionOf, previewDeletion, requestClubDeletion, shapeDeletionStatus, verifyFreshAuth } from "../lib/club-deletion.js";
import { hasClubPermission } from "../lib/club-permissions.js";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../lib/errors.js";
import { findMediaByKey, streamSensitiveMedia } from "../lib/media.js";
import { isOwnerRole } from "../lib/member-protection.js";
import { cleanText } from "../lib/text-policy.js";
import { clubGuard, type ClubEnv } from "../middleware/club-guard.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { sessionGuard } from "../middleware/session-guard.js";

/**
 * Deleting a club at MyVerein and the club archive (Wave 18 B2, B3). Deny-by-default: asking for, previewing and cancelling the
 * deletion is the club OWNER only (`organization` role `owner`), the status is readable by every member. The grace period lock
 * (`CLUB_DELETION_PENDING`) lives in `middleware/deletion-gate.ts`; the deletion job itself is a later package.
 *
 *   GET    /clubs/:clubId/deletion                           state + date (all members)
 *   POST   /clubs/:clubId/deletion/preview                   what would be deleted + open matters (owner, read-only)
 *   POST   /clubs/:clubId/deletion                           request (owner, fresh password / 2FA + club name)
 *   DELETE /clubs/:clubId/deletion                           cancel (owner)
 *   POST   /clubs/:clubId/archive-export                     start the ZIP build (owner, or privacy:manage + members:read_sensitive)
 *   GET    /clubs/:clubId/archive-export                     latest archive: status + download path
 *   GET    /clubs/:clubId/archive-export/:id/download        authenticated, audited stream of the ZIP (never a signed URL)
 */
export const clubDeletionRoutes = new Hono<ClubEnv>();

const perIp = rateLimit({ windowMs: 60_000, max: 120 });
const perUser = (name: string, windowMs: number, max: number) => rateLimit({ windowMs, max, key: (c) => `${name}:${c.get("user").id}` });

for (const pattern of ["/:clubId/deletion/*", "/:clubId/archive-export/*"]) {
  clubDeletionRoutes.use(pattern, perIp);
  clubDeletionRoutes.use(pattern, sessionGuard);
  clubDeletionRoutes.use(pattern, clubGuard);
}

const requireOwner = createMiddleware<ClubEnv>(async (c, next) => {
  assertOwner(c.get("membership").role);
  await next();
});

const invalid = (result: { success: boolean; error?: { issues: unknown } }) => {
  if (!result.success) throw new ValidationError("Invalid request body", { details: result.error?.issues });
};

/** The owner, or the privacy officer who may also export sensitive member data (decision D7). */
function assertMayExportArchive(c: { get(key: "membership"): { role: string }; get(key: "clubRoleTypes"): string[] }): void {
  const { role } = c.get("membership");
  if (isOwnerRole(role)) return;
  if (role !== "guest" && hasClubPermission(c.get("clubRoleTypes"), "privacy:manage") && hasClubPermission(c.get("clubRoleTypes"), "members:read_sensitive")) return;
  throw new ForbiddenError("Only the club owner or the privacy officer may export the club archive", { details: { code: "archive_forbidden" } });
}

// --- deletion ----------------------------------------------------------------------------------------------------------

clubDeletionRoutes.get("/:clubId/deletion", perUser("club-deletion-status", 60_000, 60), async (c) => {
  c.header("Cache-Control", "private, no-store");
  return c.json({ data: shapeDeletionStatus(await openDeletionOf(c.get("clubId"))) });
});

clubDeletionRoutes.post("/:clubId/deletion/preview", requireOwner, perUser("club-deletion-preview", 60_000, 20), async (c) => {
  c.header("Cache-Control", "private, no-store");
  return c.json({ data: await previewDeletion(c.get("clubId")) });
});

const requestSchema = z.object({
  confirmName: z.string().trim().min(1).max(200),
  password: z.string().min(1).max(500).optional(),
  twoFactorCode: z.string().trim().min(1).max(20).optional(),
  reason: cleanText(z.string().trim().max(500), true).optional(),
});

/** Attempts per user and 10 minutes for the request (`CLUB_DELETION_RATE_LIMIT`, default 5): a wrong password counts, so a hijacked session cannot guess. */
const requestAttempts = (): number => {
  const n = Number(process.env.CLUB_DELETION_RATE_LIMIT);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 5;
};

clubDeletionRoutes.post("/:clubId/deletion", requireOwner, perUser("club-deletion-request", 10 * 60_000, requestAttempts()), zValidator("json", requestSchema, invalid), async (c) => {
  const clubId = c.get("clubId");
  const body = c.req.valid("json");
  // A platform admin who acts as the owner must use the platform's way (four eyes, notice), not the owner's.
  if (c.get("session").impersonatedBy) throw new ForbiddenError("Not possible while acting as another user", { details: { code: "impersonation_not_allowed" } });
  if (await openDeletionOf(clubId)) throw new ConflictError("A deletion is already requested for this club", { details: { code: "deletion_already_requested" } });
  // Name first (cheap, no secret involved), then the fresh proof of identity.
  await assertConfirmName(clubId, body.confirmName);
  await verifyFreshAuth(c, c.get("user").id, { password: body.password, twoFactorCode: body.twoFactorCode });
  const row = await requestClubDeletion({ clubId, userId: c.get("user").id, reason: body.reason && body.reason.length > 0 ? body.reason : null });
  c.header("Cache-Control", "private, no-store");
  return c.json({ data: shapeDeletionStatus(row) }, 201);
});

clubDeletionRoutes.delete("/:clubId/deletion", requireOwner, perUser("club-deletion-cancel", 60_000, 10), async (c) => {
  await cancelClubDeletion({ clubId: c.get("clubId"), userId: c.get("user").id });
  c.header("Cache-Control", "private, no-store");
  return c.json({ data: shapeDeletionStatus(null) });
});

// --- archive -----------------------------------------------------------------------------------------------------------

clubDeletionRoutes.post("/:clubId/archive-export", perUser("club-archive-request", 10 * 60_000, 3), async (c) => {
  assertMayExportArchive(c);
  const row = await requestArchiveExport({ clubId: c.get("clubId"), userId: c.get("user").id });
  c.header("Cache-Control", "private, no-store");
  return c.json({ data: shapeArchiveExport(row) }, 202);
});

clubDeletionRoutes.get("/:clubId/archive-export", perUser("club-archive-status", 60_000, 60), async (c) => {
  assertMayExportArchive(c);
  const row = await latestArchiveExport(c.get("clubId"));
  c.header("Cache-Control", "private, no-store");
  return c.json({ data: row ? shapeArchiveExport(row) : null });
});

clubDeletionRoutes.get("/:clubId/archive-export/:id/download", perUser("club-archive-download", 10 * 60_000, 10), async (c) => {
  assertMayExportArchive(c);
  const id = c.req.param("id");
  if (!z.uuid().safeParse(id).success) throw new NotFoundError("Archive not found");
  const exportRow = await archiveExportOf(c.get("clubId"), id);
  if (exportRow.status === "queued" || exportRow.status === "running") throw new ConflictError("The archive is still being prepared", { details: { code: "archive_not_ready" } });
  if (exportRow.status !== "ready" || !exportRow.storageKey || !exportRow.expiresAt || exportRow.expiresAt.getTime() <= Date.now()) throw new NotFoundError("Archive not found");
  const media = await findMediaByKey(exportRow.storageKey, db);
  if (!media || media.clubId !== c.get("clubId")) throw new NotFoundError("Archive not found");
  // Sensitive stream: audit entry first (fail closed), `Cache-Control: private, no-store`, `attachment`.
  return streamSensitiveMedia(c, media, { accessedBy: c.get("user").id, subjectId: exportRow.id, reason: "club_archive" });
});
