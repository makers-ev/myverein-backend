import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { auth } from "../auth/auth.js";
import { invitation, member, organization, session, user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { clubDeletionRequests } from "../db/schema/club-deletion.js";
import { requestClubDeletion } from "../lib/club-deletion.js";
import { dropDeletion, patchRequest } from "../lib/club-deletion-test-support.js";
import { createClub, dropClubs, signUpAndVerify, type Account } from "./forms-test-support.js";

vi.mock("../lib/email.js", () => ({ sendEmail: async () => undefined }));

/**
 * Wave 18 review B4: Better Auth's own `/api/auth/organization/*` endpoints bypass `clubGuard` and its deletion gate. Matrix over the
 * endpoints and the states (no deletion, grace period, on hold, running), called by the owner of the club through the real handler.
 */

const suffix = Date.now();
const ORIGIN = process.env.WEB_ORIGIN ?? "http://localhost:3001";

describe("Better Auth organization endpoints of a club that is deleted", () => {
  let club: Awaited<ReturnType<typeof createClub>>;
  let other: Awaited<ReturnType<typeof createClub>>;
  let invitee: Account;
  let stranger: Account;
  let requestId = "";
  let memberId = "";

  const send = (who: Account, method: string, path: string, body?: unknown) =>
    auth.handler(
      new Request(`http://localhost:3000/api/auth/organization/${path}`, { method, headers: { cookie: who.cookie, origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": randomUUID() }, body: body === undefined ? undefined : JSON.stringify(body) }),
    );
  const outcome = async (res: Response) => ({ status: res.status, code: ((await res.json().catch(() => null)) as { code?: string } | null)?.code ?? null });
  const invite = async (clubId: string, email: string, inviterId: string) => {
    const id = `inv-${randomUUID()}`;
    await db.insert(invitation).values({ id, organizationId: clubId, email, role: "member", status: "pending", expiresAt: new Date(Date.now() + 86_400_000), inviterId });
    return id;
  };

  beforeAll(async () => {
    club = await createClub("delba", suffix, { plain: null, leaver: null });
    other = await createClub("delba-other", suffix);
    invitee = await signUpAndVerify(`delba-invitee-${suffix}@example.com`, "Eingeladene");
    stranger = await signUpAndVerify(`delba-stranger-${suffix}@example.com`, "Fremder");
    memberId = (await db.query.member.findFirst({ where: and(eq(member.organizationId, club.clubId), eq(member.userId, club.members.plain!.userId)) }))!.id;
    // The founder also belongs to a second club without a deletion.
    await auth.api.addMember({ body: { userId: club.founder.userId, organizationId: other.clubId, role: "admin" } });
    requestId = (await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: null })).id;
    await patchRequest(requestId, { status: "cancelled" });
  }, 60_000);

  afterAll(async () => {
    await dropDeletion(requestId);
    await dropClubs([club.clubId, other.clubId], [...club.userIds, ...other.userIds, invitee.userId, stranger.userId]);
    await closeDatabase();
  });

  const writes = (): Array<[string, unknown]> => [
    ["invite-member", { organizationId: club.clubId, email: `new-${randomUUID()}@example.com`, role: "member" }],
    ["update-member-role", { organizationId: club.clubId, memberId, role: "member" }],
    ["update", { organizationId: club.clubId, data: { name: `Forms delba ${suffix}` } }],
  ];
  const reads = (): string[] => [
    `get-full-organization?organizationId=${club.clubId}`,
    `get-full-organization?organizationSlug=${club.slug}`,
    `list-members?organizationId=${club.clubId}`,
    `list-members?organizationSlug=${club.slug}`,
    `list-invitations?organizationId=${club.clubId}`,
    `get-organization?organizationId=${club.clubId}`,
  ];

  it("works normally for the board without a deletion (the matrix below proves something)", async () => {
    for (const [path, body] of writes()) expect((await outcome(await send(club.founder, "POST", path, body))).status, path).toBe(200);
    for (const path of reads()) expect((await outcome(await send(club.founder, "GET", path))).status, path).toBe(200);
  });

  it.each(["requested", "on_hold"] as const)("grace period (%s): writing is closed, reading stays open, leaving stays possible", async (status) => {
    await patchRequest(requestId, { status });
    const pending = { status: 403, code: "CLUB_DELETION_PENDING" };
    for (const [path, body] of [...writes(), ["remove-member", { organizationId: club.clubId, memberIdOrEmail: memberId }] as [string, unknown]]) expect(await outcome(await send(club.founder, "POST", path, body)), path).toEqual(pending);
    expect(await db.query.member.findFirst({ where: eq(member.id, memberId) })).toBeTruthy();
    for (const path of reads()) expect((await outcome(await send(club.founder, "GET", path))).status, path).toBe(200);
    // Without a club in the request the active club of the session counts; naming a second club does not help.
    await db.update(session).set({ activeOrganizationId: club.clubId }).where(eq(session.userId, club.founder.userId));
    expect(await outcome(await send(club.founder, "POST", "invite-member", { email: `new-${randomUUID()}@example.com`, role: "member" }))).toEqual(pending);

    // An invitation to this club cannot be accepted (its club counts, the request names none); declining is fine.
    const email = `delba-invitee-${suffix}@example.com`;
    const accept = await invite(club.clubId, email, club.founder.userId);
    expect(await outcome(await send(invitee, "POST", "accept-invitation", { invitationId: accept }))).toEqual(pending);
    expect(await db.query.member.findFirst({ where: and(eq(member.organizationId, club.clubId), eq(member.userId, invitee.userId)) })).toBeUndefined();
    expect((await outcome(await send(invitee, "POST", "reject-invitation", { invitationId: accept }))).status).toBe(200);
    // The other club is not affected.
    expect((await outcome(await send(club.founder, "GET", `list-members?organizationId=${other.clubId}`))).code).not.toBe("CLUB_DELETION_PENDING");
    expect((await outcome(await send(club.founder, "POST", "set-active", { organizationId: club.clubId }))).status).toBe(200);
  });

  it("while deleting: no reads (names, addresses), no writes, no activation; only leaving works", async () => {
    await patchRequest(requestId, { status: "deleting" });
    const pending = { status: 403, code: "CLUB_DELETION_PENDING" };
    for (const path of reads()) {
      const res = await send(club.founder, "GET", path);
      const text = await res.clone().text();
      expect(await outcome(res), path).toEqual(pending);
      expect(text, path).not.toContain("@example.com");
    }
    await db.update(session).set({ activeOrganizationId: club.clubId }).where(eq(session.userId, club.founder.userId));
    for (const path of ["get-full-organization", "list-members", "get-active-member", "list-invitations"]) expect(await outcome(await send(club.founder, "GET", path)), path).toEqual(pending);
    for (const [path, body] of writes()) expect(await outcome(await send(club.founder, "POST", path, body)), path).toEqual(pending);
    expect(await outcome(await send(club.founder, "POST", "set-active", { organizationId: club.clubId }))).toEqual(pending);
    expect(await outcome(await send(club.founder, "POST", "set-active", { organizationSlug: club.slug }))).toEqual(pending);
    const open = await invite(club.clubId, `delba-invitee-${suffix}@example.com`, club.founder.userId);
    expect(await outcome(await send(invitee, "GET", `get-invitation?id=${open}`))).toEqual(pending);
    expect(await outcome(await send(invitee, "POST", "accept-invitation", { invitationId: open }))).toEqual(pending);
    // A second club in the request does not hide the first one (Better Auth would use the slug).
    expect((await outcome(await send(club.founder, "GET", `get-full-organization?organizationId=${other.clubId}&organizationSlug=${club.slug}`))).status).toBe(403);
    // Strangers learn nothing about the state, the account can clear its active club, and members can leave.
    expect((await outcome(await send(stranger, "POST", "set-active", { organizationId: club.clubId }))).code).not.toBe("CLUB_DELETION_PENDING");
    expect((await outcome(await send(stranger, "GET", `list-members?organizationId=${club.clubId}`))).code).not.toBe("CLUB_DELETION_PENDING");
    expect((await outcome(await send(club.founder, "POST", "set-active", { organizationId: null }))).status).toBe(200);
    expect((await outcome(await send(club.members.leaver!, "POST", "leave", { organizationId: club.clubId }))).status).toBe(200);
  });

  it("nobody joins through the server API either (last line of defence)", async () => {
    await patchRequest(requestId, { status: "requested" });
    await expect(auth.api.addMember({ body: { userId: invitee.userId, organizationId: club.clubId, role: "member" } })).rejects.toMatchObject({ body: { code: "CLUB_DELETION_PENDING" } });
    await db.update(clubDeletionRequests).set({ status: "cancelled" }).where(eq(clubDeletionRequests.id, requestId));
    expect(await auth.api.addMember({ body: { userId: invitee.userId, organizationId: club.clubId, role: "member" } })).toBeTruthy();
    expect((await db.select().from(organization).where(eq(organization.id, club.clubId))).length + (await db.select().from(user).where(eq(user.id, invitee.userId))).length).toBe(2);
  });
});
