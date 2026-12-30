import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { unzipSync } from "fflate";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { auth } from "../auth/auth.js";
import { organization, user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { ballots } from "../db/schema/assembly.js";
import { clubArchiveExports } from "../db/schema/club-archive.js";
import { clubDeletionRequests } from "../db/schema/club-deletion.js";
import { clubExitRequests } from "../db/schema/club-exit-requests.js";
import { clubMembers } from "../db/schema/club-members.js";
import { clubRoles } from "../db/schema/club-roles.js";
import { clubSettings } from "../db/schema/club-settings.js";
import { clubAnnouncements } from "../db/schema/communication.js";
import { documentFolders } from "../db/schema/documents.js";
import { inventoryItems, inventoryLoans } from "../db/schema/inventory.js";
import { jobs } from "../db/schema/jobs.js";
import { mediaFiles } from "../db/schema/media-files.js";
import { handleArchiveExport, handleArchiveSweep, safeSegment } from "../lib/club-archive.js";
import { createUploadedDocument } from "../lib/documents.js";
import { toAppError } from "../lib/errors.js";
import { signedMediaUrls } from "../lib/media.js";
import { usedBytes } from "../lib/media-quota.js";
import { UPLOADS_DIR } from "../lib/storage.js";
import { clubDeletionRoutes } from "./club-deletion.js";
import { clubLinkRoutes } from "./club-links.js";
import { myClubRoutes } from "./my-clubs.js";

/**
 * Integration test against a real Postgres (DATABASE_URL): Wave 18 B2 (deletion request, preview, cancel, status) and B3 (archive
 * export through the media layer). The write lock matrix over ALL routes lives in rights-matrix.test.ts.
 */

// The limiter is built when the routes load: open it up for the many attempts of these tests.
vi.hoisted(() => {
  process.env.CLUB_DELETION_RATE_LIMIT = "500";
});

const app = new Hono();
app.route("/clubs", clubDeletionRoutes);
app.route("/clubs", clubLinkRoutes);
app.route("/my-clubs", myClubRoutes);
app.onError((err, c) => {
  const appError = toAppError(err);
  return c.json(appError.toJSON(), appError.status as 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503);
});
const realRequest = app.request.bind(app);
app.request = ((input: Parameters<typeof realRequest>[0], init?: RequestInit) =>
  realRequest(input, { ...init, headers: { "x-forwarded-for": randomUUID(), ...(init?.headers as Record<string, string> | undefined) } })) as typeof app.request;

const suffix = Date.now();
const PASSWORD = "test-password-123!";

async function signUp(email: string, name: string) {
  const { user: created } = await auth.api.createUser({ body: { email, password: PASSWORD, name } });
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, created.id));
  const signIn = await auth.api.signInEmail({ body: { email, password: PASSWORD }, asResponse: true });
  return { userId: created.id, cookie: (signIn.headers.get("set-cookie") ?? "").split(";")[0]! };
}

type Account = { userId: string; cookie: string };
type Json = { data?: any; error?: { code: string; details?: { code?: string } } }; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("club deletion and archive (Wave 18 B2, B3)", () => {
  const clubName = `Löschverein ${suffix}`;
  let clubId = "";
  let otherClubId = "";
  let owner: Account;
  let board: Account;
  let plain: Account;
  let guest: Account;
  let stranger: Account;
  const userIds: string[] = [];

  const call = async (cookie: string | null, club: string, sub: string, init?: { method?: string; body?: unknown }) => {
    const res = await app.request(`/clubs/${club}/${sub}`, {
      method: init?.method ?? "GET",
      headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json" },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return res;
  };
  const json = async (res: Response) => (await res.json()) as Json;
  const requestBody = (extra: Record<string, unknown> = {}) => ({ confirmName: clubName, password: PASSWORD, ...extra });

  beforeAll(async () => {
    owner = await signUp(`del-owner-${suffix}@example.com`, "Owner");
    board = await signUp(`del-board-${suffix}@example.com`, "Board");
    plain = await signUp(`del-plain-${suffix}@example.com`, "Plain");
    guest = await signUp(`del-guest-${suffix}@example.com`, "Guest");
    stranger = await signUp(`del-stranger-${suffix}@example.com`, "Stranger");
    userIds.push(owner.userId, board.userId, plain.userId, guest.userId, stranger.userId);
    clubId = (await auth.api.createOrganization({ body: { name: clubName, slug: `del-club-${suffix}`, userId: owner.userId } }))!.id;
    otherClubId = (await auth.api.createOrganization({ body: { name: `Fremd ${suffix}`, slug: `del-other-${suffix}`, userId: stranger.userId } }))!.id;
    await auth.api.addMember({ body: { userId: board.userId, organizationId: clubId, role: "member" } });
    await auth.api.addMember({ body: { userId: plain.userId, organizationId: clubId, role: "member" } });
    await auth.api.addMember({ body: { userId: guest.userId, organizationId: clubId, role: "guest" } });
    const find = (club: string, userId: string) => db.query.member.findFirst({ where: (m, { and, eq }) => and(eq(m.organizationId, club), eq(m.userId, userId)) });
    await db.insert(clubRoles).values({ memberId: (await find(clubId, owner.userId))!.id, roleType: "vorsitz" });
    // The board member is a vorsitz too (all board rights) but NOT the owner of the organization.
    await db.insert(clubRoles).values({ memberId: (await find(clubId, board.userId))!.id, roleType: "vorsitz" });
  }, 30_000);

  afterEach(async () => {
    await db.delete(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId));
  });

  afterAll(async () => {
    await db.delete(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId));
    await db.delete(jobs).where(eq(jobs.type, "club_archive_export"));
    const files = await db.select({ key: mediaFiles.storageKey }).from(mediaFiles).where(eq(mediaFiles.clubId, clubId));
    await db.delete(organization).where(eq(organization.id, clubId));
    await db.delete(organization).where(eq(organization.id, otherClubId));
    for (const id of userIds) await db.delete(user).where(eq(user.id, id));
    const { rm } = await import("node:fs/promises");
    for (const f of files) await rm(path.join(UPLOADS_DIR, f.key), { force: true });
    await closeDatabase();
  });

  describe("status", () => {
    it("shows every member only the state and the date, a stranger gets 404 and a guest of the web 401", async () => {
      for (const account of [owner, board, plain, guest]) {
        const res = await call(account.cookie, clubId, "deletion");
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toContain("no-store");
        expect((await json(res)).data).toEqual({ pending: false, status: "none", scheduledFor: null, requestedAt: null, origin: null });
      }
      expect((await call(stranger.cookie, clubId, "deletion")).status).toBe(404);
      expect((await call(null, clubId, "deletion")).status).toBe(401);
    });
  });

  describe("impersonation", () => {
    it("a platform admin who acts as the owner cannot request the deletion as the owner, even with the right password", async () => {
      const admin = await signUp(`del-admin-${suffix}@example.com`, "Admin");
      userIds.push(admin.userId);
      await db.update(user).set({ role: "admin" }).where(eq(user.id, admin.userId));
      const res = await auth.api.impersonateUser({ body: { userId: owner.userId }, headers: new Headers({ cookie: admin.cookie }), asResponse: true });
      expect(res.status).toBe(200);
      const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]!).findLast((c) => c.startsWith("better-auth.session_token=") && !c.endsWith("="))!;
      expect((await call(cookie, clubId, "deletion")).status).toBe(200); // it is the owner's session
      const refused = await call(cookie, clubId, "deletion", { method: "POST", body: requestBody() });
      expect(refused.status).toBe(403);
      expect((await json(refused)).error!.details!.code).toBe("impersonation_not_allowed");
      expect(await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId))).toHaveLength(0);
      // Taking back what the owner asked for stays possible.
      expect((await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody() })).status).toBe(201);
      expect((await call(cookie, clubId, "deletion", { method: "DELETE" })).status).toBe(200);
      await db.delete(auditLog).where(eq(auditLog.clubId, clubId)); // the next tests count the entries
    });
  });

  describe("preview", () => {
    it("is owner only (board member, member, guest 403; stranger 404; anonymous 401)", async () => {
      for (const account of [board, plain, guest]) {
        const res = await call(account.cookie, clubId, "deletion/preview", { method: "POST" });
        expect(res.status).toBe(403);
        expect((await json(res)).error?.details?.code).toBe("owner_required");
      }
      expect((await call(stranger.cookie, clubId, "deletion/preview", { method: "POST" })).status).toBe(404);
      expect((await call(null, clubId, "deletion/preview", { method: "POST" })).status).toBe(401);
    });

    it("counts members, documents and files and lists open matters without changing anything", async () => {
      const ownerMember = (await db.query.clubMembers.findFirst({ where: eq(clubMembers.clubId, clubId) }))!;
      const [item] = await db.insert(inventoryItems).values({ clubId, name: "Zelt", condition: "gut" }).returning();
      const memberRow = (await db.query.member.findFirst({ where: (m, { and, eq }) => and(eq(m.organizationId, clubId), eq(m.userId, plain.userId)) }))!;
      await db.insert(inventoryLoans).values({ itemId: item!.id, memberId: memberRow.id });
      await db.insert(clubExitRequests).values({ clubMemberId: ownerMember.id, kind: "cancellation", requestedOn: "2030-01-01", status: "pending" });
      await db.insert(ballots).values({ clubId, title: "Läuft", status: "open", mode: "circular", kind: "resolution", audience: "board", topic: "allgemein", maxChoices: 1 });
      const file = new File([Buffer.from("%PDF-1.4\n%test\n")], "satzung.pdf", { type: "application/pdf" });
      await createUploadedDocument({ clubId, scope: "verein", folderId: null, ownerClubMemberId: null, docType: "upload", title: "Satzung", file, uploadedBy: owner.userId });
      const before = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId));

      const res = await call(owner.cookie, clubId, "deletion/preview", { method: "POST" });
      expect(res.status).toBe(200);
      const data = (await json(res)).data;
      expect(data.graceDays).toBe(30);
      expect(data.counts.members).toBeGreaterThanOrEqual(1);
      expect(data.counts.documents).toBe(1);
      expect(data.counts.files).toBeGreaterThanOrEqual(1);
      expect(data.counts.fileBytes).toBeGreaterThan(0);
      expect(data.openItems).toEqual({ runningBallots: 1, borrowedItems: 1, pendingExitRequests: 1 });
      expect(data.retentionHints).toEqual({ documentsUnderRetention: 0, documentsOnLegalHold: 0, membersOnLegalHold: 0 });
      expect(JSON.stringify(data)).not.toContain("Satzung");
      expect(await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId))).toEqual(before);
      await db.delete(ballots).where(eq(ballots.clubId, clubId));
      await db.delete(clubExitRequests).where(eq(clubExitRequests.clubMemberId, ownerMember.id));
    });
  });

  describe("request and cancel", () => {
    it("is owner only and validates the confirmation before anything is created", async () => {
      for (const account of [board, plain, guest]) {
        const res = await call(account.cookie, clubId, "deletion", { method: "POST", body: requestBody() });
        expect(res.status).toBe(403);
        expect((await json(res)).error?.details?.code).toBe("owner_required");
      }
      expect((await call(stranger.cookie, clubId, "deletion", { method: "POST", body: requestBody() })).status).toBe(404);
      expect((await call(null, clubId, "deletion", { method: "POST", body: requestBody() })).status).toBe(401);
      expect((await call(owner.cookie, clubId, "deletion", { method: "POST", body: {} })).status).toBe(422);

      const wrongName = await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody({ confirmName: "Anderer Verein" }) });
      expect(wrongName.status).toBe(422);
      expect((await json(wrongName)).error?.details?.code).toBe("confirm_name_mismatch");
      expect(await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId))).toEqual([]);
    });

    it("requires a fresh password, and a two-factor code for accounts with two-factor authentication", async () => {
      const noPassword = await call(owner.cookie, clubId, "deletion", { method: "POST", body: { confirmName: clubName } });
      expect(noPassword.status).toBe(403);
      expect((await json(noPassword)).error?.details?.code).toBe("reauth_required");
      const badPassword = await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody({ password: "falsch-falsch-1" }) });
      expect(badPassword.status).toBe(403);
      expect((await json(badPassword)).error?.details?.code).toBe("reauth_failed");

      await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, owner.userId));
      try {
        const noCode = await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody() });
        expect(noCode.status).toBe(403);
        expect((await json(noCode)).error?.details?.code).toBe("reauth_2fa_required");
        const badCode = await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody({ twoFactorCode: "000000" }) });
        expect(badCode.status).toBe(403);
        expect(["reauth_2fa_failed"]).toContain((await json(badCode)).error?.details?.code);
      } finally {
        await db.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, owner.userId));
      }
      expect(await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId))).toEqual([]);
    });

    it("creates the request 30 days ahead, audits it without free text, shows it to every member and refuses a second one", async () => {
      const before = Date.now();
      const res = await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody({ reason: "Der Verein löst sich auf" }) });
      expect(res.status).toBe(201);
      const created = (await json(res)).data;
      expect(created).toMatchObject({ pending: true, status: "requested" });
      const [row] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId));
      expect(row).toMatchObject({ status: "requested", requestedBy: owner.userId, reason: "Der Verein löst sich auf", attempts: 0 });
      const days = (row!.scheduledFor.getTime() - before) / 86_400_000;
      expect(days).toBeGreaterThan(29.99);
      expect(days).toBeLessThan(30.01);

      const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.clubId, clubId), eq(auditLog.eventType, "club_deletion.request")));
      expect(audit).toBeTruthy();
      expect(JSON.stringify(audit!.payload)).not.toContain("löst sich auf");
      expect(audit!.payload).toMatchObject({ clubId, requestId: row!.id, hasReason: true });

      for (const account of [board, plain, guest]) {
        const status = (await json(await call(account.cookie, clubId, "deletion"))).data;
        expect(status).toMatchObject({ pending: true, status: "requested", scheduledFor: row!.scheduledFor.toISOString() });
        expect(Object.keys(status).sort()).toEqual(["origin", "pending", "requestedAt", "scheduledFor", "status"]);
      }
      const second = await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody() });
      expect(second.status).toBe(409);
      expect((await json(second)).error?.details?.code).toBe("deletion_already_requested");
    });

    it("exposes deletionScheduledFor in /my-clubs for the banner (null before, the date during)", async () => {
      const find = async () => ((await (await app.request("/my-clubs", { headers: { cookie: plain.cookie } })).json()) as { data: Array<{ clubId: string; deletionScheduledFor: string | null }> }).data.find((c) => c.clubId === clubId)!;
      expect((await find()).deletionScheduledFor).toBeNull();
      await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody() });
      const [row] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId));
      expect((await find()).deletionScheduledFor).toBe(row!.scheduledFor.toISOString());
    });

    it("locks writing (CLUB_DELETION_PENDING) but not reading, and cancelling restores the club completely", async () => {
      const link = { title: "Cloud", url: "https://example.org/cloud" };
      expect((await call(owner.cookie, clubId, "links", { method: "POST", body: link })).status).toBe(201);
      await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody() });

      const locked = await call(owner.cookie, clubId, "links", { method: "POST", body: link });
      expect(locked.status).toBe(403);
      const body = await json(locked);
      expect(body.error?.code).toBe("CLUB_DELETION_PENDING");
      expect(body.error?.details?.code).toBe("club_deletion_pending");
      expect((await call(plain.cookie, clubId, "links")).status).toBe(200);
      const linksBefore = (await json(await call(owner.cookie, clubId, "links"))).data;

      // Only the owner cancels.
      for (const account of [board, plain, guest]) expect((await call(account.cookie, clubId, "deletion", { method: "DELETE" })).status).toBe(403);
      expect((await call(stranger.cookie, clubId, "deletion", { method: "DELETE" })).status).toBe(404);
      const cancel = await call(owner.cookie, clubId, "deletion", { method: "DELETE" });
      expect(cancel.status).toBe(200);
      expect((await json(cancel)).data).toMatchObject({ pending: false, status: "none" });

      const [row] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, clubId));
      expect(row).toMatchObject({ status: "cancelled" });
      expect(row!.cancelledAt).toBeInstanceOf(Date);
      expect((await db.select().from(auditLog).where(and(eq(auditLog.clubId, clubId), eq(auditLog.eventType, "club_deletion.cancel")))).length).toBe(1);
      // Nothing was changed meanwhile: same links, writing works again, and a new request is possible.
      expect((await json(await call(owner.cookie, clubId, "links"))).data).toEqual(linksBefore);
      expect((await call(owner.cookie, clubId, "links", { method: "POST", body: { ...link, title: "Chat" } })).status).toBe(201);
      expect((await call(plain.cookie, clubId, "deletion")).status).toBe(200);
      expect((await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody() })).status).toBe(201);
    });

    it("cancels an on-hold request, refuses a running one and answers 404 without any request", async () => {
      expect((await call(owner.cookie, clubId, "deletion", { method: "DELETE" })).status).toBe(404);
      await db.insert(clubDeletionRequests).values({ clubId, status: "on_hold", scheduledFor: new Date(Date.now() + 86_400_000) });
      expect((await call(owner.cookie, clubId, "deletion", { method: "DELETE" })).status).toBe(200);
      await db.insert(clubDeletionRequests).values({ clubId, status: "deleting", scheduledFor: new Date() });
      const running = await call(owner.cookie, clubId, "deletion", { method: "DELETE" });
      expect(running.status).toBe(409);
      expect((await json(running)).error?.details?.code).toBe("deletion_running");
      // While the deletion runs, the club answers nothing but the status.
      expect((await call(plain.cookie, clubId, "links")).status).toBe(403);
      expect((await call(plain.cookie, clubId, "deletion")).status).toBe(200);
    });
  });

  describe("archive export", () => {
    let exportId = "";
    const fire = (id: string, attempt = 1) => handleArchiveExport({ id: randomUUID(), type: "club_archive_export", payload: { exportId: id }, attempt, maxAttempts: 2 });

    it("is limited to the owner and the privacy officer, never to members, guests or strangers", async () => {
      for (const account of [plain, guest]) {
        expect((await call(account.cookie, clubId, "archive-export", { method: "POST" })).status).toBe(403);
        expect((await call(account.cookie, clubId, "archive-export")).status).toBe(403);
        expect((await call(account.cookie, clubId, `archive-export/${randomUUID()}/download`)).status).toBe(403);
      }
      expect((await call(stranger.cookie, clubId, "archive-export", { method: "POST" })).status).toBe(404);
      expect((await call(null, clubId, "archive-export", { method: "POST" })).status).toBe(401);
      expect((await json(await call(owner.cookie, clubId, "archive-export"))).data).toBeNull();
    });

    it("enqueues one job per request, refuses a parallel one and is open during the grace period", async () => {
      await call(owner.cookie, clubId, "deletion", { method: "POST", body: requestBody() });
      const res = await call(board.cookie, clubId, "archive-export", { method: "POST" });
      expect(res.status).toBe(202);
      const data = (await json(res)).data;
      exportId = data.id;
      expect(data).toMatchObject({ status: "queued", downloadPath: null });
      expect(JSON.stringify(data)).not.toMatch(/storage|http/i);
      const queued = await db.select().from(jobs).where(eq(jobs.dedupeKey, `club_archive_export:${exportId}`));
      expect(queued).toHaveLength(1);
      expect(queued[0]!.payload).toEqual({ exportId });
      const parallel = await call(owner.cookie, clubId, "archive-export", { method: "POST" });
      expect(parallel.status).toBe(409);
      expect((await json(parallel)).error?.details?.code).toBe("archive_in_progress");
      expect((await call(owner.cookie, clubId, `archive-export/${exportId}/download`)).status).toBe(409);
      expect((await call(stranger.cookie, clubId, `archive-export/${exportId}/download`)).status).toBe(404);
    });

    it("builds a ZIP with the club data, stores it only in the media layer and streams it audited and private", async () => {
      // Content to find in the ZIP.
      const folder = (await db.insert(documentFolders).values({ clubId, name: "Satzungen/Alt" }).returning())[0]!;
      const pdf = Buffer.from("%PDF-1.4\n%archive test\n");
      await createUploadedDocument({ clubId, scope: "verein", folderId: folder.id, ownerClubMemberId: null, docType: "upload", title: "Satzung", file: new File([pdf], "satzung.pdf", { type: "application/pdf" }), uploadedBy: owner.userId });
      await db.insert(clubAnnouncements).values({ clubId, title: "Hallo <b>Welt</b>", body: "Text mit <script>", status: "sent", sentAt: new Date() });
      await db.insert(clubSettings).values({ clubId }).onConflictDoNothing();

      await fire(exportId);
      const status = (await json(await call(owner.cookie, clubId, "archive-export"))).data;
      expect(status).toMatchObject({ id: exportId, status: "ready" })
      expect(status.fileCount).toBeGreaterThanOrEqual(2) // the document of the preview test and this one;
      expect(status.downloadPath).toBe(`/clubs/${clubId}/archive-export/${exportId}/download`);
      expect(status.sizeBytes).toBeGreaterThan(100);
      expect(new Date(status.expiresAt).getTime() - Date.now()).toBeGreaterThan(6.9 * 86_400_000);

      const [row] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, exportId));
      const [media] = await db.select().from(mediaFiles).where(eq(mediaFiles.storageKey, row!.storageKey!));
      expect(media).toMatchObject({ clubId, ownerType: "club_archive", ownerId: exportId, sensitive: true, visibility: "private", mimeType: "application/zip", kind: "document" });
      expect(row!.storageKey!.startsWith(`${clubId}/archive/`)).toBe(true);
      // Not a signed URL, never public, not part of the quota.
      expect((await signedMediaUrls(clubId, [row!.storageKey])).size).toBe(0);
      const quotaFiles = await db.select().from(mediaFiles).where(and(eq(mediaFiles.clubId, clubId), eq(mediaFiles.ownerType, "club_archive")));
      expect(quotaFiles.length).toBeGreaterThan(0);
      const used = await usedBytes(db, clubId);
      expect(used).toBeGreaterThan(0);
      const allBytes = (await db.select().from(mediaFiles).where(and(eq(mediaFiles.clubId, clubId)))).filter((f) => f.deletedAt === null && f.ownerType !== "club_archive").reduce((a, f) => a + f.sizeBytes, 0);
      expect(used).toBe(allBytes);

      const download = await call(board.cookie, clubId, status.downloadPath.replace(`/clubs/${clubId}/`, ""));
      expect(download.status).toBe(200);
      expect(download.headers.get("content-type")).toBe("application/zip");
      expect(download.headers.get("cache-control")).toBe("private, no-store");
      expect(download.headers.get("content-disposition")).toContain("attachment");
      const entries = unzipSync(new Uint8Array(await download.arrayBuffer()));
      const names = Object.keys(entries);
      expect(names).toEqual(expect.arrayContaining(["LIESMICH.txt", "verein/stammdaten.csv", "mitglieder/mitglieder.csv", "mitglieder/mitglieder.xlsx", "termine/termine.ics", "abstimmungen/ergebnisse.html", "einwilligungen/einwilligungsnachweise.csv", "dokumente/Satzungen_Alt/satzung.pdf"]));
      expect(names.some((n) => n.startsWith("mitteilungen/"))).toBe(true);
      expect(names.every((n) => !n.includes("..") && !n.startsWith("/"))).toBe(true);
      expect(Buffer.from(entries["dokumente/Satzungen_Alt/satzung.pdf"]!).equals(pdf)).toBe(true);
      expect(Buffer.from(entries["verein/stammdaten.csv"]!).toString("utf8")).toContain(clubName);
      const html = Buffer.from(Object.entries(entries).find(([n]) => n.startsWith("mitteilungen/"))![1]).toString("utf8");
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;");

      const audits = await db.select().from(auditLog).where(and(eq(auditLog.clubId, clubId), eq(auditLog.eventType, "media.sensitive_access")));
      expect(audits.some((a) => (a.payload as { mediaId?: string }).mediaId === media!.id && (a.payload as { reason?: string }).reason === "club_archive")).toBe(true);
      expect((await db.select().from(auditLog).where(and(eq(auditLog.clubId, clubId), eq(auditLog.eventType, "club_archive.request")))).length).toBeGreaterThan(0);

      // The media route knows nothing about it: no signature, no download.
      expect((await call(plain.cookie, clubId, `archive-export/${exportId}/download`)).status).toBe(403);
      expect((await call(stranger.cookie, clubId, `archive-export/${exportId}/download`)).status).toBe(404);
      expect((await call(owner.cookie, clubId, `archive-export/${randomUUID()}/download`)).status).toBe(404);
      expect((await call(owner.cookie, clubId, "archive-export/not-a-uuid/download")).status).toBe(404);
    });

    it("fails with a short code when the archive is larger than the cap", async () => {
      const res = await call(owner.cookie, clubId, "archive-export", { method: "POST" });
      expect(res.status).toBe(202);
      const id = (await json(res)).data.id as string;
      process.env.ARCHIVE_EXPORT_MAX_BYTES = "2048";
      try {
        await fire(id);
      } finally {
        delete process.env.ARCHIVE_EXPORT_MAX_BYTES;
      }
      const [row] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, id));
      expect(row).toMatchObject({ status: "failed", errorCode: "archive_too_large", storageKey: null });
      expect((await json(await call(owner.cookie, clubId, "archive-export"))).data.downloadPath).toBeNull();
    });

    it("removes the file and the registry row when the archive expires (sweep) and keeps only the newest archive", async () => {
      const res = await call(owner.cookie, clubId, "archive-export", { method: "POST" });
      const id = (await json(res)).data.id as string;
      const [oldRow] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, exportId));
      await fire(id);
      // The earlier ready archive was replaced by the new one.
      const [replaced] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, exportId));
      expect(replaced).toMatchObject({ status: "expired", storageKey: null });
      expect(existsSync(path.join(UPLOADS_DIR, oldRow!.storageKey!))).toBe(false);

      const [fresh] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, id));
      expect(fresh!.status).toBe("ready");
      expect(existsSync(path.join(UPLOADS_DIR, fresh!.storageKey!))).toBe(true);
      await db.update(clubArchiveExports).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(clubArchiveExports.id, id));
      await handleArchiveSweep();
      const [after] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, id));
      expect(after).toMatchObject({ status: "expired", storageKey: null });
      expect(existsSync(path.join(UPLOADS_DIR, fresh!.storageKey!))).toBe(false);
      const [tomb] = await db.select().from(mediaFiles).where(eq(mediaFiles.storageKey, fresh!.storageKey!));
      expect(tomb!.deletedAt).toBeInstanceOf(Date);
      expect((await call(owner.cookie, clubId, `archive-export/${id}/download`)).status).toBe(404);
    });
  });

  it("keeps path segments inside the ZIP", () => {
    expect(safeSegment("../../etc/passwd")).toBe(".._.._etc_passwd");
    expect(safeSegment("..")).toBe("datei");
    expect(safeSegment("   ")).toBe("datei");
    expect(safeSegment("a/b\\c:d")).toBe("a_b_c_d");
  });
});
