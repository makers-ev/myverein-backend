import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import { and, eq, inArray, like, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { auth } from "../auth/auth.js";
import { member, organization, session, user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { auditLog } from "../db/schema/audit-log.js";
import { calendarFeedTokens } from "../db/schema/calendar-feed-tokens.js";
import { clubDeletionRequests, deletedClubs, slugReservations } from "../db/schema/club-deletion.js";
import { clubRegistrationDocuments, clubRegistrations } from "../db/schema/club-registrations.js";
import { messageDeliveries, pushTokens } from "../db/schema/communication.js";
import { documentFolders } from "../db/schema/documents.js";
import { jobs } from "../db/schema/jobs.js";
import { mediaFiles } from "../db/schema/media-files.js";
import { DEFAULT_DEMO_PASSWORD, type DemoOptions } from "../scripts/demo/context.js";
import { findClubBySlug, resetDemoClub } from "../scripts/demo/reset.js";
import { seedDemoClub } from "../scripts/seed-demo.js";
import { writeAudit } from "./audit.js";
import { cancelClubDeletion, requestClubDeletion } from "./club-deletion.js";
import { DELETION_STEPS, EXPLICIT_DELETION_TABLES, RESTRICT_TABLES, runClubDeletion, type DeletionStep } from "./club-deletion-job.js";
import { deletionWorker, fullTextScan } from "./club-deletion-test-support.js";
import { clubColumns, RETAINED_BY_DESIGN } from "./club-deletion-verify.js";
import { handleArchiveExport, requestArchiveExport } from "./club-archive.js";
import { createUploadedDocument } from "./documents.js";
import { isSlugReserved, slugHash, uniqueClubSlug } from "./club-slug.js";
import { deletionHash } from "./deletion-hash.js";
import { DOCUMENT_TYPES, MAX_DOCUMENT_BYTES, storeUpload } from "./media.js";
import { JobRegistry } from "./jobs/registry.js";
import { JobWorker } from "./jobs/worker.js";
import { EMAIL_JOB_TYPE, handleEmailDelivery, setMailSender } from "./notify/index.js";
import { UPLOADS_DIR } from "./storage.js";

/**
 * Wave 18 B4: the deletion job. Real Postgres. Contains the SCHEMA COMPLETENESS TEST (a table with a club column that is neither
 * cascading from the organization nor handled by the job fails the build), the end-to-end test over a fully seeded demo club,
 * the resume test (abort after every step) and the cancel test.
 */

const suffix = randomUUID().slice(0, 8);
const PDF = Buffer.from("%PDF-1.4\n%deletion test\n");

type Row = Record<string, unknown>;
const rowsOf = async (query: ReturnType<typeof sql>): Promise<Row[]> => (await db.execute(query)).rows as Row[];

/** Column names (per table) with a foreign key to `organization(id)` that cascades. */
async function cascadingColumns(): Promise<Set<string>> {
  const rows = await rowsOf(sql`
    SELECT c.conrelid::regclass::text AS "table", a.attname AS "column"
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.contype = 'f' AND c.confrelid = 'public.organization'::regclass AND c.confdeltype = 'c'`);
  return new Set(rows.map((r) => `${String(r.table).replace(/"/g, "")}.${String(r.column)}`));
}

/** Rows that still reference the club, per table (zero counts left out). */
async function referencing(clubId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const { table, column } of await clubColumns()) {
    const [row] = await rowsOf(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE ${sql.identifier(column)} = ${clubId}`);
    if (Number(row?.n) > 0) out[`${table}.${column}`] = Number(row?.n);
  }
  return out;
}

describe("schema completeness (Wave 18 B4, R3)", () => {
  it("every table with a club column cascades from the organization or is handled / retained by the deletion job", async () => {
    const cascading = await cascadingColumns();
    const known = new Set([...Object.keys(EXPLICIT_DELETION_TABLES), ...Object.keys(RETAINED_BY_DESIGN), "session"]);
    const unhandled = (await clubColumns()).filter((c) => !cascading.has(`${c.table}.${c.column}`) && !known.has(c.table)).map((c) => `${c.table}.${c.column}`);
    // A new table with a club_id that is neither a cascade nor in EXPLICIT_DELETION_TABLES (club-deletion-job.ts) lands here.
    expect(unhandled).toEqual([]);
    // No stale entries either: every listed table exists and really has such a column.
    const existing = new Set((await clubColumns()).map((c) => c.table));
    for (const table of [...Object.keys(EXPLICIT_DELETION_TABLES), ...Object.keys(RETAINED_BY_DESIGN)]) expect(existing.has(table), `${table} is listed but has no club column`).toBe(true);
  });

  it("every RESTRICT / NO ACTION reference of the database is known to the job (the cascade of the organization would be refused)", async () => {
    const rows = await rowsOf(sql`
      SELECT c.conrelid::regclass::text AS "table", a.attname AS "column"
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'f' AND c.confdeltype IN ('a', 'r')`);
    const found = rows.map((r) => `${String(r.table).replace(/"/g, "")}.${String(r.column)}`).sort();
    expect(found).toEqual(Object.keys(RESTRICT_TABLES).sort());
  });

  it("the tombstone holds metadata only: no name, address or slug in plain text", async () => {
    const rows = await rowsOf(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'deleted_clubs' ORDER BY column_name`);
    expect(rows.map((r) => r.column_name)).toEqual(["deleted_at", "file_count", "id", "member_count", "request_id", "requested_by_hash", "slug_hash"]);
  });
});

describe("club deletion job end to end (Wave 18 B4)", () => {
  const opts: DemoOptions = {
    slug: `demo-deljob-${suffix}`,
    clubName: `Löschtest Sportverein ${suffix} e.V.`,
    emailDomain: `deljob-${suffix}.demo.myverein.local`,
    password: DEFAULT_DEMO_PASSWORD,
    reset: false,
    force: false,
    quiet: true,
    platformData: false,
  };
  let clubId = "";
  let ownerUserId = "";
  let sharedClubId = "";
  let strangerId = "";
  let sharedUserId = "";
  let registrationId = "";
  let regFileKey = "";
  let requestId = "";
  const bystanderId = `bystander-${suffix}`;
  const files: string[] = [];
  let demoUserCount = 0;
  let memberCountBefore = 0;
  let sharedBefore: Record<string, number> = {};
  let bystanderBefore: Record<string, number> = {};

  beforeAll(async () => {
    const result = await seedDemoClub(opts);
    clubId = result.clubId;
    const [owner] = await db.select({ userId: member.userId }).from(member).where(and(eq(member.organizationId, clubId), eq(member.role, "owner")));
    ownerUserId = owner!.userId;
    // A second club that shares one account with the demo club, and a bystander club nobody touches.
    strangerId = (await auth.api.createUser({ body: { email: `stranger-${suffix}@example.com`, password: DEFAULT_DEMO_PASSWORD, name: "Stranger" } })).user.id;
    sharedClubId = (await auth.api.createOrganization({ body: { name: `Shared ${suffix}`, slug: `shared-${suffix}`, userId: strangerId } }))!.id;
    const demoUsers = await db.select({ id: user.id }).from(user).where(like(user.email, `%@${opts.emailDomain}`));
    demoUserCount = demoUsers.length;
    sharedUserId = demoUsers.find((u) => u.id !== ownerUserId)!.id;
    await auth.api.addMember({ body: { userId: sharedUserId, organizationId: sharedClubId, role: "member" } });
    await db.insert(organization).values({ id: bystanderId, name: "Bystander e.V.", slug: `bystander-${suffix}`, createdAt: new Date() });
    sharedBefore = await referencing(sharedClubId);
    bystanderBefore = await referencing(bystanderId);

    // Things around the club that the cascade does not reach: sessions, tokens, queue, archive ZIP, registration with evidence.
    const sessionToken = `sess-${suffix}`;
    await db.insert(session).values({ id: sessionToken, token: sessionToken, userId: ownerUserId, expiresAt: new Date(Date.now() + 3_600_000), updatedAt: new Date(), activeOrganizationId: clubId });
    const ownerMember = (await db.query.member.findFirst({ where: and(eq(member.organizationId, clubId), eq(member.userId, ownerUserId)) }))!;
    await db.insert(calendarFeedTokens).values({ clubId, memberId: ownerMember.id, tokenHash: createHash("sha256").update(`feed-${suffix}`).digest("hex") });
    await db.insert(pushTokens).values([
      { userId: ownerUserId, token: `ExponentPushToken[owner-${suffix}]`, platform: "ios" },
      { userId: sharedUserId, token: `ExponentPushToken[shared-${suffix}]`, platform: "ios" },
    ]);
    await db.insert(jobs).values({ type: "some_club_job", payload: { clubId }, status: "queued", dedupeKey: `deljob-${suffix}` });
    const archive = await requestArchiveExport({ clubId, userId: ownerUserId });
    await handleArchiveExport({ id: "x", type: "club_archive_export", payload: { exportId: archive.id }, attempt: 1, maxAttempts: 1 });
    registrationId = randomUUID();
    await db.insert(clubRegistrations).values({ id: registrationId, userId: ownerUserId, clubName: opts.clubName, legalForm: "e_v", registerCourt: "Amtsgericht Test", registerNumber: "VR 1", street: "Weg 1", postalCode: "12345", city: "Teststadt", status: "approved", clubId, reviewNote: "geprüft", reviewedAt: new Date() });
    const stored = await storeUpload({ file: new File([PDF], "register.pdf", { type: "application/pdf" }), clubId: null, storagePrefix: `registrations/${registrationId}`, kind: "document", allowedTypes: DOCUMENT_TYPES, maxBytes: MAX_DOCUMENT_BYTES, sensitive: true, owner: { type: "club_registration", id: registrationId } });
    regFileKey = stored.storageKey;
    await db.insert(clubRegistrationDocuments).values({ registrationId, kind: "registerauszug", storageKey: regFileKey, filename: "register.pdf", mimeType: "application/pdf", sizeBytes: PDF.length });
    // A file that never got a registry row (stray) below the club prefix.
    for (const row of await db.select({ key: mediaFiles.storageKey }).from(mediaFiles).where(eq(mediaFiles.clubId, clubId))) files.push(row.key);
    memberCountBefore = (await db.execute(sql`SELECT count(*)::int AS n FROM club_members WHERE club_id = ${clubId}`)).rows[0]!.n as number;
  }, 120_000);

  afterAll(async () => {
    const found = await findClubBySlug(opts.slug);
    if (found) await resetDemoClub(opts, found);
    await db.delete(organization).where(inArray(organization.id, [sharedClubId, bystanderId]));
    await db.delete(clubRegistrations).where(eq(clubRegistrations.id, registrationId));
    await db.delete(jobs).where(like(jobs.dedupeKey, `%${suffix}%`));
    await db.delete(user).where(like(user.email, `%@${opts.emailDomain}`));
    await db.delete(user).where(eq(user.id, strangerId));
    await db.delete(slugReservations).where(eq(slugReservations.slugHash, slugHash(opts.slug)));
    if (requestId) {
      await db.delete(deletedClubs).where(eq(deletedClubs.requestId, requestId));
      await db.delete(clubDeletionRequests).where(eq(clubDeletionRequests.id, requestId));
    }
  }, 60_000);

  it("leaves a lot behind to be deleted (sanity of the seed)", async () => {
    const before = await referencing(clubId);
    expect(Object.keys(before).length).toBeGreaterThan(30);
    expect(before["media_files.club_id"]).toBeGreaterThan(5);
    expect(before["audit_log.club_id"]).toBeGreaterThan(0);
    expect(before["consent_records.club_id"]).toBeGreaterThan(0);
    expect(before["document_folders.club_id"]).toBeGreaterThan(0);
    expect(before["form_submissions.club_id"]).toBeGreaterThan(0);
    expect(files.length).toBeGreaterThan(5);
    expect(files.every((key) => existsSync(path.join(UPLOADS_DIR, key)))).toBe(true);
  });

  it("is not due before the date, and a crash after the files step resumes without redoing or losing anything", async () => {
    const request = await requestClubDeletion({ clubId, userId: ownerUserId, reason: "interne Notiz" });
    requestId = request.id;
    await deletionWorker(requestId).drain(); // the announcement: many stored messages with the club name
    expect(await db.select().from(messageDeliveries).where(eq(messageDeliveries.refId, requestId))).not.toHaveLength(0);
    expect(await runClubDeletion(requestId)).toBe("skipped"); // grace period still running
    await db.update(clubDeletionRequests).set({ scheduledFor: new Date(Date.now() - 1000) }).where(eq(clubDeletionRequests.id, requestId));

    await expect(
      runClubDeletion(requestId, {
        afterStep: (step) => {
          if (step === "files") throw new Error("simulated crash");
        },
      }),
    ).rejects.toThrow("step files: Error");
    const [mid] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, requestId));
    expect(mid).toMatchObject({ status: "deleting", step: "files", attempts: 1 });
    expect(mid!.lastError).toBe("step files: Error"); // class and step only, no message
    expect(mid!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    expect(mid!.snapshot).toMatchObject({ clubName: opts.clubName, memberCount: memberCountBefore });
    // The files are gone already, the club is still there and locked for everybody.
    expect(files.some((key) => existsSync(path.join(UPLOADS_DIR, key)))).toBe(false);
    expect(await db.query.organization.findFirst({ where: eq(organization.id, clubId) })).toBeTruthy();
    expect((await db.select().from(session).where(eq(session.activeOrganizationId, clubId))).length).toBe(0);
    // The person stays signed in (a second club may exist), only the active club is gone.
    expect((await db.select().from(session).where(eq(session.id, `sess-${suffix}`)))[0]).toMatchObject({ userId: ownerUserId, activeOrganizationId: null });
    await expect(cancelClubDeletion({ clubId, userId: ownerUserId })).rejects.toMatchObject({ details: { code: "deletion_running" } });
  }, 120_000);

  it("finishes on the second run: no row, file or audit entry references the club any more", async () => {
    expect(await runClubDeletion(requestId)).toBe("done");
    expect(await runClubDeletion(requestId)).toBe("skipped"); // done: nothing to do again

    expect(await db.query.organization.findFirst({ where: eq(organization.id, clubId) })).toBeUndefined();
    const left = await referencing(clubId);
    // Only the deletion log itself keeps the id (decision D8, metadata only).
    expect(Object.keys(left).filter((k) => !Object.keys(RETAINED_BY_DESIGN).includes(k.split(".")[0]!))).toEqual([]);
    // Audit: not by club, not by subject, not mentioned in any payload.
    expect(await db.select().from(auditLog).where(eq(auditLog.clubId, clubId))).toHaveLength(0);
    expect(await db.select().from(auditLog).where(eq(auditLog.subjectId, clubId))).toHaveLength(0);
    expect((await rowsOf(sql`SELECT count(*)::int AS n FROM audit_log WHERE payload::text LIKE ${"%" + clubId + "%"}`))[0]!.n).toBe(0);
    // Files: registry, disk (club prefix and registration evidence), queue, sessions, tokens.
    expect(await db.select().from(mediaFiles).where(eq(mediaFiles.clubId, clubId))).toHaveLength(0);
    expect(files.some((key) => existsSync(path.join(UPLOADS_DIR, key)))).toBe(false);
    expect(existsSync(path.join(UPLOADS_DIR, clubId))).toBe(false);
    expect(existsSync(path.join(UPLOADS_DIR, regFileKey))).toBe(false);
    expect(await db.select().from(mediaFiles).where(eq(mediaFiles.storageKey, regFileKey))).toHaveLength(0);
    expect((await rowsOf(sql`SELECT count(*)::int AS n FROM jobs WHERE payload::text LIKE ${"%" + clubId + "%"}`))[0]!.n).toBe(0);
    expect(await db.select().from(session).where(eq(session.activeOrganizationId, clubId))).toHaveLength(0);
    // Push tokens: the account that is only in this club lost them, the one in a second club keeps its device.
    expect(await db.select().from(pushTokens).where(eq(pushTokens.userId, ownerUserId))).toHaveLength(0);
    expect(await db.select().from(pushTokens).where(eq(pushTokens.userId, sharedUserId))).toHaveLength(1);
  }, 120_000);

  it("anonymises the founding application (legal form and dates stay) and deletes its evidence", async () => {
    const [reg] = await db.select().from(clubRegistrations).where(eq(clubRegistrations.id, registrationId));
    expect(reg).toMatchObject({ userId: null, clubId: null, clubName: "(gelöscht)", legalForm: "e_v", status: "approved", street: "", postalCode: "", city: "", registerCourt: null, registerNumber: null, reviewNote: null });
    expect(reg!.anonymizedAt).toBeInstanceOf(Date);
    expect(reg!.reviewedAt).toBeInstanceOf(Date);
    expect(await db.select().from(clubRegistrationDocuments).where(eq(clubRegistrationDocuments.registrationId, registrationId))).toHaveLength(0);
  });

  it("keeps accounts, a second club and bystanders; members without an account vanish with the club", async () => {
    expect((await db.select().from(user).where(like(user.email, `%@${opts.emailDomain}`))).length).toBe(demoUserCount);
    expect(await db.query.member.findFirst({ where: and(eq(member.organizationId, sharedClubId), eq(member.userId, sharedUserId)) })).toBeTruthy();
    expect(await referencing(sharedClubId)).toEqual({ ...sharedBefore, ...(await referencing(sharedClubId)) });
    expect(await referencing(sharedClubId)).toEqual(sharedBefore);
    expect(await referencing(bystanderId)).toEqual(bystanderBefore);
    expect(await db.query.organization.findFirst({ where: eq(organization.id, bystanderId) })).toBeTruthy();
    expect((await db.execute(sql`SELECT count(*)::int AS n FROM club_members WHERE club_id = ${clubId}`)).rows[0]!.n).toBe(0);
  });

  it("writes the deletion log (metadata only), reserves the slug and queues the confirmation", async () => {
    const [request] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, requestId));
    expect(request).toMatchObject({ status: "deleted", step: "finalize", reason: null, snapshot: null, lastError: null, lockedUntil: null });
    expect(request!.executedAt).toBeInstanceOf(Date);
    const [tomb] = await db.select().from(deletedClubs).where(eq(deletedClubs.requestId, requestId));
    expect(tomb).toMatchObject({ slugHash: slugHash(opts.slug), memberCount: memberCountBefore, requestedByHash: deletionHash("account", ownerUserId) });
    expect(tomb!.fileCount).toBeGreaterThan(5);
    expect(JSON.stringify(tomb)).not.toContain(opts.slug);
    expect(JSON.stringify(tomb)).not.toContain(opts.clubName);

    const [reservation] = await db.select().from(slugReservations).where(eq(slugReservations.slugHash, slugHash(opts.slug)));
    const months = (reservation!.until.getTime() - Date.now()) / 86_400_000 / 30.4;
    expect(months).toBeGreaterThan(11.5);
    expect(months).toBeLessThan(12.5);
    expect(await isSlugReserved(db, opts.slug)).toBe(true);
    expect(await uniqueClubSlug(db, opts.slug)).not.toBe(opts.slug);

    const [confirm] = await db.select().from(jobs).where(eq(jobs.dedupeKey, `club_deletion_notify:${requestId}:confirmation`));
    expect(confirm).toMatchObject({ type: "club_deletion_notify", payload: { kind: "confirmation", protocolId: tomb!.id } });
    const [event] = await db.select().from(auditLog).where(and(eq(auditLog.eventType, "club_deletion.execute"), eq(auditLog.subjectId, requestId)));
    expect(event).toMatchObject({ clubId: null, payload: { requestId, memberCount: memberCountBefore } });

    // The confirmation goes out through the real queue: afterwards neither its job nor the stored mail knows the club.
    await deletionWorker(requestId).drain();
    const registry = new JobRegistry();
    registry.registerJob(EMAIL_JOB_TYPE, handleEmailDelivery);
    setMailSender(async () => undefined);
    await new JobWorker({ registry, only: sql`${jobs.payload}->>'deliveryId' IN (SELECT id::text FROM message_deliveries WHERE ref_id = ${requestId})` }).drain();
    setMailSender(null);
    expect((await db.select().from(messageDeliveries).where(eq(messageDeliveries.refId, requestId))).filter((d) => d.eventKey === "club_deletion.confirmed").map((d) => d.status).sort()).toEqual(["sent", "sent"]);
  });

  it("no column of any table mentions the club any more: full-text scan for its id, name and slug", async () => {
    // Allowed on purpose: the request row itself keeps the plain club id (the deletion log, `RETAINED_BY_DESIGN`). Nothing else, and
    // nothing at all for the name and the slug (the log knows the slug only as a keyed hash).
    expect(await fullTextScan([clubId])).toEqual({ club_deletion_requests: 1 });
    expect(await fullTextScan([opts.clubName])).toEqual({});
    expect(await fullTextScan([opts.slug])).toEqual({});
    // The scan finds things at all: the shared club is still everywhere.
    expect(Object.keys(await fullTextScan([sharedClubId]))).toEqual(expect.arrayContaining(["member", "organization"]));
    await db.delete(auditLog).where(and(eq(auditLog.eventType, "club_deletion.execute"), eq(auditLog.subjectId, requestId)));
  }, 60_000);
});

describe("club deletion job: resume and cancel (Wave 18 B4)", () => {
  const clubIds: string[] = [];
  const userIds: string[] = [];

  afterAll(async () => {
    for (const id of clubIds) {
      const [req] = await db.select({ id: clubDeletionRequests.id }).from(clubDeletionRequests).where(eq(clubDeletionRequests.clubId, id));
      if (req) {
        await db.delete(deletedClubs).where(eq(deletedClubs.requestId, req.id));
        await db.delete(clubDeletionRequests).where(eq(clubDeletionRequests.id, req.id));
      }
      await db.delete(organization).where(eq(organization.id, id));
      await db.delete(slugReservations).where(eq(slugReservations.slugHash, slugHash(`resume-${id}`)));
    }
    await db.delete(jobs).where(like(jobs.dedupeKey, `%resume-${suffix}%`));
    for (const id of userIds) await db.delete(user).where(eq(user.id, id));
    await closeDatabase();
  }, 60_000);

  /** A small club with the things the steps care about: nested folders with a document, a job, an audit entry, a session. */
  async function smallClub(label: string) {
    const owner = (await auth.api.createUser({ body: { email: `resume-${label}-${suffix}@example.com`, password: DEFAULT_DEMO_PASSWORD, name: `Owner ${label}` } })).user.id;
    userIds.push(owner);
    const slug = `resume-${label}-${suffix}`;
    const id = (await auth.api.createOrganization({ body: { name: `Resume ${label} ${suffix}`, slug, userId: owner } }))!.id;
    clubIds.push(id);
    const parent = (await db.insert(documentFolders).values({ clubId: id, name: "A" }).returning())[0]!;
    await db.insert(documentFolders).values({ clubId: id, name: "B", parentId: parent.id });
    await createUploadedDocument({ clubId: id, scope: "verein", folderId: parent.id, ownerClubMemberId: null, docType: "upload", title: "Doc", file: new File([PDF], "doc.pdf", { type: "application/pdf" }), uploadedBy: owner });
    await db.insert(jobs).values({ type: "some_club_job", payload: { clubId: id }, status: "queued", dedupeKey: `resume-${suffix}-${label}` });
    await writeAudit(db, { eventType: "club_setup.update", clubId: id, actorUserId: owner, payload: { clubId: id } });
    const request = await requestClubDeletion({ clubId: id, userId: owner, reason: null });
    await db.update(clubDeletionRequests).set({ scheduledFor: new Date(Date.now() - 1000) }).where(eq(clubDeletionRequests.id, request.id));
    return { id, owner, slug, requestId: request.id };
  }

  for (const step of DELETION_STEPS) {
    it(`a crash after the step "${step}" is resumed by the next run`, async () => {
      const c = await smallClub(step);
      let crashed = false;
      await expect(
        runClubDeletion(c.requestId, {
          afterStep: (done: DeletionStep) => {
            if (done === step) {
              crashed = true;
              throw new Error(`crash after ${step}`);
            }
          },
        }),
      ).rejects.toThrow(`step ${step}: Error`);
      expect(crashed).toBe(true);
      const [mid] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, c.requestId));
      // The last step is persisted inside the final transaction: a crash right after it finds the request already deleted.
      expect(mid!.status).toBe(step === "finalize" ? "deleted" : "deleting");
      expect(mid!.attempts).toBe(1); // counted when the run starts
      if (step !== "finalize") expect(mid!.step).toBe(step);

      await runClubDeletion(c.requestId);
      const [done] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, c.requestId));
      expect(done).toMatchObject({ status: "deleted", lastError: null });
      expect(await db.query.organization.findFirst({ where: eq(organization.id, c.id) })).toBeUndefined();
      expect(Object.keys(await referencing(c.id)).filter((k) => !k.startsWith("club_deletion_requests."))).toEqual([]);
      expect(await db.select().from(deletedClubs).where(eq(deletedClubs.requestId, c.requestId))).toHaveLength(1); // exactly one tombstone, however often it ran
    }, 60_000);
  }

  it("a deletion that was cancelled in the grace period changes nothing and the job refuses to run it", async () => {
    const c = await smallClub("cancel");
    const snapshotOf = async () => ({ refs: await referencing(c.id), org: await db.query.organization.findFirst({ where: eq(organization.id, c.id) }) });
    const before = await snapshotOf();
    await cancelClubDeletion({ clubId: c.id, userId: c.owner });
    expect(await runClubDeletion(c.requestId)).toBe("skipped");
    const [row] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, c.requestId));
    expect(row).toMatchObject({ status: "cancelled", step: null, snapshot: null, attempts: 0 });
    const after = await snapshotOf();
    // Everything but the cancelled request itself and the audit trail entries of the cancel are as they were.
    const strip = (r: Record<string, number>) => Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith("audit_log.") && !k.startsWith("club_deletion_requests.") && !k.startsWith("jobs.")));
    expect(strip(after.refs)).toEqual(strip(before.refs));
    expect(after.org).toEqual(before.org);
    expect((await db.select().from(deletedClubs).where(eq(deletedClubs.requestId, c.requestId))).length).toBe(0);
  });

  it("a request that was cancelled before the job started is never run", async () => {
    const c = await smallClub("race");
    const [due] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, c.requestId));
    expect(due!.status).toBe("requested");
    await db.update(clubDeletionRequests).set({ status: "cancelled", cancelledAt: new Date() }).where(eq(clubDeletionRequests.id, c.requestId));
    expect(await runClubDeletion(c.requestId)).toBe("skipped");
    expect(await db.query.organization.findFirst({ where: eq(organization.id, c.id) })).toBeTruthy();
    expect(await db.select().from(clubDeletionRequests).where(and(eq(clubDeletionRequests.id, c.requestId), eq(clubDeletionRequests.status, "cancelled")))).toHaveLength(1);
  });

  it("a request on hold is never run", async () => {
    const c = await smallClub("hold");
    await db.update(clubDeletionRequests).set({ status: "on_hold" }).where(eq(clubDeletionRequests.id, c.requestId));
    expect(await runClubDeletion(c.requestId)).toBe("skipped");
    expect(await db.query.organization.findFirst({ where: eq(organization.id, c.id) })).toBeTruthy();
  });

  it("only one runner at a time holds the lease", async () => {
    const c = await smallClub("lease");
    await db.update(clubDeletionRequests).set({ lockedUntil: new Date(Date.now() + 60_000) }).where(eq(clubDeletionRequests.id, c.requestId));
    expect(await runClubDeletion(c.requestId)).toBe("busy");
    await db.update(clubDeletionRequests).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(clubDeletionRequests.id, c.requestId));
    expect(await runClubDeletion(c.requestId)).toBe("done");
  });
});
