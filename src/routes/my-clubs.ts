import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";

import { member, organization } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { clubMembers } from "../db/schema/club-members.js";
import { resolveClubRoleTypes } from "../lib/club-access.js";
import { deletionsOf } from "../lib/club-deletion.js";
import { suspensionsOf } from "../lib/club-platform.js";
import { effectiveStatus, isLeftStatus, todayBerlin } from "../lib/member-lifecycle.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { sessionGuard, type SessionEnv } from "../middleware/session-guard.js";

/**
 * Session-only (no clubGuard -- the whole point is discovering which clubs
 * the caller belongs to before any clubId is known). Small, deliberate gap
 * closed here rather than in the original Technical Reference plan: a
 * client needs this to pick a clubId for every other club-scoped route.
 * Wave 1 has no "browse/join public clubs" directory, just this "what am I
 * already a member of" list -- joining a new one still goes through
 * POST /club-members/apply with a clubId the user already knows.
 */
export const myClubRoutes = new Hono<SessionEnv>();

myClubRoutes.use("*", rateLimit({ windowMs: 60_000, max: 60 }));
myClubRoutes.use("*", sessionGuard);

myClubRoutes.get("/", async (c) => {
  const currentUser = c.get("user");
  const today = todayBerlin();

  // Clubs the person has left (effective status ausgetreten/ausgeschlossen/verstorben) are no longer listed: access
  // ended with the exit (see clubGuard). A missing club_members row (should not happen) does not hide the club.
  const rows = await db
    .select({ membership: member, clubName: organization.name, clubSlug: organization.slug, status: clubMembers.status, leftAt: clubMembers.leftAt })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .leftJoin(clubMembers, eq(clubMembers.memberId, member.id))
    .where(eq(member.userId, currentUser.id))
    .orderBy(asc(member.createdAt), asc(member.id));

  const visible = rows.filter((r) => r.status === null || !isLeftStatus(effectiveStatus({ status: r.status, leftAt: r.leftAt }, today)));
  // Wave 15 B7: clients show the suspension hint before they call a club route (which would answer 403 CLUB_SUSPENDED).
  // `suspension` carries only the note meant for members (never the platform's internal reason).
  const suspensions = await suspensionsOf(visible.map((r) => r.membership.organizationId));
  // Wave 18 B2: the banner "This club will be deleted on <date>" (state and date only, no reason, no requester).
  const deletions = await deletionsOf(visible.map((r) => r.membership.organizationId));
  // Wave 17 B4: `slug` and `roleTypes` (the effective club roles, same resolution as `clubGuard`: implicit `mitglied`, no suspended
  // term roles) let the club switcher show the role and link the public page without another call per club.
  const roleTypes = await Promise.all(visible.map(async (r) => (await resolveClubRoleTypes(r.membership, r.membership.organizationId)) ?? []));
  const clubs = visible.map((r, i) => {
    const s = suspensions.get(r.membership.organizationId) ?? null;
    return {
      clubId: r.membership.organizationId,
      memberId: r.membership.id,
      clubName: r.clubName,
      slug: r.clubSlug ?? null,
      roleTypes: roleTypes[i]!,
      orgRole: r.membership.role,
      suspended: s !== null,
      suspension: s ? { since: s.since, note: s.note } : null,
      deletionScheduledFor: deletions.get(r.membership.organizationId)?.scheduledFor.toISOString() ?? null,
    };
  });

  return c.json({ data: clubs });
});
