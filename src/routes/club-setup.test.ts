import { and, count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { clubMembers } from "../db/schema/club-members.js";
import { clubPrivacyNotices } from "../db/schema/club-privacy-notices.js";
import { clubPublicProfiles } from "../db/schema/club-public-profiles.js";
import { clubRoles } from "../db/schema/club-roles.js";
import { clubSettings } from "../db/schema/club-settings.js";
import { clubAnnouncements } from "../db/schema/communication.js";
import { documentFolders } from "../db/schema/documents.js";
import { forms, formVersions, memberFieldDefinitions } from "../db/schema/forms.js";
import { locations } from "../db/schema/locations.js";
import { buildSetupView, deriveSetupStates, SETUP_STEPS, type SetupFacts } from "../lib/club-setup.js";
import { clubOverviewRoutes } from "./club-overview.js";
import { clubSetupRoutes } from "./club-setup.js";
import { createEventFixture, type EventFixture, type TestUser } from "./event-test-support.js";

/** Wave 17 B1/B2: GET|PATCH /clubs/:clubId/setup. */
let fx: EventFixture;
type Step = { key: string; phase: string; required: boolean; state: "open" | "default" | "custom"; acknowledged: boolean; ackable: boolean; canEdit: boolean };
type Setup = { steps: Step[]; progress: { done: number; total: number }; dismissed: boolean; introPending: boolean };

const get = (who: { cookie: string }, club = fx.clubId) => fx.req(who, `/clubs/${club}/setup`);
const patch = (who: { cookie: string }, body: unknown, club = fx.clubId) => fx.req(who, `/clubs/${club}/setup`, { method: "PATCH", body });
const view = async (who: { cookie: string } = fx.users.board): Promise<Setup> => (await fx.json<{ data: Setup }>(await get(who))).data;
const stateOf = (s: Setup, key: string) => s.steps.find((x) => x.key === key)!;

let schriftfuehrer: TestUser;
let kassenwart: TestUser;
let stellv: TestUser;

beforeAll(async () => {
  fx = await createEventFixture("setup", [
    ["/clubs", clubSetupRoutes],
    ["/clubs", clubOverviewRoutes],
  ]);
  schriftfuehrer = await fx.addAccount("Schriftfuehrer Setup");
  kassenwart = await fx.addAccount("Kassenwart Setup");
  stellv = await fx.addAccount("Stellv Setup");
  await db.insert(clubRoles).values([
    { memberId: schriftfuehrer.memberId, roleType: "schriftfuehrer" },
    { memberId: kassenwart.memberId, roleType: "kassenwart" },
    { memberId: stellv.memberId, roleType: "stellv_vorsitz" },
  ]);
}, 60_000);
afterAll(async () => fx.cleanup());

describe("GET /clubs/:clubId/setup", () => {
  it("answers 401 without a session and 404 for a club the caller does not belong to", async () => {
    expect((await fx.app.request(`/clubs/${fx.clubId}/setup`)).status).toBe(401);
    expect((await get(fx.users.outsider)).status).toBe(404);
  });

  it("refuses everybody without club_info:write (member, kassenwart, trainer, leader, external guest) with 403", async () => {
    for (const who of [fx.users.member1, kassenwart, fx.users.trainerA, fx.users.leaderA, await fx.addGuest("Gast Setup")]) {
      expect((await get(who)).status).toBe(403);
      expect((await patch(who, { dismissed: true })).status).toBe(403);
    }
    const settings = await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.clubId) });
    expect(settings?.setupDismissedAt ?? null).toBeNull();
  });

  it("lists the 17 steps in catalogue order with the contract shape and writes nothing", async () => {
    const before = await db.select({ n: count() }).from(auditLog).where(eq(auditLog.clubId, fx.clubId));
    const res = await get(fx.users.board);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("private");
    const body = await fx.json<{ data: Setup }>(res);
    expect(body.data.steps.map((s) => s.key)).toEqual(SETUP_STEPS.map((s) => s.key));
    expect(body.data.steps).toHaveLength(17);
    expect(body.data.steps[0]).toEqual({ key: "logo", phase: "grundlagen", required: true, state: "open", acknowledged: false, ackable: false, canEdit: true });
    // Phases are contiguous and in contract order.
    const phases = body.data.steps.map((s) => s.phase).filter((p, i, a) => a.indexOf(p) === i);
    expect(phases).toEqual(["grundlagen", "mitglieder", "datenschutz", "kommunikation", "betrieb", "aussenwirkung"]);
    expect(body.data.progress.total).toBe(13);
    expect(body.data.dismissed).toBe(false);
    expect(body.data.introPending).toBe(false);
    // Reading never creates the settings row nor an audit entry.
    expect(await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.clubId) })).toBeUndefined();
    expect((await db.select({ n: count() }).from(auditLog).where(eq(auditLog.clubId, fx.clubId)))[0]!.n).toBe(before[0]!.n);
  });

  it("derives the starting states of a club without settings", async () => {
    const s = await view();
    const states = Object.fromEntries(s.steps.map((x) => [x.key, x.state]));
    expect(states).toMatchObject({
      logo: "open",
      letterhead: "open",
      departments: "custom", // the fixture has two departments
      roles: "default", // the founder holds a role
      members: "custom", // more than one visible person
      categories: "default",
      profile_fields: "open",
      exit_form: "default", // the runtime standard exit form always applies
      privacy_notice: "open",
      consents: "default",
      retention: "default",
      mail_sender: "default", // the runtime fallback (club name) applies
      calendar: "default", // calendars exist, no event yet
      location: "open",
      documents: "open",
      first_announcement: "open",
      public_page: "open",
    });
    expect(s.progress).toEqual({ done: 2, total: 13 });
  });

  it("moves each measurable step to custom when its data exists", async () => {
    const clubId = fx.clubId;
    await db.insert(clubSettings).values({ clubId, brandLogoKey: "k", letterheadAddress: "Str. 1, 12345 Ort" }).onConflictDoNothing();
    await fx.addEvent({ calendarId: fx.calClub, title: "Start" });
    await db.insert(locations).values({ clubId, name: "Halle" });
    await db.insert(documentFolders).values({ clubId, name: "Ordner" });
    await db.insert(clubAnnouncements).values({ clubId, title: "Hallo", body: "Text" });
    await db.insert(memberFieldDefinitions).values({ clubId, key: "shirt", label: "Shirt", fieldType: "text" });
    const s = await view();
    for (const key of ["logo", "letterhead", "calendar", "location", "first_announcement", "profile_fields"]) expect(stateOf(s, key).state, key).toBe("custom");
    expect(stateOf(s, "documents").state).toBe("default"); // a folder is a standard, confirming is still open
    // An archived definition does not count.
    await db.update(memberFieldDefinitions).set({ archivedAt: new Date() }).where(eq(memberFieldDefinitions.clubId, clubId));
    expect(stateOf(await view(), "profile_fields").state).toBe("open");
  });

  it("measures the exit form: standard, published version above 1, notice period, acknowledgement", async () => {
    const clubId = fx.clubId;
    const [form] = await db.insert(forms).values({ clubId, purpose: "austritt", name: "Austritt" }).returning();
    await db.insert(formVersions).values({ formId: form!.id, version: 1, status: "published", fields: [], publishedAt: new Date() });
    expect(stateOf(await view(), "exit_form").state).toBe("default");
    await db.update(formVersions).set({ status: "archived" }).where(eq(formVersions.formId, form!.id));
    await db.insert(formVersions).values({ formId: form!.id, version: 2, status: "published", fields: [], publishedAt: new Date() });
    expect(stateOf(await view(), "exit_form").state).toBe("custom");
    await db.delete(formVersions).where(and(eq(formVersions.formId, form!.id), eq(formVersions.version, 2)));
    await db.update(formVersions).set({ status: "published" }).where(and(eq(formVersions.formId, form!.id), eq(formVersions.version, 1)));
    expect(stateOf(await view(), "exit_form").state).toBe("default");
    await db.update(clubSettings).set({ noticePeriodDays: 30 }).where(eq(clubSettings.clubId, clubId));
    expect(stateOf(await view(), "exit_form").state).toBe("custom");
    await db.update(clubSettings).set({ noticePeriodDays: null }).where(eq(clubSettings.clubId, clubId));
  });

  it("needs a published notice AND controller AND contact for the privacy notice (a draft is no standard)", async () => {
    const clubId = fx.clubId;
    await db.insert(clubPrivacyNotices).values({ clubId, version: 1, body: "Entwurf", sha256: "x" });
    expect(stateOf(await view(), "privacy_notice").state).toBe("open");
    await db.update(clubPrivacyNotices).set({ publishedAt: new Date() }).where(eq(clubPrivacyNotices.clubId, clubId));
    expect(stateOf(await view(), "privacy_notice").state).toBe("open");
    await db.update(clubSettings).set({ privacyController: "Verein e. V." }).where(eq(clubSettings.clubId, clubId));
    expect(stateOf(await view(), "privacy_notice").state).toBe("open");
    await db.update(clubSettings).set({ privacyContact: "datenschutz@example.org" }).where(eq(clubSettings.clubId, clubId));
    expect(stateOf(await view(), "privacy_notice").state).toBe("custom");
    await db.update(clubPrivacyNotices).set({ publishedAt: null }).where(eq(clubPrivacyNotices.clubId, clubId));
    expect(stateOf(await view(), "privacy_notice").state).toBe("open");
  });

  it("needs the page to be published and enabled for public_page", async () => {
    const clubId = fx.clubId;
    await db.insert(clubPublicProfiles).values({ clubId, publishedAt: new Date() });
    expect(stateOf(await view(), "public_page").state).toBe("open"); // published but the switch is off
    await db.update(clubSettings).set({ publicProfileEnabled: true }).where(eq(clubSettings.clubId, clubId));
    expect(stateOf(await view(), "public_page").state).toBe("custom");
    await db.update(clubPublicProfiles).set({ publishedAt: null }).where(eq(clubPublicProfiles.clubId, clubId));
    expect(stateOf(await view(), "public_page").state).toBe("open");
  });

  it("tells the runtime fallback of the mail sender (default) from an adjusted one (custom)", async () => {
    const clubId = fx.clubId;
    expect(stateOf(await view(), "mail_sender").state).toBe("default");
    await db.update(clubSettings).set({ signature: "Sportliche Gruesse, der Vorstand" }).where(eq(clubSettings.clubId, clubId));
    expect(stateOf(await view(), "mail_sender").state).toBe("custom");
    await db.update(clubSettings).set({ senderName: "Vorstand", signature: null }).where(eq(clubSettings.clubId, clubId));
    expect(stateOf(await view(), "mail_sender").state).toBe("custom");
    await db.update(clubSettings).set({ senderName: null, signature: null }).where(eq(clubSettings.clubId, clubId));
    expect(stateOf(await view(), "mail_sender").state).toBe("default");
  });

  it("only counts the visible people for members (the founder alone is not enough)", async () => {
    const solo = deriveSetupStates(baseFacts({ hasOtherMember: false }));
    expect(solo.members).toBe("open");
    expect(deriveSetupStates(baseFacts({ hasOtherMember: true })).members).toBe("custom");
    // Real data: the fixture has several; leaving them all but one flips the state.
    await db.update(clubMembers).set({ status: "ausgetreten", leftAt: "2020-01-02" }).where(and(eq(clubMembers.clubId, fx.clubId)));
    await db.update(clubMembers).set({ status: "aktiv", leftAt: null }).where(eq(clubMembers.id, fx.users.board.clubMemberId));
    expect(stateOf(await view(), "members").state).toBe("open");
    await db.update(clubMembers).set({ status: "aktiv", leftAt: null }).where(eq(clubMembers.clubId, fx.clubId));
    expect(stateOf(await view(), "members").state).toBe("custom");
  });
});

describe("canEdit per role", () => {
  const editable = async (who: { cookie: string }) => Object.fromEntries((await view(who)).steps.map((s) => [s.key, s.canEdit]));

  it("gives the Vorsitz every step and the Stellvertretung the same", async () => {
    expect(Object.values(await editable(fx.users.board)).every(Boolean)).toBe(true);
    expect(Object.values(await editable(stellv)).every(Boolean)).toBe(true);
  });

  it("limits the Schriftfuehrer: no branding, departments, roles, privacy, archive", async () => {
    expect(await editable(schriftfuehrer)).toEqual({
      logo: false,
      letterhead: false,
      departments: false,
      roles: false,
      members: true,
      categories: true,
      profile_fields: true,
      exit_form: true,
      privacy_notice: false,
      consents: false,
      retention: false,
      mail_sender: true,
      calendar: true,
      location: true,
      documents: false,
      first_announcement: true,
      public_page: true,
    });
  });

  it("derives the same from the pure view for Kassenwart, Mitglied and Erziehungsberechtigte (they never reach the route)", () => {
    for (const roles of [["mitglied", "kassenwart"], ["mitglied"], ["erziehungsberechtigt"], []]) {
      expect(buildSetupView(baseFacts(), roles, null, false).steps.every((s) => !s.canEdit), roles.join()).toBe(true);
    }
  });
});

describe("PATCH /clubs/:clubId/setup", () => {
  it("rejects an empty body, an unknown key, unknown fields and wrong types with 422", async () => {
    for (const body of [{}, { acknowledge: ["nope"] }, { unacknowledge: ["nope"] }, { dismissed: "yes" }, { acknowledge: "roles" }, { admin: true }, { acknowledge: [] , extra: 1 }]) {
      expect((await patch(fx.users.board, body)).status, JSON.stringify(body)).toBe(422);
    }
  });

  it("answers 403 (never 422) to a caller without the right, even for a broken body, and 422 for the same key in both lists", async () => {
    for (const who of [fx.users.member1, kassenwart, fx.users.trainerA]) {
      expect((await patch(who, { nonsense: true })).status).toBe(403);
      expect((await patch(who, {})).status).toBe(403);
    }
    const res = await patch(fx.users.board, { acknowledge: ["roles"], unacknowledge: ["roles"] });
    expect(res.status).toBe(422);
    expect((await fx.json<{ error: { details: { code: string } } }>(res)).error.details.code).toBe("conflicting_keys");
  });

  it("answers 422 not_ackable for measurable steps (acknowledge and unacknowledge) and changes nothing", async () => {
    for (const body of [{ acknowledge: ["logo"] }, { acknowledge: ["roles", "members"] }, { unacknowledge: ["public_page"] }]) {
      const res = await patch(fx.users.board, body);
      expect(res.status).toBe(422);
      const err = (await fx.json<{ error: { code: string; details: { code: string; keys: string[] } } }>(res)).error;
      expect(err.code).toBe("UNPROCESSABLE_ENTITY");
      expect(err.details.code).toBe("not_ackable");
    }
    const row = await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.clubId) });
    expect(row?.setupAcknowledged).toEqual([]);
  });

  it("acknowledges ackable steps, counts them as done and returns the GET document", async () => {
    const before = await view();
    const res = await patch(fx.users.board, { acknowledge: ["roles", "categories", "roles"] });
    expect(res.status).toBe(200);
    const after = (await fx.json<{ data: Setup }>(res)).data;
    expect(stateOf(after, "roles")).toMatchObject({ state: "custom", acknowledged: true, ackable: true });
    expect(stateOf(after, "categories")).toMatchObject({ state: "custom", acknowledged: true });
    expect(stateOf(after, "consents")).toMatchObject({ state: "default", acknowledged: false });
    expect(after.progress.done).toBe(before.progress.done + 2);
    expect(after).toEqual(await view());
    const row = await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.clubId) });
    expect(row?.setupAcknowledged).toEqual(["roles", "categories"]);
  });

  it("is idempotent and unacknowledge takes the confirmation back", async () => {
    const audits = async () => (await db.select({ n: count() }).from(auditLog).where(and(eq(auditLog.clubId, fx.clubId), eq(auditLog.eventType, "club_setup.update"))))[0]!.n;
    await patch(fx.users.board, { acknowledge: ["roles"] });
    const n = await audits();
    await patch(fx.users.board, { acknowledge: ["roles"] });
    expect(await audits()).toBe(n); // nothing changed, nothing logged
    const res = await fx.json<{ data: Setup }>(await patch(fx.users.board, { unacknowledge: ["roles", "categories"] }));
    expect(stateOf(res.data, "roles")).toMatchObject({ state: "default", acknowledged: false });
    expect(stateOf(res.data, "categories").state).toBe("default");
  });

  it("logs the effective difference, not the requested keys", async () => {
    await patch(fx.users.board, { acknowledge: ["roles"] });
    await patch(fx.users.board, { acknowledge: ["roles", "retention"], unacknowledge: ["documents"] });
    const rows = await db.select().from(auditLog).where(and(eq(auditLog.clubId, fx.clubId), eq(auditLog.eventType, "club_setup.update")));
    const last = rows.find((r) => JSON.stringify((r.payload as { acknowledged: string[] }).acknowledged) === '["retention"]')!;
    expect(last.payload).toMatchObject({ acknowledged: ["retention"], unacknowledged: [], changedFields: ["acknowledged"] });
    await patch(fx.users.board, { unacknowledge: ["roles", "retention"] });
  });

  it("denies the Schriftfuehrer to confirm steps whose target they may not edit, but lets them confirm their own", async () => {
    const denied = await patch(schriftfuehrer, { acknowledge: ["consents"] });
    expect(denied.status).toBe(403);
    expect((await patch(schriftfuehrer, { acknowledge: ["roles", "categories"] })).status).toBe(403); // roles needs roles:write: nothing is applied
    let row = await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.clubId) });
    expect(row?.setupAcknowledged).toEqual([]);
    expect((await patch(schriftfuehrer, { acknowledge: ["categories", "exit_form"] })).status).toBe(200);
    row = await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.clubId) });
    expect(row?.setupAcknowledged).toEqual(["categories", "exit_form"]);
    await patch(fx.users.board, { unacknowledge: ["categories", "exit_form"] });
  });

  it("never lets a foreign club's board touch this club (404) and leaves the other club alone", async () => {
    const res = await patch(fx.users.outsider, { dismissed: true });
    expect(res.status).toBe(404);
    const other = await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.otherClubId) });
    expect(other).toBeUndefined();
    const own = await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.clubId) });
    expect(own?.setupDismissedAt).toBeNull();
  });

  it("hides and shows the checklist for the whole club", async () => {
    const hidden = (await fx.json<{ data: Setup }>(await patch(fx.users.board, { dismissed: true }))).data;
    expect(hidden.dismissed).toBe(true);
    expect((await view(schriftfuehrer)).dismissed).toBe(true); // per club, not per user
    const row = await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.clubId) });
    const firstAt = row!.setupDismissedAt!;
    await patch(fx.users.board, { dismissed: true });
    expect((await db.query.clubSettings.findFirst({ where: eq(clubSettings.clubId, fx.clubId) }))!.setupDismissedAt).toEqual(firstAt);
    expect((await fx.json<{ data: Setup }>(await patch(fx.users.board, { dismissed: false }))).data.dismissed).toBe(false);
  });

  it("clears the intro flag with introSeen and cannot raise it again", async () => {
    await db.update(clubSettings).set({ setupIntroPending: true }).where(eq(clubSettings.clubId, fx.clubId));
    expect((await view()).introPending).toBe(true);
    expect((await view(schriftfuehrer)).introPending).toBe(true);
    expect((await fx.json<{ data: Setup }>(await patch(schriftfuehrer, { introSeen: true }))).data.introPending).toBe(false);
    expect((await fx.json<{ data: Setup }>(await patch(fx.users.board, { introSeen: false }))).data.introPending).toBe(false);
  });

  it("writes an audit entry with step keys and flags only, never content", async () => {
    await db.update(clubSettings).set({ senderName: "GEHEIMER-ABSENDER", privacyContact: "geheim@example.org", letterheadAddress: "Geheimweg 7" }).where(eq(clubSettings.clubId, fx.clubId));
    await patch(fx.users.board, { acknowledge: ["retention"], dismissed: true });
    const rows = await db.select().from(auditLog).where(and(eq(auditLog.clubId, fx.clubId), eq(auditLog.eventType, "club_setup.update")));
    const last = rows.find((r) => ((r.payload as { acknowledged?: string[] }).acknowledged ?? []).includes("retention") && (r.payload as { changedFields: string[] }).changedFields.includes("dismissed"))!;
    expect(last.payload).toMatchObject({ clubId: fx.clubId, changedBy: fx.users.board.memberId, changedFields: ["acknowledged", "dismissed"], acknowledged: ["retention"], unacknowledged: [] });
    expect(JSON.stringify(rows.map((r) => r.payload))).not.toMatch(/GEHEIMER|geheim@|Geheimweg/);
    await patch(fx.users.board, { unacknowledge: ["retention"], dismissed: false });
  });

  it("answers 429 per user after 30 changes in a minute, while another user is unaffected", async () => {
    const busy = await fx.addAccount("Busy Setup");
    await db.insert(clubRoles).values({ memberId: busy.memberId, roleType: "schriftfuehrer" });
    for (let i = 0; i < 30; i += 1) expect((await patch(busy, { dismissed: false })).status).toBe(200);
    expect((await patch(busy, { dismissed: false })).status).toBe(429);
    expect((await patch(fx.users.board, { dismissed: false })).status).toBe(200);
  });
});

describe("no data leak through the response", () => {
  it("exposes only booleans, states and fixed strings, never club content", async () => {
    await db
      .update(clubSettings)
      .set({
        senderName: "GEHEIMER-ABSENDER",
        signature: "GEHEIME-SIGNATUR",
        replyTo: "geheim-antwort@example.org",
        privacyContact: "geheim-datenschutz@example.org",
        privacyController: "GEHEIMER-VERANTWORTLICHER",
        letterheadAddress: "Geheimweg 7",
        letterheadRegister: "GEHEIMES-REGISTER",
        brandLogoKey: "geheimer/logo/key",
      })
      .where(eq(clubSettings.clubId, fx.clubId));
    for (const who of [fx.users.board, schriftfuehrer]) {
      const res = await get(who);
      const text = await res.text();
      expect(text).not.toMatch(/GEHEIM|geheim|Geheimweg/);
      const body = JSON.parse(text) as { data: Setup };
      expect(Object.keys(body.data).sort()).toEqual(["dismissed", "introPending", "progress", "steps"]);
      for (const step of body.data.steps) {
        expect(Object.keys(step).sort()).toEqual(["ackable", "acknowledged", "canEdit", "key", "phase", "required", "state"]);
        expect(["open", "default", "custom"]).toContain(step.state);
      }
    }
  });
});

describe("GET /clubs/:clubId/today (backwards compatibility)", () => {
  it("keeps today.setup on the five old keys while /setup carries the new catalogue", async () => {
    // Only the location is missing, so the old block is still there (it disappears once all five are done).
    await db.delete(locations).where(eq(locations.clubId, fx.clubId));
    const res = await fx.req(fx.users.board, `/clubs/${fx.clubId}/today`);
    expect(res.status).toBe(200);
    const body = await fx.json<{ data: { setup?: { done: string[]; open: string[] } } }>(res);
    const old = ["logo", "departments", "calendar", "location", "members"];
    const keys = [...(body.data.setup?.done ?? []), ...(body.data.setup?.open ?? [])];
    expect(keys.sort()).toEqual([...old].sort());
    expect(Object.keys(body.data.setup ?? {}).sort()).toEqual(["done", "open"]);
    expect((await view()).steps.length).toBe(17);
    // Members without club_info:write still get no setup block.
    const plain = await fx.json<{ data: { setup?: unknown } }>(await fx.req(fx.users.member1, `/clubs/${fx.clubId}/today`));
    expect(plain.data.setup).toBeUndefined();
  });
});

function baseFacts(over: Partial<SetupFacts> = {}): SetupFacts {
  return {
    clubName: "Test e. V.",
    settings: { brandLogoKey: null, letterheadAddress: null, letterheadExtrasSet: false, noticePeriodDays: null, noticeMode: null, privacyController: null, privacyContact: null, senderName: null, signature: null, publicProfileEnabled: false, acknowledged: [] },
    seededLetterheadAddress: null,
    hasDepartment: false,
    hasRole: false,
    hasOtherMember: false,
    hasCategory: false,
    hasProfileField: false,
    exitFormVersion: null,
    hasPublishedPrivacyNotice: false,
    hasCalendar: false,
    hasEvent: false,
    hasLocation: false,
    hasFolder: false,
    hasAnnouncement: false,
    publicPageLive: false,
    ...over,
  };
}

describe("deriveSetupStates (pure)", () => {
  it("is open without any data, except the standards that always apply (consents, retention, exit form, mail sender)", () => {
    const states = deriveSetupStates(baseFacts());
    expect(Object.entries(states).filter(([, v]) => v !== "open").map(([k]) => k).sort()).toEqual(["consents", "exit_form", "mail_sender", "retention"]);
    expect(Object.values(states).filter((v) => v === "custom")).toHaveLength(0);
  });

  it("ignores acknowledgements of steps that cannot be confirmed and stale keys", () => {
    const f = baseFacts({ settings: { ...baseFacts().settings, acknowledged: ["logo", "members", "unknown"] } });
    const view = buildSetupView(f, ["vorsitz"], null, false);
    expect(view.steps.find((s) => s.key === "logo")).toMatchObject({ state: "open", acknowledged: false });
    expect(view.progress.done).toBe(0);
  });

  it("derives the letterhead: open when empty, default for the seeded address alone, custom otherwise", () => {
    const withSettings = (over: Partial<SetupFacts["settings"]>, seeded: string | null = "Weg 1, 63619 Bad Orb") => baseFacts({ seededLetterheadAddress: seeded, settings: { ...baseFacts().settings, ...over } });
    expect(deriveSetupStates(withSettings({})).letterhead).toBe("open");
    expect(deriveSetupStates(withSettings({ letterheadExtrasSet: true })).letterhead).toBe("open"); // no address, nothing to adjust
    expect(deriveSetupStates(withSettings({ letterheadAddress: "Weg 1, 63619 Bad Orb" })).letterhead).toBe("default");
    expect(deriveSetupStates(withSettings({ letterheadAddress: " Weg 1, 63619 Bad Orb " })).letterhead).toBe("default");
    expect(deriveSetupStates(withSettings({ letterheadAddress: "Weg 1, 63619 Bad Orb", letterheadExtrasSet: true })).letterhead).toBe("custom");
    expect(deriveSetupStates(withSettings({ letterheadAddress: "Anderer Weg 2" })).letterhead).toBe("custom");
    expect(deriveSetupStates(withSettings({ letterheadAddress: "Weg 1, 63619 Bad Orb" }, null)).letterhead).toBe("custom"); // old club: no seed to compare with
  });

  it("counts only required steps with state custom as done", () => {
    const f = baseFacts({ hasDepartment: true, hasProfileField: true, hasAnnouncement: true, settings: { ...baseFacts().settings, brandLogoKey: "k", acknowledged: ["roles", "documents"] } });
    const v = buildSetupView(f, ["vorsitz"], new Date(), true);
    expect(v.progress).toEqual({ done: 3, total: 13 }); // logo, departments, roles; the optional ones do not count
    expect(v.dismissed).toBe(true);
    expect(v.introPending).toBe(true);
  });
});
