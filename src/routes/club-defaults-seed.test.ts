import { randomUUID } from "node:crypto";

import { and, count, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { auth } from "../auth/auth.js";
import { organization, user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { memberCategories } from "../db/schema/club-members.js";
import { clubRegistrations, type ClubRegistrationRow } from "../db/schema/club-registrations.js";
import { clubSettings } from "../db/schema/club-settings.js";
import { forms, formVersions } from "../db/schema/forms.js";
import { registrationDefaults, seedClubDefaults } from "../lib/club-defaults.js";
import { toAppError } from "../lib/errors.js";
import { adminClubRegistrationRoutes } from "./admin-club-registrations.js";
import { clubSetupRoutes } from "./club-setup.js";

// Mail is best effort; nothing may be sent from a test.
vi.mock("../lib/email.js", () => ({ sendEmail: vi.fn(async () => Promise.reject(new Error("smtp down"))) }));

/** Wave 17 B3: seedClubDefaults on approval (D10: letterhead, register and controller from the application; no contact, no representatives). */
const app = new Hono();
app.route("/admin/club-registrations", adminClubRegistrationRoutes);
app.route("/clubs", clubSetupRoutes);
app.onError((err, c) => {
  const appError = toAppError(err);
  return c.json(appError.toJSON(), appError.status as 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503);
});

const suffix = Date.now();
type Actor = { userId: string; cookie: string };
const userIds: string[] = [];

async function signUp(label: string, role: "user" | "admin" = "user"): Promise<Actor> {
  const email = `seed-${label}-${suffix}@example.com`;
  const { user: created } = await auth.api.createUser({ body: { email, password: "test-password-123!", name: `Seed ${label}` } });
  await db.update(user).set({ emailVerified: true, role }).where(eq(user.id, created.id));
  const signIn = await auth.api.signInEmail({ body: { email, password: "test-password-123!" }, asResponse: true });
  userIds.push(created.id);
  return { userId: created.id, cookie: (signIn.headers.get("set-cookie") ?? "").split(";")[0]! };
}

const call = (who: Actor, url: string, init: { method?: string; body?: unknown } = {}) =>
  app.request(url, {
    method: init.method ?? "GET",
    headers: { cookie: who.cookie, "content-type": "application/json", "x-forwarded-for": randomUUID() },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

let admin: Actor;
beforeAll(async () => {
  admin = await signUp("admin", "admin");
}, 30_000);

afterAll(async () => {
  const regs = await db.select().from(clubRegistrations).where(inArray(clubRegistrations.userId, userIds));
  const orgIds = regs.map((r) => r.clubId).filter((id): id is string => !!id);
  if (orgIds.length > 0) await db.delete(organization).where(inArray(organization.id, orgIds));
  for (const id of userIds) await db.delete(user).where(eq(user.id, id));
  await closeDatabase();
});

async function approved(label: string, over: Partial<typeof clubRegistrations.$inferInsert> = {}) {
  const founder = await signUp(label);
  const [reg] = await db
    .insert(clubRegistrations)
    .values({ userId: founder.userId, clubName: `Seed Verein ${label} ${suffix}`, legalForm: "e_v", registerCourt: "Amtsgericht Hanau", registerNumber: `VR ${suffix}${label.length}${label.charCodeAt(0)}`, street: "Hauptstr. 1", postalCode: "63619", city: "Bad Orb", status: "pending", claimedRole: "vorsitz", submittedAt: new Date(), ...over })
    .returning();
  const res = await call(admin, `/admin/club-registrations/${reg!.id}/approve`, { method: "POST", body: {} });
  expect(res.status).toBe(200);
  const { club } = ((await res.json()) as { data: { club: { id: string; name: string } } }).data;
  return { founder, reg: reg!, clubId: club.id, clubName: club.name };
}

describe("registrationDefaults (pure)", () => {
  const base = { clubName: " Muster e. V. ", legalForm: "e_v", registerCourt: "Amtsgericht Hanau", registerNumber: "VR 12", street: "Weg 1", postalCode: "63619", city: "Bad Orb" };
  it("builds address, register line and controller; no register line without e. V. or without both values", () => {
    expect(registrationDefaults(base)).toEqual({
      letterheadAddress: "Weg 1, 63619 Bad Orb",
      letterheadRegister: "Amtsgericht Hanau, VR 12",
      privacyController: "Muster e. V., Weg 1, 63619 Bad Orb",
    });
    expect(registrationDefaults({ ...base, legalForm: "nicht_eingetragen" }).letterheadRegister).toBeNull();
    expect(registrationDefaults({ ...base, legalForm: "sonstige" }).letterheadRegister).toBeNull();
    expect(registrationDefaults({ ...base, registerNumber: null }).letterheadRegister).toBeNull();
    expect(registrationDefaults({ ...base, registerCourt: " " }).letterheadRegister).toBeNull();
  });
});

describe("approval seeds the club defaults", () => {
  it("creates categories, the standard forms with the exit form, letterhead, register and controller (no sender, no signature)", async () => {
    const { clubId, clubName } = await approved("full");
    const settings = (await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, clubId) }))!;
    expect(settings).toMatchObject({
      letterheadAddress: "Hauptstr. 1, 63619 Bad Orb",
      letterheadRegister: expect.stringMatching(/^Amtsgericht Hanau, VR \d+$/),
      privacyController: `${clubName}, Hauptstr. 1, 63619 Bad Orb`,
      setupIntroPending: true,
      setupDismissedAt: null,
      setupAcknowledged: [],
    });
    // D10: no contact, no representatives, no logo, nothing else.
    expect(settings.senderName).toBeNull();
    expect(settings.signature).toBeNull();
    expect(settings.privacyContact).toBeNull();
    expect(settings.letterheadRepresentatives).toBeNull();
    expect(settings.letterheadContact).toBeNull();
    expect(settings.letterheadFooter).toBeNull();
    expect(settings.brandLogoKey).toBeNull();
    expect(settings.replyTo).toBeNull();

    expect((await db.select({ n: count() }).from(memberCategories).where(eq(memberCategories.clubId, clubId)))[0]!.n).toBe(5);
    const purposes = (await db.select({ purpose: forms.purpose }).from(forms).where(eq(forms.clubId, clubId))).map((f) => f.purpose).sort();
    expect(purposes).toEqual(["aufnahme", "austritt"]);
    const [exit] = await db.select({ status: formVersions.status, version: formVersions.version }).from(forms).innerJoin(formVersions, eq(formVersions.formId, forms.id)).where(and(eq(forms.clubId, clubId), eq(forms.purpose, "austritt")));
    expect(exit).toEqual({ status: "published", version: 1 });
  });

  it("leaves out the register line for a club that is not registered", async () => {
    const { clubId } = await approved("unreg", { legalForm: "nicht_eingetragen", registerCourt: null, registerNumber: null });
    const settings = (await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, clubId) }))!;
    expect(settings.letterheadRegister).toBeNull();
    expect(settings.letterheadAddress).toBe("Hauptstr. 1, 63619 Bad Orb");
  });

  it("shows the seeded values as 'Standard aktiv' in the setup of the founder, with the intro pending", async () => {
    const { founder, clubId } = await approved("view");
    const res = await call(founder, `/clubs/${clubId}/setup`);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { steps: Array<{ key: string; state: string }>; introPending: boolean; progress: { done: number; total: number } } };
    const state = Object.fromEntries(data.steps.map((s) => [s.key, s.state]));
    expect(data.introPending).toBe(true);
    expect(state).toMatchObject({ exit_form: "default", mail_sender: "default", categories: "default", roles: "default", calendar: "default", letterhead: "default", privacy_notice: "open", logo: "open", members: "open", departments: "open" });
    // Adjusting the letterhead (or adding a representative) turns the step into "angepasst".
    await db.update(clubSettings).set({ letterheadRepresentatives: "Vorsitz: Max Muster" }).where(eq(clubSettings.clubId, clubId));
    const custom = (await (await call(founder, `/clubs/${clubId}/setup`)).json()) as { data: { steps: Array<{ key: string; state: string }> } };
    expect(custom.data.steps.find((x) => x.key === "letterhead")!.state).toBe("custom");
    // The intro flag is cleared by the founder and stays cleared.
    expect(((await (await call(founder, `/clubs/${clubId}/setup`, { method: "PATCH", body: { introSeen: true } })).json()) as { data: { introPending: boolean } }).data.introPending).toBe(false);
  });

  it("is idempotent: a second run changes nothing, keeps edits and does not raise the intro flag again", async () => {
    const { reg, clubId } = await approved("idem");
    await db.update(clubSettings).set({ signature: "Eigene Signatur", letterheadAddress: "Neue Anschrift 5", privacyContact: "dsb@example.org", setupIntroPending: false }).where(eq(clubSettings.clubId, clubId));
    const row = (await db.query.clubRegistrations.findFirst({ where: eq(clubRegistrations.id, reg.id) })) as ClubRegistrationRow;
    const counts = async () => ({
      categories: (await db.select({ n: count() }).from(memberCategories).where(eq(memberCategories.clubId, clubId)))[0]!.n,
      forms: (await db.select({ n: count() }).from(forms).where(eq(forms.clubId, clubId)))[0]!.n,
      versions: (await db.select({ n: count() }).from(formVersions).innerJoin(forms, eq(forms.id, formVersions.formId)).where(eq(forms.clubId, clubId)))[0]!.n,
    });
    const before = await counts();
    await db.transaction((tx) => seedClubDefaults(clubId, row, tx));
    await db.transaction((tx) => seedClubDefaults(clubId, row, tx));
    expect(await counts()).toEqual(before);
    const after = (await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, clubId) }))!;
    expect(after).toMatchObject({ signature: "Eigene Signatur", letterheadAddress: "Neue Anschrift 5", privacyContact: "dsb@example.org", setupIntroPending: false });
    // An empty column is refilled, a filled one is kept.
    await db.update(clubSettings).set({ privacyController: null }).where(eq(clubSettings.clubId, clubId));
    await db.transaction((tx) => seedClubDefaults(clubId, row, tx));
    expect((await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, clubId) }))!.privacyController).toContain("Hauptstr. 1");
  });

  it("does not touch clubs that already exist (no row, no intro flag) and GET never seeds", async () => {
    const owner = await signUp("legacy");
    const club = await auth.api.createOrganization({ body: { name: `Legacy ${suffix}`, slug: `legacy-seed-${suffix}`, userId: owner.userId } });
    expect(await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, club!.id) })).toBeUndefined();
    const member = await db.query.member.findFirst({ where: (t, { and: a, eq: e }) => a(e(t.organizationId, club!.id), e(t.userId, owner.userId)) });
    const { clubRoles } = await import("../db/schema/club-roles.js");
    await db.insert(clubRoles).values({ memberId: member!.id, roleType: "vorsitz" });
    const res = await call(owner, `/clubs/${club!.id}/setup`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { introPending: boolean } }).data.introPending).toBe(false);
    expect(await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, club!.id) })).toBeUndefined();
    expect((await db.select({ n: count() }).from(forms).where(eq(forms.clubId, club!.id)))[0]!.n).toBe(0);
    await db.delete(organization).where(eq(organization.id, club!.id));
  });
});
