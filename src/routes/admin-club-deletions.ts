import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";

import {
  cancelDeletionByPlatform,
  confirmProposal,
  deletionDetail,
  expediteDeletion,
  holdDeletion,
  listDeletions,
  proposeDeletion,
  rejectProposal,
  shapeProposal,
  unholdDeletion,
} from "../lib/club-deletion-admin.js";
import { NotFoundError, ValidationError } from "../lib/errors.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { adminGuard, type SessionEnv } from "../middleware/session-guard.js";

/**
 * Platform view of the club deletions (Wave 18 B7), mounted at `/admin/club-deletions`. Platform admins only (`adminGuard`, 401 for
 * everybody else, club owners included). Every action needs a reason and leaves an audit entry; the reasons live in
 * `club_deletion_events` / `club_deletion_proposals` (never in an audit payload, never sent to members).
 *
 *   GET  /                              open + recent requests (step, attempts, last error, `stuck`) and pending proposals
 *   GET  /:id                           one request with its platform events
 *   POST /:id/expedite                  run earlier with 48 hours notice (legal request), or restart a stuck run
 *   POST /:id/hold, /:id/unhold         stop / resume the countdown
 *   POST /:id/cancel                    cancel a request (the only way to stop a deletion the platform started)
 *   POST /                              propose the deletion of a club without its request (reason; needs a second admin)
 *   POST /proposals/:id/confirm         second admin confirms (not the proposer): creates the normal request
 *   POST /proposals/:id/reject          reject / withdraw a pending proposal
 */
export const adminClubDeletionRoutes = new Hono<SessionEnv>();

adminClubDeletionRoutes.use("*", rateLimit({ windowMs: 60_000, max: 30 }));
adminClubDeletionRoutes.use("*", adminGuard);

const hook = (r: { success: boolean; error?: { issues: unknown } }) => {
  if (!r.success) throw new ValidationError("Invalid request", { details: r.error?.issues });
};
const reasonBody = z.object({ reason: z.string().trim().min(10).max(1000) });
const proposeBody = z.object({ clubId: z.string().trim().min(1).max(100), reason: z.string().trim().min(10).max(1000) });
const idParam = (raw: string | undefined): string => {
  if (!raw || !z.uuid().safeParse(raw).success) throw new NotFoundError("Not found");
  return raw;
};
const noStore = (c: { header(name: string, value: string): void }) => c.header("Cache-Control", "private, no-store");

adminClubDeletionRoutes.get("/", async (c) => {
  noStore(c);
  return c.json({ data: await listDeletions() });
});

adminClubDeletionRoutes.post("/", zValidator("json", proposeBody, hook), async (c) => {
  const body = c.req.valid("json");
  const row = await proposeDeletion(body.clubId, c.get("user").id, body.reason);
  noStore(c);
  return c.json({ data: shapeProposal(row, { clubName: null, proposedByName: null }) }, 201);
});

adminClubDeletionRoutes.post("/proposals/:id/confirm", async (c) => {
  const { proposal, request } = await confirmProposal(idParam(c.req.param("id")), c.get("user").id);
  noStore(c);
  return c.json({ data: { proposal: shapeProposal(proposal, { clubName: null, proposedByName: null }), request: await deletionDetail(request.id) } });
});

adminClubDeletionRoutes.post("/proposals/:id/reject", async (c) => {
  const row = await rejectProposal(idParam(c.req.param("id")), c.get("user").id);
  noStore(c);
  return c.json({ data: shapeProposal(row, { clubName: null, proposedByName: null }) });
});

adminClubDeletionRoutes.get("/:id", async (c) => {
  noStore(c);
  return c.json({ data: await deletionDetail(idParam(c.req.param("id"))) });
});

adminClubDeletionRoutes.post("/:id/expedite", zValidator("json", reasonBody, hook), async (c) => {
  const id = idParam(c.req.param("id"));
  await expediteDeletion(id, c.get("user").id, c.req.valid("json").reason);
  noStore(c);
  return c.json({ data: await deletionDetail(id) }, 202);
});

adminClubDeletionRoutes.post("/:id/hold", zValidator("json", reasonBody, hook), async (c) => {
  const id = idParam(c.req.param("id"));
  await holdDeletion(id, c.get("user").id, c.req.valid("json").reason);
  noStore(c);
  return c.json({ data: await deletionDetail(id) });
});

adminClubDeletionRoutes.post("/:id/unhold", zValidator("json", reasonBody, hook), async (c) => {
  const id = idParam(c.req.param("id"));
  await unholdDeletion(id, c.get("user").id, c.req.valid("json").reason);
  noStore(c);
  return c.json({ data: await deletionDetail(id) });
});

adminClubDeletionRoutes.post("/:id/cancel", zValidator("json", reasonBody, hook), async (c) => {
  const id = idParam(c.req.param("id"));
  await cancelDeletionByPlatform(id, c.get("user").id, c.req.valid("json").reason);
  noStore(c);
  return c.json({ data: await deletionDetail(id) });
});
