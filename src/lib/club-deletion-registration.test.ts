import { existsSync } from "node:fs";
import path from "node:path";

import { and, eq, inArray, like, or } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { clubRegistrationDocuments, clubRegistrations } from "../db/schema/club-registrations.js";
import { messageDeliveries } from "../db/schema/communication.js";
import { mediaFiles } from "../db/schema/media-files.js";
import { notification } from "../db/schema/notifications.js";
import { adminClubRegistrationRoutes } from "../routes/admin-club-registrations.js";
import { clubRegistrationRoutes } from "../routes/club-registrations.js";
import { dropClubs, installErrorHandler, requester, signUpAndVerify, type Account } from "../routes/forms-test-support.js";
import { requestClubDeletion } from "./club-deletion.js";
import { registrationLeftovers } from "./club-deletion-registration.js";
import { dropDeletion, fullTextScan, runDueDeletion } from "./club-deletion-test-support.js";
import { UPLOADS_DIR } from "./storage.js";

vi.mock("../lib/email.js", () => ({ sendEmail: async () => undefined }));

/**
 * Wave 18 review B2: a club that was founded through the REAL application flow (apply, proof upload, submit, question with a note,
 * re-submit, approval, and an earlier refusal) leaves nothing behind that names it or its applicant when it is deleted.
 */

const suffix = Date.now();
const app = new Hono();
app.route("/club-registrations", clubRegistrationRoutes);
app.route("/admin/club-registrations", adminClubRegistrationRoutes);
installErrorHandler(app);
const call = requester(app);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed response helper
const json = async (res: Response) => (await res.json()) as any;
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(64, 0x20)]);

describe("the founding application of a deleted club (real flow)", () => {
  let admin: Account;
  const applicants: string[] = [];
  const clubs: string[] = [];
  const requests: string[] = [];
  const registrations: string[] = [];
  const reviewMail = process.env.CLUB_REVIEW_NOTIFY_EMAIL;

  beforeAll(async () => {
    admin = await signUpAndVerify(`delreg-admin-${suffix}@example.com`, "Prüferin");
    await db.update(user).set({ role: "admin" }).where(eq(user.id, admin.userId));
  });

  afterAll(async () => {
    if (reviewMail === undefined) delete process.env.CLUB_REVIEW_NOTIFY_EMAIL;
    else process.env.CLUB_REVIEW_NOTIFY_EMAIL = reviewMail;
    for (const id of requests) await dropDeletion(id);
    await db.delete(clubRegistrations).where(inArray(clubRegistrations.id, registrations));
    for (const id of registrations) {
      await db.delete(auditLog).where(eq(auditLog.subjectId, id));
      await db.delete(notification).where(like(notification.dedupeKey, `%${id}%`));
      await db.delete(messageDeliveries).where(like(messageDeliveries.refId, `${id}#%`));
    }
    await dropClubs(clubs, [...applicants, admin.userId]);
    await closeDatabase();
  });

  /** Apply, upload a proof and submit. */
  async function submitted(who: Account, clubName: string): Promise<string> {
    const created = await call(who, "/club-registrations", {
      method: "POST",
      body: { clubName, legalForm: "nicht_eingetragen", street: `Geheimweg ${suffix}`, postalCode: "63450", city: "Hanau", websiteUrl: "https://verein.example" },
    });
    expect(created.status).toBe(201);
    const id = (await json(created)).data.registration.id as string;
    registrations.push(id);
    const form = new FormData();
    form.set("file", new File([PDF], "satzung.pdf", { type: "application/pdf" }));
    form.set("kind", "satzung");
    expect((await call(who, `/club-registrations/${id}/documents`, { method: "POST", form })).status).toBe(201);
    expect((await call(who, `/club-registrations/${id}/submit`, { method: "POST" })).status).toBe(200);
    return id;
  }
  const decide = (id: string, action: string, body: unknown = {}) => call(admin, `/admin/club-registrations/${id}/${action}`, { method: "POST", body });
  const eventsOf = async (id: string) => (await db.select({ e: auditLog.eventType }).from(auditLog).where(eq(auditLog.subjectId, id))).map((r) => r.e);
  const mailsOf = async (id: string) => (await db.select({ k: messageDeliveries.eventKey }).from(messageDeliveries).where(like(messageDeliveries.refId, `${id}#%`))).map((r) => r.k).sort();

  it("deletes audit rows, admin notifications, mails and proofs, and anonymises the rows; other applications stay", async () => {
    const applicantName = `Annegret Gründerin ${suffix}`;
    const who = await signUpAndVerify(`delreg-founder-${suffix}@example.com`, applicantName);
    applicants.push(who.userId);
    const clubName = `Residuum Turnverein ${suffix}`;
    const noteReject = `Frau Meier vom Amt sagt nein ${suffix}`;
    const noteInfo = `Bitte Protokoll von Herrn Schulz nachreichen ${suffix}`;

    // 1. An earlier application for the same club, refused with a note; the reviewers get a mail (address configured).
    process.env.CLUB_REVIEW_NOTIFY_EMAIL = `review-${suffix}@example.com`;
    const first = await submitted(who, clubName);
    await vi.waitFor(async () => expect(await mailsOf(first)).toEqual(["club_registration.received", "club_registration.review-notify"]));
    expect((await decide(first, "reject", { note: noteReject })).status).toBe(200);
    // 2. An application for ANOTHER club, refused: not part of the deleted club, it stays.
    const foreign = await submitted(who, `Ganz anderer Verein ${suffix}`);
    expect((await decide(foreign, "reject", { note: "Unterlagen fehlen" })).status).toBe(200);
    // 3. The one that is approved in the end: bell entry for the admins (no address configured), question, re-submit, approval.
    delete process.env.CLUB_REVIEW_NOTIFY_EMAIL;
    const reg = await submitted(who, clubName);
    const [document] = await db.select().from(clubRegistrationDocuments).where(eq(clubRegistrationDocuments.registrationId, reg));
    expect((await call(admin, `/admin/club-registrations/${reg}/documents/${document!.id}`)).status).toBe(200);
    expect((await decide(reg, "request-info", { note: noteInfo })).status).toBe(200);
    expect((await call(who, `/club-registrations/${reg}/submit`, { method: "POST" })).status).toBe(200);
    const approved = await decide(reg, "approve");
    expect(approved.status).toBe(200);
    const club = (await json(approved)).data.club as { id: string; slug: string };
    clubs.push(club.id);

    // Everything is really there before (otherwise the test proves nothing).
    await vi.waitFor(async () => expect(await mailsOf(reg)).toEqual(["club_registration.approved", "club_registration.needs-info", "club_registration.received", "club_registration.received"]));
    await vi.waitFor(async () => expect(await mailsOf(first)).toContain("club_registration.rejected"));
    const bells = await db.select().from(notification).where(like(notification.dedupeKey, `club_registration.review:${reg}#%`));
    expect(JSON.stringify(bells)).toContain(clubName);
    expect(JSON.stringify(bells)).toContain(applicantName);
    expect(await eventsOf(reg)).toEqual(expect.arrayContaining(["club_registration.create", "club_registration.document_add", "club_registration.submit", "club_registration.request_info", "club_registration.approve"]));
    expect(await eventsOf(first)).toEqual(expect.arrayContaining(["club_registration.create", "club_registration.reject"]));
    const needles = [club.id, clubName, club.slug, noteReject, noteInfo, applicantName, `Geheimweg ${suffix}`];
    expect(Object.keys(await fullTextScan(needles))).toEqual(expect.arrayContaining(["audit_log", "club_registrations", "message_deliveries", "notification"]));
    const files = (await db.select({ key: clubRegistrationDocuments.storageKey }).from(clubRegistrationDocuments).where(inArray(clubRegistrationDocuments.registrationId, [first, reg]))).map((d) => d.key);
    expect(files).toHaveLength(2);
    expect(files.every((k) => existsSync(path.join(UPLOADS_DIR, k)))).toBe(true);

    const request = await requestClubDeletion({ clubId: club.id, userId: who.userId, reason: null });
    requests.push(request.id);
    expect(await runDueDeletion(request.id)).toMatchObject({ status: "deleted", lastError: null });

    for (const id of [first, reg]) {
      expect(await eventsOf(id)).toEqual([]);
      expect(await mailsOf(id)).toEqual([]);
      expect(await db.select().from(notification).where(like(notification.dedupeKey, `%${id}%`))).toHaveLength(0);
      const [row] = await db.select().from(clubRegistrations).where(eq(clubRegistrations.id, id));
      expect(row).toMatchObject({ userId: null, clubId: null, clubName: "(gelöscht)", street: "", city: "", postalCode: "", websiteUrl: null, reviewNote: null, reviewedBy: null, slugSuggestion: null, legalForm: "nicht_eingetragen" });
      expect(row!.anonymizedAt).toBeInstanceOf(Date);
      expect(existsSync(path.join(UPLOADS_DIR, "registrations", id))).toBe(false);
    }
    expect(files.some((k) => existsSync(path.join(UPLOADS_DIR, k)))).toBe(false);
    expect(await db.select().from(mediaFiles).where(inArray(mediaFiles.storageKey, files))).toHaveLength(0);
    expect(await registrationLeftovers([first, reg])).toEqual([]);

    // The other application of the same person is untouched.
    expect((await db.select().from(clubRegistrations).where(eq(clubRegistrations.id, foreign)))[0]).toMatchObject({ userId: who.userId, clubName: `Ganz anderer Verein ${suffix}`, status: "rejected", anonymizedAt: null });
    expect(await eventsOf(foreign)).toContain("club_registration.reject");
  }, 60_000);

  it("also finds the application when the founder deleted their account (the row is gone, the trail is not)", async () => {
    const who = await signUpAndVerify(`delreg-gone-${suffix}@example.com`, `Weggezogen ${suffix}`);
    const clubName = `Verwaister Verein ${suffix}`;
    const reg = await submitted(who, clubName);
    const club = (await json(await decide(reg, "approve"))).data.club as { id: string };
    clubs.push(club.id);
    await vi.waitFor(async () => expect(await mailsOf(reg)).toContain("club_registration.approved"));
    await vi.waitFor(async () => expect(await db.select().from(notification).where(like(notification.dedupeKey, `%${reg}%`))).not.toHaveLength(0));
    await db.delete(user).where(eq(user.id, who.userId));
    expect(await db.select().from(clubRegistrations).where(eq(clubRegistrations.id, reg))).toHaveLength(0);
    expect((await eventsOf(reg)).length).toBeGreaterThan(0);

    const request = await requestClubDeletion({ clubId: club.id, userId: admin.userId, reason: null });
    requests.push(request.id);
    expect(await runDueDeletion(request.id)).toMatchObject({ status: "deleted" });
    expect(await eventsOf(reg)).toEqual([]);
    expect(await db.select().from(auditLog).where(or(eq(auditLog.clubId, club.id), and(eq(auditLog.eventType, "club_registration.create"), like(auditLog.subjectId, reg))))).toHaveLength(0);
    expect(await db.select().from(notification).where(like(notification.dedupeKey, `%${reg}%`))).toHaveLength(0);
    expect(await mailsOf(reg)).toEqual([]);
  }, 60_000);
});
