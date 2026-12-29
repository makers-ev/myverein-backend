import { strToU8, Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { and, asc, eq, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";

import { organization } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { ballots } from "../db/schema/assembly.js";
import { calendars } from "../db/schema/calendars.js";
import { clubArchiveExports, type ClubArchiveExportRow } from "../db/schema/club-archive.js";
import { clubMembers, memberCategories } from "../db/schema/club-members.js";
import { clubSettings } from "../db/schema/club-settings.js";
import { clubAnnouncements } from "../db/schema/communication.js";
import { departments } from "../db/schema/departments.js";
import { documentFolders, documentVersions, documents } from "../db/schema/documents.js";
import { events } from "../db/schema/events.js";
import { formSubmissions, forms } from "../db/schema/forms.js";
import { ARCHIVE_OWNER, mediaFiles } from "../db/schema/media-files.js";
import { meetings } from "../db/schema/meetings.js";
import { consentPurposes, consentRecords, consentTexts } from "../db/schema/privacy.js";
import { writeAudit } from "./audit.js";
import { isClubBeingDeleted } from "./club-deletion-state.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { clubTimezone } from "./event-notify.js";
import { buildIcs } from "./ics.js";
import { enqueue } from "./jobs/queue.js";
import type { JobContext } from "./jobs/registry.js";
import { logger } from "./logger.js";
import { ArchiveTooLargeError, deleteMedia, findMediaByKey, maxArchiveBytes, readRegisteredFile, storeClubArchive } from "./media.js";
import { buildCsv, CSV_BOM } from "./member-csv.js";
import { exportMinutes } from "./minutes.js";
import { safeErrorSummary } from "./safe-error.js";
import { buildXlsx } from "./xlsx.js";

/**
 * Club archive (Wave 18 B3): one ZIP with the club's data, built by the job `club_archive_export` and stored ONLY through the
 * media layer (`storeClubArchive`: sensitive, private, streamed with an audit entry). Contents: members (CSV + XLSX), club
 * documents with their folder structure (original files), minutes, announcements, events (ICS), ballot results, forms with
 * answers, consent evidence, master data. Documents are the club archive ones (scope `verein`); personal storage of members is
 * not part of it (gap, see README).
 */

export const ARCHIVE_EXPORT_JOB_TYPE = "club_archive_export";
export const ARCHIVE_SWEEP_JOB_TYPE = "club_archive_sweep";
export const ARCHIVE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Days a finished archive stays downloadable (`ARCHIVE_EXPORT_TTL_DAYS`, default 7). */
export function archiveTtlDays(): number {
  const n = Number(process.env.ARCHIVE_EXPORT_TTL_DAYS);
  return Number.isFinite(n) && n >= 1 ? Math.min(30, Math.floor(n)) : 7;
}

// --- request / read model ----------------------------------------------------------------------------------------------

export async function requestArchiveExport(args: { clubId: string; userId: string }): Promise<ClubArchiveExportRow> {
  const row = await db.transaction(async (tx) => {
    // One build at a time per club (advisory lock, released with the transaction).
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`club-archive:${args.clubId}`}, 0))`);
    // A build whose process died for good must not block the club (the hourly sweep does the same).
    await failAbandonedExports(tx, args.clubId);
    const [active] = await tx
      .select({ id: clubArchiveExports.id })
      .from(clubArchiveExports)
      .where(and(eq(clubArchiveExports.clubId, args.clubId), inArray(clubArchiveExports.status, ["queued", "running"])))
      .limit(1);
    if (active) throw new ConflictError("An archive is already being prepared", { details: { code: "archive_in_progress" } });
    const [created] = await tx.insert(clubArchiveExports).values({ clubId: args.clubId, requestedBy: args.userId }).returning();
    await writeAudit(tx, { eventType: "club_archive.request", subjectId: created!.id, actorUserId: args.userId, clubId: args.clubId, payload: { clubId: args.clubId, exportId: created!.id } });
    await enqueue({ type: ARCHIVE_EXPORT_JOB_TYPE, payload: { exportId: created!.id }, dedupeKey: `${ARCHIVE_EXPORT_JOB_TYPE}:${created!.id}`, maxAttempts: 2 }, tx);
    return created!;
  });
  return row;
}

export async function latestArchiveExport(clubId: string): Promise<ClubArchiveExportRow | null> {
  const [row] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.clubId, clubId)).orderBy(sql`${clubArchiveExports.createdAt} DESC`).limit(1);
  return row ?? null;
}

export async function archiveExportOf(clubId: string, id: string): Promise<ClubArchiveExportRow> {
  const [row] = await db.select().from(clubArchiveExports).where(and(eq(clubArchiveExports.clubId, clubId), eq(clubArchiveExports.id, id))).limit(1);
  if (!row) throw new NotFoundError("Archive not found");
  return row;
}

/** Never carries the storage key; `downloadPath` is an API path (needs the session and the permission again), not a file URL. */
export function shapeArchiveExport(row: ClubArchiveExportRow) {
  const downloadable = row.status === "ready" && row.expiresAt !== null && row.expiresAt.getTime() > Date.now();
  return {
    id: row.id,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    sizeBytes: row.sizeBytes,
    fileCount: row.fileCount,
    errorCode: row.errorCode,
    downloadPath: downloadable ? `/clubs/${row.clubId}/archive-export/${row.id}/download` : null,
  };
}

// --- builder helpers ---------------------------------------------------------------------------------------------------

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const page = (title: string, body: string): string =>
  `<!doctype html>\n<html lang="de"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font-family:sans-serif;max-width:48rem;margin:2rem auto;padding:0 1rem;line-height:1.5}pre{white-space:pre-wrap;font-family:inherit}table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:.25rem .5rem;text-align:left}</style></head><body>\n<h1>${escapeHtml(title)}</h1>\n${body}\n</body></html>\n`;
const csvFile = (header: string[], rows: Array<Array<string | number | null | undefined>>): Uint8Array => strToU8(CSV_BOM + buildCsv(header, rows));
const iso = (d: Date | null | undefined): string => (d ? d.toISOString() : "");
const day = (d: Date | null | undefined): string => (d ? d.toISOString().slice(0, 10) : "ohne-datum");

/** One path segment that cannot climb out of the ZIP: no separators, no control characters, never `.` / `..`, bounded. */
export function safeSegment(value: string, fallback = "datei"): string {
  const cleaned = Array.from(value.replace(/[\\/:*?"<>|]/g, "_"))
    .filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)
    .join("")
    .trim()
    .slice(0, 120);
  return cleaned === "" || cleaned === "." || cleaned === ".." ? fallback : cleaned;
}

/** The deletion of the club started: the build stops and leaves nothing behind. */
class ArchiveAbortedError extends Error {}

/** Writes the ZIP entry by entry to `write` (the media layer): only the entry at hand is in memory, never the whole archive. */
class ArchiveBuilder {
  private bytes = 0;
  private readonly used = new Set<string>();
  private readonly pending: Uint8Array[] = [];
  private failure: Error | null = null;
  private readonly zip = new Zip((err, chunk) => {
    if (err) this.failure = err;
    else this.pending.push(chunk);
  });
  documentFiles = 0;

  constructor(
    private readonly clubId: string,
    private readonly write: (chunk: Uint8Array) => Promise<void>,
  ) {}

  async add(path: string, data: Uint8Array, opts: { store?: boolean } = {}): Promise<void> {
    this.bytes += data.length;
    if (this.bytes > maxArchiveBytes()) throw new ArchiveTooLargeError();
    let name = path;
    for (let i = 2; this.used.has(name.toLowerCase()); i++) name = path.replace(/(\.[^./]*)?$/, (ext) => `-${i}${ext ?? ""}`);
    this.used.add(name.toLowerCase());
    const entry = opts.store ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 6 });
    this.zip.add(entry);
    entry.push(data, true);
    await this.flush();
  }

  async addText(path: string, text: string): Promise<void> {
    await this.add(path, strToU8(text));
  }

  /** Called between the entries: a deletion that has started must not wait for the rest of a long build. */
  async checkpoint(): Promise<void> {
    if (await isClubBeingDeleted(this.clubId)) throw new ArchiveAbortedError();
  }

  async finish(): Promise<void> {
    this.zip.end();
    await this.flush();
  }

  private async flush(): Promise<void> {
    for (let chunk = this.pending.shift(); chunk; chunk = this.pending.shift()) await this.write(chunk);
    if (this.failure) throw this.failure;
  }
}

// --- sections ----------------------------------------------------------------------------------------------------------

async function addMasterData(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const [club] = await db.select().from(organization).where(eq(organization.id, clubId)).limit(1);
  if (!club) throw new NotFoundError("Club not found");
  const [settings] = await db.select().from(clubSettings).where(eq(clubSettings.clubId, clubId)).limit(1);
  const depts = await db.select({ name: departments.name }).from(departments).where(eq(departments.clubId, clubId)).orderBy(asc(departments.name));
  const categories = await db.select({ name: memberCategories.name, archivedAt: memberCategories.archivedAt }).from(memberCategories).where(eq(memberCategories.clubId, clubId)).orderBy(asc(memberCategories.sortOrder));
  await zip.add(
    "verein/stammdaten.csv",
    csvFile(["Feld", "Wert"], [
      ["Name", club.name],
      ["Kurzname", club.slug],
      ["Angelegt am", iso(club.createdAt)],
      ["Zeitzone", settings?.timezone ?? ""],
      ["Anschrift (Briefkopf)", settings?.letterheadAddress ?? ""],
      ["Registereintrag", settings?.letterheadRegister ?? ""],
      ["Vertretungsberechtigte", settings?.letterheadRepresentatives ?? ""],
      ["Kontakt", settings?.letterheadContact ?? ""],
      ["Datenschutzverantwortliche Stelle", settings?.privacyController ?? ""],
      ["Datenschutzkontakt", settings?.privacyContact ?? ""],
    ]),
  );
  await zip.add("verein/abteilungen.csv", csvFile(["Abteilung"], depts.map((d) => [d.name])));
  await zip.add("verein/mitgliedskategorien.csv", csvFile(["Kategorie", "Archiviert am"], categories.map((c) => [c.name, iso(c.archivedAt)])));
}

async function addMembers(zip: ArchiveBuilder, clubId: string): Promise<number> {
  const rows = await db
    .select({ m: clubMembers, category: memberCategories.name })
    .from(clubMembers)
    .leftJoin(memberCategories, eq(memberCategories.id, clubMembers.categoryId))
    .where(eq(clubMembers.clubId, clubId))
    .orderBy(asc(clubMembers.lastName), asc(clubMembers.displayName));
  const header = ["Mitgliedsnummer", "Name", "Vorname", "Nachname", "Geburtsdatum", "Straße", "PLZ", "Ort", "Telefon", "E-Mail", "Notfallkontakt", "Notfalltelefon", "Status", "Kategorie", "Eintritt", "Austritt", "Austrittsgrund"];
  const data = rows.map(({ m, category }) => [m.memberNumber, m.displayName, m.firstName, m.lastName, m.birthDate, m.street, m.postalCode, m.city, m.phone, m.contactEmail, m.emergencyContactName, m.emergencyContactPhone, m.status, category, m.joinedAt, m.leftAt, m.exitReason]);
  await zip.add("mitglieder/mitglieder.csv", csvFile(header, data));
  await zip.add("mitglieder/mitglieder.xlsx", buildXlsx("Mitglieder", [header.map((h) => ({ text: h, bold: true })), ...data], header.map(() => 18)), { store: true });
  return rows.length;
}

async function addDocuments(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const folders = await db.select({ id: documentFolders.id, parentId: documentFolders.parentId, name: documentFolders.name }).from(documentFolders).where(eq(documentFolders.clubId, clubId));
  const byId = new Map(folders.map((f) => [f.id, f]));
  const pathOf = (folderId: string | null): string => {
    const parts: string[] = [];
    let current = folderId ? byId.get(folderId) : undefined;
    for (let guard = 0; current && guard < 50; guard++) {
      parts.unshift(safeSegment(current.name, "ordner"));
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return parts.join("/");
  };
  const rows = await db
    .select({ title: documents.title, folderId: documents.folderId, key: documentVersions.storageKey, filename: documentVersions.originalFilename, size: documentVersions.sizeBytes, versionNo: documentVersions.versionNo })
    .from(documents)
    .innerJoin(documentVersions, eq(documentVersions.id, documents.currentVersionId))
    .where(and(eq(documents.clubId, clubId), eq(documents.scope, "verein"), eq(documents.status, "aktiv")))
    .orderBy(asc(documents.title));
  const missing: string[] = [];
  for (const r of rows) {
    await zip.checkpoint();
    const file = await readRegisteredFile(clubId, r.key, Math.max(r.size, 1) + 1024);
    const dir = pathOf(r.folderId);
    const label = `${dir ? `${dir}/` : ""}${safeSegment(r.filename || r.title)}`;
    if (!file) {
      missing.push(label);
      continue;
    }
    await zip.add(`dokumente/${label}`, new Uint8Array(file.buffer), { store: true });
    zip.documentFiles += 1;
  }
  if (missing.length > 0) await zip.addText("dokumente/FEHLENDE-DATEIEN.txt", `Diese Dateien konnten nicht gelesen werden:\n${missing.join("\n")}\n`);
}

async function addMinutes(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const list = await db.select().from(meetings).where(eq(meetings.clubId, clubId)).orderBy(asc(meetings.scheduledAt));
  for (const meeting of list) {
    try {
      const { body } = await exportMinutes({ meeting, includeDrafts: true, includeNames: true, format: "html" });
      await zip.addText(`protokolle/${day(meeting.scheduledAt)}-${safeSegment(meeting.title, "sitzung")}.html`, body);
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err; // a meeting without minutes has nothing to export
    }
  }
}

async function addAnnouncements(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const list = await db.select().from(clubAnnouncements).where(and(eq(clubAnnouncements.clubId, clubId), ne(clubAnnouncements.status, "draft"))).orderBy(asc(clubAnnouncements.createdAt));
  for (const a of list) {
    const body = `<p><small>${escapeHtml(iso(a.sentAt ?? a.publishAt ?? a.createdAt))}${a.urgent ? " · dringend" : ""}</small></p>\n<pre>${escapeHtml(a.body)}</pre>`;
    await zip.addText(`mitteilungen/${day(a.sentAt ?? a.publishAt ?? a.createdAt)}-${safeSegment(a.title, "mitteilung")}.html`, page(a.title, body));
  }
}

async function addEvents(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const rows = await db
    .select({ e: events })
    .from(events)
    .innerJoin(calendars, eq(calendars.id, events.calendarId))
    .where(eq(calendars.clubId, clubId))
    .orderBy(asc(events.startsAt));
  const timezone = await clubTimezone(clubId);
  const ics = buildIcs(
    rows.map(({ e }) => ({ id: e.id, title: e.title, description: e.description, startsAt: e.startsAt, endsAt: e.endsAt, cancelled: e.cancelledAt !== null, allDay: e.allDay, updatedAt: e.updatedAt })),
    { calendarName: "Termine", timezone },
  );
  await zip.addText("termine/termine.ics", ics);
}

async function addBallotResults(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const list = await db
    .select()
    .from(ballots)
    .where(and(eq(ballots.clubId, clubId), inArray(ballots.status, ["closed", "counted", "finalized"])))
    .orderBy(asc(ballots.createdAt));
  // Only the frozen outcome: who voted how (open ballots) or the secret votes are never part of an export.
  const body = list
    .map((b) => `<section><h2>${escapeHtml(b.title)}</h2><p>Status: ${escapeHtml(b.status)}, Art: ${escapeHtml(b.kind)}, Verfahren: ${escapeHtml(b.mode)}, geschlossen: ${escapeHtml(iso(b.closedAt))}</p>${b.result ? `<pre>${escapeHtml(JSON.stringify(b.result, null, 2))}</pre>` : ""}${b.resultHash ? `<p>Prüfsumme: ${escapeHtml(b.resultHash)}</p>` : ""}</section>`)
    .join("\n");
  await zip.addText("abstimmungen/ergebnisse.html", page("Abstimmungsergebnisse", body || "<p>Keine abgeschlossenen Abstimmungen.</p>"));
}

async function addForms(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const list = await db.select().from(forms).where(eq(forms.clubId, clubId)).orderBy(asc(forms.name));
  for (const f of list) {
    const subs = await db.select().from(formSubmissions).where(and(eq(formSubmissions.formId, f.id), ne(formSubmissions.status, "draft"))).orderBy(asc(formSubmissions.createdAt));
    const keys = [...new Set(subs.flatMap((s) => Object.keys((s.answers ?? {}) as Record<string, unknown>)))].sort();
    const cell = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));
    await zip.add(
      `formulare/${safeSegment(f.name, "formular")}-antworten.csv`,
      csvFile(["Eingereicht am", "Status", "Für", ...keys], subs.map((s) => [iso(s.submittedAt ?? s.createdAt), s.status, s.onBehalfOf, ...keys.map((k) => cell((s.answers as Record<string, unknown>)[k]))])),
    );
  }
}

async function addConsents(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const rows = await db
    .select({ r: consentRecords, memberNumber: clubMembers.memberNumber, memberName: clubMembers.displayName, purpose: consentPurposes.name, version: consentTexts.version, textHash: consentTexts.sha256 })
    .from(consentRecords)
    .innerJoin(clubMembers, eq(clubMembers.id, consentRecords.clubMemberId))
    .innerJoin(consentPurposes, eq(consentPurposes.id, consentRecords.purposeId))
    .innerJoin(consentTexts, eq(consentTexts.id, consentRecords.textVersionId))
    .where(eq(consentRecords.clubId, clubId))
    .orderBy(asc(consentRecords.createdAt));
  await zip.add(
    "einwilligungen/einwilligungsnachweise.csv",
    csvFile(["Zeitpunkt", "Mitgliedsnummer", "Name", "Zweck", "Textversion", "Prüfsumme des Textes", "Aktion", "Gegeben von", "Beleg-Datum", "Beleg-Quelle"], rows.map((x) => [iso(x.r.createdAt), x.memberNumber, x.memberName, x.purpose, x.version, x.textHash, x.r.action, x.r.givenBy, x.r.proofDate, x.r.proofSource])),
  );
}

/** Writes the ZIP to `write` (cap: `ARCHIVE_EXPORT_MAX_BYTES`, `ArchiveTooLargeError` above it); returns the number of document files. */
async function buildClubArchive(clubId: string, write: (chunk: Uint8Array) => Promise<void>, now = new Date()): Promise<{ fileCount: number }> {
  const zip = new ArchiveBuilder(clubId, write);
  await addMasterData(zip, clubId);
  const members = await addMembers(zip, clubId);
  for (const section of [addDocuments, addMinutes, addAnnouncements, addEvents, addBallotResults, addForms, addConsents]) {
    await section(zip, clubId);
    await zip.checkpoint();
  }
  const ttl = archiveTtlDays();
  await zip.addText(
    "LIESMICH.txt",
    [
      `Vereinsarchiv von MyVerein, erstellt am ${now.toISOString().slice(0, 10)}.`,
      "",
      "Inhalt: verein/ (Stammdaten), mitglieder/ (CSV und Excel), dokumente/ (Originaldateien in der Ordnerstruktur des Vereins),",
      "protokolle/, mitteilungen/ und abstimmungen/ (HTML, zum Drucken oder als PDF speichern), termine/ (ICS), formulare/ (Antworten als CSV),",
      "einwilligungen/ (Nachweise als CSV).",
      "",
      `Mitglieder im Archiv: ${members}. Dokumentdateien: ${zip.documentFiles}.`,
      "Nicht enthalten: persönliche Ablagen einzelner Mitglieder, hochgeladene Dateien aus Formularen, Fotos.",
      "Diese Datei enthält personenbezogene Daten: sicher aufbewahren, nicht weitergeben und nach Gebrauch löschen.",
      `Der Download steht ${ttl === 1 ? "1 Tag" : `${ttl} Tage`} zur Verfügung, höchstens bis zur Löschung des Vereins. Das ist keine Rechtsberatung: Aufbewahrungspflichten prüfst du selbst.`,
    ].join("\n"),
  );
  await zip.finish();
  return { fileCount: zip.documentFiles };
}

// --- job ---------------------------------------------------------------------------------------------------------------

/** How long a build waits when another club's archive is being built. */
const BUSY_RETRY_MS = 30_000;

/** Exports `queued` / `running` without a job that could still finish them (killed on the last attempt, `dead`, removed) become `failed`. */
async function failAbandonedExports(executor: Pick<typeof db, "update">, clubId?: string): Promise<Array<{ id: string; clubId: string }>> {
  return executor
    .update(clubArchiveExports)
    .set({ status: "failed", errorCode: "archive_failed", finishedAt: new Date() })
    .where(
      and(
        inArray(clubArchiveExports.status, ["queued", "running"]),
        ...(clubId ? [eq(clubArchiveExports.clubId, clubId)] : []),
        sql`NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = ${ARCHIVE_EXPORT_JOB_TYPE} AND j.status IN ('queued', 'running', 'failed') AND j.payload->>'exportId' = ${clubArchiveExports.id}::text)`,
      ),
    )
    .returning({ id: clubArchiveExports.id, clubId: clubArchiveExports.clubId });
}

/** Files of an earlier, interrupted run of this export (registered, but the export never became `ready`). */
async function dropFilesOf(exportId: string, clubId: string): Promise<void> {
  const files = await db.select({ key: mediaFiles.storageKey }).from(mediaFiles).where(and(eq(mediaFiles.ownerType, ARCHIVE_OWNER), eq(mediaFiles.ownerId, exportId), sql`${mediaFiles.deletedAt} IS NULL`));
  for (const f of files) await deleteMedia(f.key, clubId);
}

/**
 * Only ONE archive is built at a time in the whole installation (reading and packing a club is the heaviest job there is). Claims the
 * build; false if another export is running right now, i.e. a worker holds a live lease on its job.
 */
async function claimBuild(exportId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('club-archive-build', 0))`);
    const busy = await tx.execute(sql`
      SELECT 1 FROM club_archive_exports e JOIN jobs j ON j.type = ${ARCHIVE_EXPORT_JOB_TYPE} AND j.payload->>'exportId' = e.id::text
      WHERE e.status = 'running' AND e.id <> ${exportId} AND j.status = 'running' AND j.locked_until > now() LIMIT 1`);
    if (busy.rows.length > 0) return false;
    await tx.update(clubArchiveExports).set({ status: "running" }).where(eq(clubArchiveExports.id, exportId));
    return true;
  });
}

/** Job `club_archive_export` (payload: `{ exportId }`): builds the ZIP and registers it; failures end in `status = failed` with a short code. */
export async function handleArchiveExport(job: JobContext): Promise<void> {
  const exportId = typeof job.payload.exportId === "string" ? job.payload.exportId : null;
  if (!exportId) return;
  const [row] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, exportId)).limit(1);
  if (!row || (row.status !== "queued" && row.status !== "running")) return;
  if (await isClubBeingDeleted(row.clubId)) return;
  if (!(await claimBuild(exportId))) {
    await enqueue({ type: ARCHIVE_EXPORT_JOB_TYPE, payload: { exportId }, runAt: new Date(Date.now() + BUSY_RETRY_MS), dedupeKey: `${ARCHIVE_EXPORT_JOB_TYPE}:${exportId}:${Date.now()}`, maxAttempts: 2 });
    return;
  }
  try {
    await dropFilesOf(exportId, row.clubId);
    const { media, result } = await storeClubArchive({
      clubId: row.clubId,
      ownerId: exportId,
      filename: `vereinsarchiv-${new Date().toISOString().slice(0, 10)}.zip`,
      uploadedBy: row.requestedBy,
      build: (write) => buildClubArchive(row.clubId, write),
    });
    if (await isClubBeingDeleted(row.clubId)) {
      await deleteMedia(media.storageKey, row.clubId);
      return;
    }
    const now = new Date();
    // Only one finished archive per club stays around: the earlier ones go away now.
    const older = await db.select({ id: clubArchiveExports.id, key: clubArchiveExports.storageKey }).from(clubArchiveExports).where(and(eq(clubArchiveExports.clubId, row.clubId), eq(clubArchiveExports.status, "ready"), ne(clubArchiveExports.id, exportId)));
    const finished = await db
      .update(clubArchiveExports)
      .set({ status: "ready", storageKey: media.storageKey, sizeBytes: media.sizeBytes, fileCount: result.fileCount, finishedAt: now, expiresAt: new Date(now.getTime() + archiveTtlDays() * 86_400_000), errorCode: null })
      .where(and(eq(clubArchiveExports.id, exportId), eq(clubArchiveExports.status, "running")))
      .returning({ id: clubArchiveExports.id });
    if (finished.length === 0) {
      // Given up in the meantime (this worker had lost its lease): nobody refers to the file.
      await deleteMedia(media.storageKey, row.clubId);
      return;
    }
    for (const o of older) await expireArchive(o.id, o.key, row.clubId);
  } catch (err) {
    if (err instanceof ArchiveAbortedError) return; // the deletion removes the export row
    const tooLarge = err instanceof ArchiveTooLargeError;
    const retry = !tooLarge && job.attempt < job.maxAttempts;
    // No retry for a deterministic failure; an unexpected one is retried by the queue while attempts are left.
    await db
      .update(clubArchiveExports)
      .set(retry ? { status: "queued" } : { status: "failed", errorCode: tooLarge ? "archive_too_large" : "archive_failed", finishedAt: new Date() })
      .where(and(eq(clubArchiveExports.id, exportId), eq(clubArchiveExports.status, "running")));
    if (tooLarge) return;
    // Class and code only: a message could contain query parameters (names) or titles of documents.
    const summary = safeErrorSummary(err);
    logger.error({ exportId, error: summary }, "[archive] build failed");
    // eslint-disable-next-line preserve-caught-error
    if (retry) throw new Error(`archive build failed (${summary})`);
  }
}

async function expireArchive(id: string, key: string | null, clubId: string): Promise<void> {
  if (key) await deleteMedia(key, clubId);
  await db.update(clubArchiveExports).set({ status: "expired", storageKey: null }).where(eq(clubArchiveExports.id, id));
}

/**
 * Hourly job: archives past their expiry are removed (file + registry tombstone), also stray ones whose export row is gone; builds that
 * nobody will finish any more become `failed`.
 */
export async function handleArchiveSweep(): Promise<void> {
  for (const abandoned of await failAbandonedExports(db)) await dropFilesOf(abandoned.id, abandoned.clubId);
  const due = await db
    .select({ id: clubArchiveExports.id, key: clubArchiveExports.storageKey, clubId: clubArchiveExports.clubId })
    .from(clubArchiveExports)
    .where(and(eq(clubArchiveExports.status, "ready"), isNotNull(clubArchiveExports.expiresAt), lt(clubArchiveExports.expiresAt, new Date())));
  for (const d of due) await expireArchive(d.id, d.key, d.clubId);
  // A file of the archive namespace without a live export row (e.g. an interrupted build) goes with the same TTL.
  const cutoff = new Date(Date.now() - archiveTtlDays() * 86_400_000);
  const strays = await db
    .select({ key: mediaFiles.storageKey, clubId: mediaFiles.clubId })
    .from(mediaFiles)
    .where(and(eq(mediaFiles.ownerType, ARCHIVE_OWNER), sql`${mediaFiles.deletedAt} IS NULL`, lt(mediaFiles.createdAt, cutoff)));
  for (const s of strays) if (await findMediaByKey(s.key)) await deleteMedia(s.key, s.clubId ?? undefined);
}
