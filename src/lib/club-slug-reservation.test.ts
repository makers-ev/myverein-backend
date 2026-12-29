import { randomUUID } from "node:crypto";

import { eq, inArray, like } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { auth } from "../auth/auth.js";
import { organization, user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { clubDeletionEvents, clubDeletionProposals, clubDeletionRequests, deletedClubs, slugReservations } from "../db/schema/club-deletion.js";
import { clubRegistrations } from "../db/schema/club-registrations.js";
import { adminClubRegistrationRoutes } from "../routes/admin-club-registrations.js";
import { installErrorHandler } from "../routes/forms-test-support.js";
import { deletionHash } from "./deletion-hash.js";
import { assertSlugNotReserved, isSlugReserved, slugHash, uniqueClubSlug } from "./club-slug.js";
import { ruleOf } from "./retention/rules.js";
import { clubDeletionLogOld } from "./retention/categories.js";

vi.mock("../lib/email.js", () => ({ sendEmail: async () => undefined }));

/**
 * Wave 18 B5: the slug of a deleted club stays reserved (decision D6): no new club, no new registration suggestion and no admin
 * override can take it; the retention category of the deletion log (decision D8, 6 years, metadata only).
 */

const suffix = randomUUID().slice(0, 8);
const slug = `gone-${suffix}`;
const DAY = 86_400_000;
const hashes: string[] = [];
const reserve = async (value: string, untilOffsetDays: number) => {
  hashes.push(slugHash(value));
  await db.insert(slugReservations).values({ slugHash: slugHash(value), until: new Date(Date.now() + untilOffsetDays * DAY) }).onConflictDoNothing();
};

describe("slug reservation (Wave 18 D6)", () => {
  const userIds: string[] = [];
  const clubIds: string[] = [];
  const regIds: string[] = [];

  beforeAll(async () => {
    await reserve(slug, 300);
    await reserve(`${slug}-2`, 300);
    await reserve(`old-${suffix}`, -1);
  });

  afterAll(async () => {
    await db.delete(slugReservations).where(inArray(slugReservations.slugHash, hashes));
    await db.delete(clubRegistrations).where(inArray(clubRegistrations.id, regIds));
    for (const id of clubIds) await db.delete(organization).where(eq(organization.id, id));
    for (const id of userIds) await db.delete(user).where(eq(user.id, id));
  });

  it("hashes the slug (SHA-256) and honours the end date", async () => {
    // Keyed: neither the plain SHA-256 of the slug (guessable from a copy of the table) nor stable under another key.
    const hash = slugHash("abc");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(slugHash("abc")).toBe(hash);
    expect(deletionHash("account", "abc")).not.toBe(hash);
    vi.stubEnv("DELETION_HASH_SECRET", "another-key-for-this-test-0123456789");
    expect(slugHash("abc")).not.toBe(hash);
    vi.unstubAllEnvs();
    expect(await isSlugReserved(db, slug)).toBe(true);
    expect(await isSlugReserved(db, `old-${suffix}`)).toBe(false); // past the end date: free again
    expect(await isSlugReserved(db, `never-${suffix}`)).toBe(false);
    await expect(assertSlugNotReserved(db, slug)).rejects.toMatchObject({ status: 409, details: { code: "slug_reserved" } });
    await expect(assertSlugNotReserved(db, `never-${suffix}`)).resolves.toBeUndefined();
  });

  it("the generated slug skips reserved ones, also after a collision suffix", async () => {
    expect(await uniqueClubSlug(db, slug)).toBe(`${slug}-3`);
    expect(await uniqueClubSlug(db, `old-${suffix}`)).toBe(`old-${suffix}`);
  });

  it("no club can be created under a reserved slug (the last line of defence of the Better Auth hook)", async () => {
    const owner = (await auth.api.createUser({ body: { email: `slug-${suffix}@example.com`, password: "test-password-123!", name: "Slug Owner" } })).user.id;
    userIds.push(owner);
    await expect(auth.api.createOrganization({ body: { name: "Wieder da", slug, userId: owner } })).rejects.toThrow(/reserved/i);
    expect(await db.query.organization.findFirst({ where: eq(organization.slug, slug) })).toBeUndefined();
    const ok = await auth.api.createOrganization({ body: { name: "Frei", slug: `free-${suffix}`, userId: owner } });
    clubIds.push(ok!.id);
    expect(ok!.slug).toBe(`free-${suffix}`);
  });

  it("the platform cannot approve a registration under a reserved slug either (explicit override: 409), a generated one skips it", async () => {
    const app = new Hono();
    app.route("/admin/club-registrations", adminClubRegistrationRoutes);
    installErrorHandler(app);
    const admin = (await auth.api.createUser({ body: { email: `slug-admin-${suffix}@example.com`, password: "test-password-123!", name: "Admin" } })).user.id;
    const applicant = (await auth.api.createUser({ body: { email: `slug-app-${suffix}@example.com`, password: "test-password-123!", name: "Applicant" } })).user.id;
    userIds.push(admin, applicant);
    await db.update(user).set({ role: "admin", emailVerified: true }).where(eq(user.id, admin));
    const signIn = await auth.api.signInEmail({ body: { email: `slug-admin-${suffix}@example.com`, password: "test-password-123!" }, asResponse: true });
    const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0]!;
    const [reg] = await db.insert(clubRegistrations).values({ userId: applicant, clubName: `Gone ${suffix}`, legalForm: "e_v", street: "Weg 1", postalCode: "12345", city: "Stadt", status: "pending", submittedAt: new Date(), slugSuggestion: slug }).returning();
    regIds.push(reg!.id);
    const post = (body: unknown) => app.request(`/admin/club-registrations/${reg!.id}/approve`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-forwarded-for": randomUUID() }, body: JSON.stringify(body) });
    const refused = await post({ slug });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { details: { code: string } } }).error.details.code).toBe("slug_reserved");
    const approved = await post({});
    expect(approved.status).toBe(200);
    const body = (await approved.json()) as { data: { club: { id: string; slug: string } } };
    clubIds.push(body.data.club.id);
    expect(body.data.club.slug).not.toBe(slug);
    expect(body.data.club.slug).not.toBe(`${slug}-2`);
  });
});

describe("retention category club_deletion_log (Wave 18 D8)", () => {
  const ctx = (days: number, dryRun: boolean) => ({ clubId: null, days, now: new Date(), dryRun });
  const requestIds: string[] = [];

  async function logged(executedDaysAgo: number, status: "deleted" | "cancelled" = "deleted") {
    const when = new Date(Date.now() - executedDaysAgo * DAY);
    const [req] = await db
      .insert(clubDeletionRequests)
      .values({ clubId: `retention-${randomUUID()}`, status, scheduledFor: when, requestedAt: when, executedAt: status === "deleted" ? when : null, cancelledAt: status === "cancelled" ? when : null })
      .returning();
    requestIds.push(req!.id);
    if (status === "deleted") await db.insert(deletedClubs).values({ slugHash: slugHash(`x-${req!.id}`), requestId: req!.id, deletedAt: when, memberCount: 3, fileCount: 2 });
    await db.insert(clubDeletionEvents).values({ requestId: req!.id, action: "hold", reason: "interne Begründung" });
    return req!.id;
  }
  const exists = async (id: string) => (await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, id))).length === 1;

  afterAll(async () => {
    await db.delete(deletedClubs).where(inArray(deletedClubs.requestId, requestIds));
    await db.delete(clubDeletionRequests).where(inArray(clubDeletionRequests.id, requestIds));
    await db.delete(clubDeletionProposals).where(like(clubDeletionProposals.reason, `retention ${suffix}%`));
    await closeDatabase();
  });

  it("is a platform rule with 6 years as default and a floor of 5 years", () => {
    expect(ruleOf("club_deletion_log")).toMatchObject({ scope: "platform", defaultDays: 2191, minDays: 1825 });
  });

  it("counts in the dry run, deletes the log after the period only, keeps younger ones and takes expired reservations with it", async () => {
    const old = await logged(2300);
    const oldCancelled = await logged(2300, "cancelled");
    const young = await logged(400);
    const youngCancelled = await logged(10, "cancelled");
    await db.insert(clubDeletionProposals).values({ clubId: `retention-p-${suffix}`, reason: `retention ${suffix} old`, status: "rejected", createdAt: new Date(Date.now() - 2300 * DAY), expiresAt: new Date(Date.now() - 2299 * DAY) });
    await db.insert(clubDeletionProposals).values({ clubId: `retention-q-${suffix}`, reason: `retention ${suffix} pending`, status: "pending", createdAt: new Date(Date.now() - 2300 * DAY), expiresAt: new Date(Date.now() - 2299 * DAY) });
    await reserve(`expired-${suffix}`, -5);
    await reserve(`live-${suffix}`, 100);

    const dry = await clubDeletionLogOld(ctx(2191, true));
    expect(dry.affected).toBe(0);
    expect(dry.scanned).toBeGreaterThanOrEqual(4); // two requests, one proposal, one reservation (other rows of the test database may add)
    expect(await exists(old)).toBe(true);

    const real = await clubDeletionLogOld(ctx(2191, false));
    expect(real.affected).toBeGreaterThanOrEqual(4);
    expect(await exists(old)).toBe(false);
    expect(await exists(oldCancelled)).toBe(false);
    expect(await exists(young)).toBe(true);
    expect(await exists(youngCancelled)).toBe(true);
    expect(await db.select().from(deletedClubs).where(eq(deletedClubs.requestId, old))).toHaveLength(0);
    expect(await db.select().from(deletedClubs).where(eq(deletedClubs.requestId, young))).toHaveLength(1);
    expect(await db.select().from(clubDeletionEvents).where(eq(clubDeletionEvents.requestId, old))).toHaveLength(0); // cascades with the request
    const proposals = await db.select().from(clubDeletionProposals).where(like(clubDeletionProposals.reason, `retention ${suffix}%`));
    expect(proposals.map((p) => p.status)).toEqual(["pending"]); // a pending proposal is not log yet
    expect(await db.select().from(slugReservations).where(eq(slugReservations.slugHash, slugHash(`expired-${suffix}`)))).toHaveLength(0);
    expect(await isSlugReserved(db, `live-${suffix}`)).toBe(true); // the live reservation stays
  });
});
