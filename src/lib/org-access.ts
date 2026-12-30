import { and, eq } from "drizzle-orm";

import { invitation, member, organization } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import type { ClubDeletionRequestRow } from "../db/schema/club-deletion.js";
import { resolveClubRoleTypes } from "./club-access.js";
import { openDeletionOf } from "./club-deletion-state.js";
import { hasClubPermission } from "./club-permissions.js";

/**
 * Gate for Better Auth's organization plugin over HTTP (Wave 15 review, blocker 1). The plugin's own read endpoints
 * (`list-members`, `get-full-organization`, `list-invitations`, ...) return every member with name and e-mail to ANY member of
 * the organization -- including external guests (guardians, sponsors, service providers) -- and bypass `clubGuard` completely.
 * MyVerein clients never call them (members come from `/club-members` with its read scoping), so they are deny-by-default:
 * only the board (`members:write` in that club) may use them. The self-service paths below stay open for every signed-in user.
 * Server-side `auth.api.*` calls (no HTTP request) are not affected.
 */
export const ORG_SELF_SERVICE_PATHS: ReadonlySet<string> = new Set([
  "/organization/list",
  "/organization/set-active",
  "/organization/leave",
  "/organization/accept-invitation",
  "/organization/reject-invitation",
  "/organization/get-invitation",
  "/organization/list-user-invitations",
  "/organization/create",
]);

export function isGatedOrgPath(path: string): boolean {
  return path.startsWith("/organization/") && !ORG_SELF_SERVICE_PATHS.has(path);
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 && v.length <= 200 ? v : null);

type Input = Record<string, unknown> | undefined;

/**
 * EVERY organization a request names: ids and slugs of query and body, else the session's active organization. All of them, because
 * Better Auth prefers the slug over the id while a check of only one of the two could be pointed at another club.
 */
export async function targetOrganizationIds(query: Input, body: Input, activeOrganizationId: string | null | undefined): Promise<Array<string | null>> {
  const targets = new Set<string | null>();
  for (const id of [str(query?.organizationId), str(body?.organizationId)]) if (id) targets.add(id);
  for (const slug of [str(query?.organizationSlug), str(body?.organizationSlug)]) {
    if (!slug) continue;
    const [row] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, slug)).limit(1);
    targets.add(row?.id ?? null);
  }
  if (targets.size === 0) targets.add(activeOrganizationId ?? null);
  return [...targets];
}

/** POST endpoints that stay open in the grace period of a deletion: they bring nobody and nothing new into the club. */
const GRACE_ALLOWED: ReadonlySet<string> = new Set(["/organization/leave", "/organization/reject-invitation", "/organization/set-active", "/organization/has-permission"]);
/** Own lists of the account; they target no club. */
const ACCOUNT_LEVEL: ReadonlySet<string> = new Set(["/organization/list", "/organization/list-user-invitations", "/organization/create"]);
/** Endpoints that name an invitation instead of a club (`invitationId` in the body, `id` in the query). */
const BY_INVITATION: ReadonlySet<string> = new Set(["/organization/accept-invitation", "/organization/reject-invitation", "/organization/cancel-invitation", "/organization/get-invitation"]);

/**
 * Wave 18 review B4: the deletion state of a club applies to Better Auth's own endpoints as well (they bypass `deletionGate`). Returns
 * the open deletion request that forbids this call, or null. Grace period (`requested`, `on_hold`): reading stays open, writing is
 * closed except `GRACE_ALLOWED`. While `deleting`: everything is closed except leaving the club. The club of an invitation counts,
 * not only the one the request names.
 */
export async function orgDeletionBlock(input: { path: string; method: string; query: Input; body: Input; userId: string | null; activeOrganizationId: string | null | undefined }): Promise<ClubDeletionRequestRow | null> {
  const { path, query, body } = input;
  if (!path.startsWith("/organization/") || path === "/organization/leave" || ACCOUNT_LEVEL.has(path)) return null;
  const clubIds = new Set<string>();
  if (BY_INVITATION.has(path)) {
    for (const id of [str(body?.invitationId), str(query?.id)]) {
      if (!id) continue;
      const [row] = await db.select({ clubId: invitation.organizationId }).from(invitation).where(eq(invitation.id, id)).limit(1);
      if (row) clubIds.add(row.clubId);
    }
  } else {
    if (path === "/organization/set-active" && !str(body?.organizationId) && !str(body?.organizationSlug)) return null; // clearing the active club
    for (const id of await targetOrganizationIds(query, body, input.activeOrganizationId)) if (id) clubIds.add(id);
  }
  for (const clubId of clubIds) {
    const open = await openDeletionOf(clubId);
    if (!open) continue;
    if (open.status !== "deleting" && (input.method === "GET" || GRACE_ALLOWED.has(path))) continue;
    // A stranger learns nothing about the state of a club (Better Auth refuses the call itself).
    if (path === "/organization/set-active" && !(input.userId && (await db.query.member.findFirst({ where: and(eq(member.organizationId, clubId), eq(member.userId, input.userId)) })))) continue;
    return open;
  }
  return null;
}

/** True if `userId` holds `members:write` in the club (effective roles, like clubGuard). */
export async function mayUseOrgEndpoints(userId: string, clubId: string | null): Promise<boolean> {
  if (!clubId) return false;
  const membership = await db.query.member.findFirst({ where: and(eq(member.organizationId, clubId), eq(member.userId, userId)) });
  if (!membership || membership.role === "guest") return false;
  const roles = await resolveClubRoleTypes(membership, clubId);
  return roles !== null && hasClubPermission(roles, "members:write");
}
