import { randomUUID } from "node:crypto";

import { and, eq, like } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "../db/client.js";
import { clubDeletionRequests } from "../db/schema/club-deletion.js";
import { clubLeads } from "../db/schema/club-leads.js";
import { clubPublicProfiles } from "../db/schema/club-public-profiles.js";
import { clubSettings } from "../db/schema/club-settings.js";
import { messageDeliveries } from "../db/schema/communication.js";
import { eventAttendees } from "../db/schema/event-attendees.js";
import { forms, formVersions } from "../db/schema/forms.js";
import { cancelClubDeletion, requestClubDeletion } from "../lib/club-deletion.js";
import { publishNotice } from "../lib/privacy-notice.js";
import { EMPTY_CONTENT } from "../lib/public-profile.js";
import { createEventFixture, type EventFixture } from "./event-test-support.js";
import { createClub, dropClubs, installErrorHandler } from "./forms-test-support.js";
import { publicClubRoutes } from "./public-clubs.js";
import { publicEventRoutes } from "./public-events.js";

/**
 * Wave 18 B3 gap: the two public WRITE paths without a session (enquiry form of the public club page, guest registration of an
 * event) must not take in new data while the deletion of the club is announced. Reading stays possible during the grace period
 * (the page, the own registration), cancelling an existing registration too; while the deletion runs nothing is reachable.
 */

const suffix = Date.now();
const lead = (n: string) => ({ name: "Ina Neu", email: `ina-${n}-${suffix}@example.com`, privacyAccepted: true });

describe("public enquiry form during a deletion", () => {
  const app = new Hono();
  app.route("/public", publicClubRoutes);
  installErrorHandler(app);
  let club: Awaited<ReturnType<typeof createClub>>;
  const post = (body: unknown) => app.request(`/public/clubs/${club.slug}/leads`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": randomUUID() }, body: JSON.stringify(body) });
  const page = () => app.request(`/public/clubs/${club.slug}`, { headers: { "x-forwarded-for": randomUUID() } });
  const clear = () => db.delete(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, club.clubId));

  beforeAll(async () => {
    club = await createClub("delpub", suffix, { plain: null });
    const content = { ...EMPTY_CONTENT, leadFormEnabled: true };
    await db.insert(clubPublicProfiles).values({ clubId: club.clubId, ...content, published: content, publishedAt: new Date() });
    await db.insert(clubSettings).values({ clubId: club.clubId, publicProfileEnabled: true }).onConflictDoUpdate({ target: clubSettings.clubId, set: { publicProfileEnabled: true } });
    await publishNotice(club.clubId, "Datenschutzhinweis des Vereins: Wir verarbeiten deine Anfrage nur, um dich zu kontaktieren. Verantwortlich ist der Vorstand.", club.founder.userId);
  }, 60_000);

  afterAll(async () => {
    await clear();
    await dropClubs([club.clubId], club.userIds);
  });

  it("takes enquiries before, refuses them while the deletion is announced (form closed on the page), and again after the cancel", async () => {
    expect((await post(lead("a"))).status).toBe(202);
    expect(((await (await page()).json()) as { data: { leadForm: { enabled: boolean } } }).data.leadForm.enabled).toBe(true);

    await requestClubDeletion({ clubId: club.clubId, userId: club.founder.userId, reason: null });
    // The page stays readable, but offers no form; posting answers like a form that is switched off, and nothing is stored.
    const during = await page();
    expect(during.status).toBe(200);
    expect(((await during.json()) as { data: { leadForm: { enabled: boolean } } }).data.leadForm.enabled).toBe(false);
    expect((await post(lead("b"))).status).toBe(404);
    expect(await db.select().from(clubLeads).where(eq(clubLeads.email, `ina-b-${suffix}@example.com`))).toHaveLength(0);

    await db.update(clubDeletionRequests).set({ status: "deleting" }).where(eq(clubDeletionRequests.clubId, club.clubId));
    expect((await page()).status).toBe(404); // running: the public page is gone

    await db.update(clubDeletionRequests).set({ status: "requested" }).where(eq(clubDeletionRequests.clubId, club.clubId));
    await cancelClubDeletion({ clubId: club.clubId, userId: club.founder.userId });
    expect((await post(lead("c"))).status).toBe(202);
    expect(await db.select().from(clubLeads).where(eq(clubLeads.email, `ina-c-${suffix}@example.com`))).toHaveLength(1);
  });
});

describe("guest registration of an event during a deletion", () => {
  let fx: EventFixture;
  let token = "";
  let eventId = "";
  let seq = 0;
  const guestEmail = (l: string) => `deldel-${l}-${suffix}-${seq++}@example.com`;
  const pub = (path: string, init: { method?: string; body?: unknown } = {}) =>
    fx.app.request(`/public${path}`, { method: init.method ?? "GET", headers: { "content-type": "application/json", "x-forwarded-for": randomUUID() }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const register = (email: string) => pub(`/events/${token}/registrations`, { method: "POST", body: { name: "Gast", email, privacyAccepted: true, answers: { menu: "veg" } } });
  const codeFor = async (to: string) => {
    const rows = await db.select().from(messageDeliveries).where(and(like(messageDeliveries.refId, `${eventId}%`), eq(messageDeliveries.eventKey, "event.guest_confirm"), eq(messageDeliveries.address, to)));
    return (rows.at(-1)!.content as { ctaUrl: string }).ctaUrl.split("/").at(-1)!;
  };

  beforeAll(async () => {
    fx = await createEventFixture("delguest", [["/public", publicEventRoutes]]);
    const [form] = await db.insert(forms).values({ clubId: fx.clubId, purpose: "veranstaltungsanmeldung", name: "Fest" }).returning();
    await db.insert(formVersions).values({ formId: form!.id, version: 1, status: "published", publishedAt: new Date(), privacyNotice: "Wir speichern Name und E-Mail.", fields: [{ key: "menu", type: "select", label: "Essen", required: true, options: [{ value: "veg", label: "Vegetarisch" }] }] });
    const event = await fx.addEvent({ calendarId: fx.calClub, capacity: 10, title: "Sommerfest" });
    eventId = event.id;
    expect((await fx.req(fx.users.board, `/events/${eventId}/registration`, { method: "PUT", body: { enabled: true, allowGuests: true, maxCompanions: 2, formId: form!.id } })).status).toBe(200);
    token = (await fx.json(await fx.req(fx.users.board, `/events/${eventId}/public-link`, { method: "POST" }))).data.token;
  }, 60_000);

  afterAll(async () => {
    await db.delete(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, fx.clubId));
    await fx.cleanup();
  });

  it("refuses new, confirming and changing guests while the deletion is announced; cancelling a registration stays possible", async () => {
    // Before: one confirmed guest with a management link, one that did not confirm yet.
    const confirmedMail = guestEmail("conf");
    expect((await register(confirmedMail)).status).toBe(202);
    const done = (await fx.json(await pub("/registrations/confirm", { method: "POST", body: { code: await codeFor(confirmedMail) } }))).data;
    const manage = done.manageToken as string;
    const pendingMail = guestEmail("pend");
    expect((await register(pendingMail)).status).toBe(202);
    const pendingCode = await codeFor(pendingMail);

    await requestClubDeletion({ clubId: fx.clubId, userId: fx.users.board.userId, reason: null });
    const refused = await register(guestEmail("new"));
    expect(refused.status).toBe(403);
    expect((await fx.json(refused)).error.code).toBe("CLUB_DELETION_PENDING");
    expect(await db.select().from(eventAttendees).where(like(eventAttendees.guestEmail, `deldel-new-%`))).toHaveLength(0);
    expect((await pub("/registrations/confirm", { method: "POST", body: { code: pendingCode } })).status).toBe(403);
    const [stillPending] = await db.select().from(eventAttendees).where(eq(eventAttendees.guestEmail, pendingMail));
    expect(stillPending!.guestConfirmedAt).toBeNull();
    expect((await pub(`/registrations/${manage}`, { method: "PATCH", body: { partySize: 2 } })).status).toBe(403);
    // Reading the own registration and the event stays possible; withdrawing is a right and stays possible.
    expect((await pub(`/registrations/${manage}`)).status).toBe(200);
    expect((await pub(`/events/${token}`)).status).toBe(200);
    expect((await pub(`/registrations/${manage}`, { method: "DELETE" })).status).toBe(204);

    // Running deletion: the public link is gone like a revoked one.
    await db.update(clubDeletionRequests).set({ status: "deleting" }).where(eq(clubDeletionRequests.clubId, fx.clubId));
    expect((await pub(`/events/${token}`)).status).toBe(404);

    await db.update(clubDeletionRequests).set({ status: "requested" }).where(eq(clubDeletionRequests.clubId, fx.clubId));
    await cancelClubDeletion({ clubId: fx.clubId, userId: fx.users.board.userId });
    expect((await register(guestEmail("again"))).status).toBe(202);
    expect((await pub("/registrations/confirm", { method: "POST", body: { code: pendingCode } })).status).toBe(200);
  });
});
