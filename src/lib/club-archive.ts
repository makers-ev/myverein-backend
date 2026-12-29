import { zipSync, strToU8, type Zippable } from "fflate";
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

class ArchiveBuilder {
  readonly entries: Zippable = {};
  private bytes = 0;
  private readonly used = new Set<string>();
  documentFiles = 0;

  add(path: string, data: Uint8Array, opts: { store?: boolean } = {}): void {
    this.bytes += data.length;
    if (this.bytes > maxArchiveBytes()) throw new ArchiveTooLargeError();
    let name = path;
    for (let i = 2; this.used.has(name.toLowerCase()); i++) name = path.replace(/(\.[^./]*)?$/, (ext) => `-${i}${ext ?? ""}`);
    this.used.add(name.toLowerCase());
    this.entries[name] = opts.store ? [data, { level: 0 }] : data;
  }

  addText(path: string, text: string): void {
    this.add(path, strToU8(text));
  }

  get total(): number {
    return this.bytes;
  }
}

// --- sections ----------------------------------------------------------------------------------------------------------

async function addMasterData(zip: ArchiveBuilder, clubId: string): Promise<{ name: string }> {
  const [club] = await db.select().from(organization).where(eq(organization.id, clubId)).limit(1);
  if (!club) throw new NotFoundError("Club not found");
  const [settings] = await db.select().from(clubSettings).where(eq(clubSettings.clubId, clubId)).limit(1);
  const depts = await db.select({ name: departments.name }).from(departments).where(eq(departments.clubId, clubId)).orderBy(asc(departments.name));
  const categories = await db.select({ name: memberCategories.name, archivedAt: memberCategories.archivedAt }).from(memberCategories).where(eq(memberCategories.clubId, clubId)).orderBy(asc(memberCategories.sortOrder));
  zip.add(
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
  zip.add("verein/abteilungen.csv", csvFile(["Abteilung"], depts.map((d) => [d.name])));
  zip.add("verein/mitgliedskategorien.csv", csvFile(["Kategorie", "Archiviert am"], categories.map((c) => [c.name, iso(c.archivedAt)])));
  return { name: club.name };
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
  zip.add("mitglieder/mitglieder.csv", csvFile(header, data));
  zip.add("mitglieder/mitglieder.xlsx", buildXlsx("Mitglieder", [header.map((h) => ({ text: h, bold: true })), ...data], header.map(() => 18)), { store: true });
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
    const file = await readRegisteredFile(clubId, r.key, Math.max(r.size, 1) + 1024);
    const dir = pathOf(r.folderId);
    const label = `${dir ? `${dir}/` : ""}${safeSegment(r.filename || r.title)}`;
    if (!file) {
      missing.push(label);
      continue;
    }
    zip.add(`dokumente/${label}`, new Uint8Array(file.buffer), { store: true });
    zip.documentFiles += 1;
  }
  if (missing.length > 0) zip.addText("dokumente/FEHLENDE-DATEIEN.txt", `Diese Dateien konnten nicht gelesen werden:\n${missing.join("\n")}\n`);
}

async function addMinutes(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const list = await db.select().from(meetings).where(eq(meetings.clubId, clubId)).orderBy(asc(meetings.scheduledAt));
  for (const meeting of list) {
    try {
      const { body } = await exportMinutes({ meeting, includeDrafts: true, includeNames: true, format: "html" });
      zip.addText(`protokolle/${day(meeting.scheduledAt)}-${safeSegment(meeting.title, "sitzung")}.html`, body);
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err; // a meeting without minutes has nothing to export
    }
  }
}

async function addAnnouncements(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const list = await db.select().from(clubAnnouncements).where(and(eq(clubAnnouncements.clubId, clubId), ne(clubAnnouncements.status, "draft"))).orderBy(asc(clubAnnouncements.createdAt));
  for (const a of list) {
    const body = `<p><small>${escapeHtml(iso(a.sentAt ?? a.publishAt ?? a.createdAt))}${a.urgent ? " · dringend" : ""}</small></p>\n<pre>${escapeHtml(a.body)}</pre>`;
    zip.addText(`mitteilungen/${day(a.sentAt ?? a.publishAt ?? a.createdAt)}-${safeSegment(a.title, "mitteilung")}.html`, page(a.title, body));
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
  zip.addText("termine/termine.ics", ics);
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
  zip.addText("abstimmungen/ergebnisse.html", page("Abstimmungsergebnisse", body || "<p>Keine abgeschlossenen Abstimmungen.</p>"));
}

async function addForms(zip: ArchiveBuilder, clubId: string): Promise<void> {
  const list = await db.select().from(forms).where(eq(forms.clubId, clubId)).orderBy(asc(forms.name));
  for (const f of list) {
    const subs = await db.select().from(formSubmissions).where(and(eq(formSubmissions.formId, f.id), ne(formSubmissions.status, "draft"))).orderBy(asc(formSubmissions.createdAt));
    const keys = [...new Set(subs.flatMap((s) => Object.keys((s.answers ?? {}) as Record<string, unknown>)))].sort();
    const cell = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));
    zip.add(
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
  zip.add(
    "einwilligungen/einwilligungsnachweise.csv",
    csvFile(["Zeitpunkt", "Mitgliedsnummer", "Name", "Zweck", "Textversion", "Prüfsumme des Textes", "Aktion", "Gegeben von", "Beleg-Datum", "Beleg-Quelle"], rows.map((x) => [iso(x.r.createdAt), x.memberNumber, x.memberName, x.purpose, x.version, x.textHash, x.r.action, x.r.givenBy, x.r.proofDate, x.r.proofSource])),
  );
}

export interface BuiltArchive {
  buffer: Buffer;
  fileCount: number;
  clubName: string;
}

/** Builds the ZIP in memory (cap: `ARCHIVE_EXPORT_MAX_BYTES`). Throws `ArchiveTooLargeError` above the cap. */
export async function buildClubArchive(clubId: string, now = new Date()): Promise<BuiltArchive> {
  const zip = new ArchiveBuilder();
  const { name } = await addMasterData(zip, clubId);
  const members = await addMembers(zip, clubId);
  await addDocuments(zip, clubId);
  await addMinutes(zip, clubId);
  await addAnnouncements(zip, clubId);
  await addEvents(zip, clubId);
  await addBallotResults(zip, clubId);
  await addForms(zip, clubId);
  await addConsents(zip, clubId);
  zip.addText(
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
      "Der Download steht 7 Tage zur Verfügung. Das ist keine Rechtsberatung: Aufbewahrungspflichten prüfst du selbst.",
    ].join("\n"),
  );
  const buffer = Buffer.from(zipSync(zip.entries, { level: 6 }));
  return { buffer, fileCount: zip.documentFiles, clubName: name };
}

// --- job ---------------------------------------------------------------------------------------------------------------

/** Job `club_archive_export` (payload: `{ exportId }`): builds the ZIP and registers it; failures end in `status = failed` with a short code. */
export async function handleArchiveExport(job: JobContext): Promise<void> {
  const exportId = typeof job.payload.exportId === "string" ? job.payload.exportId : null;
  if (!exportId) return;
  const [row] = await db.select().from(clubArchiveExports).where(eq(clubArchiveExports.id, exportId)).limit(1);
  if (!row || (row.status !== "queued" && row.status !== "running")) return;
  if (await isClubBeingDeleted(row.clubId)) return;
  await db.update(clubArchiveExports).set({ status: "running" }).where(eq(clubArchiveExports.id, exportId));
  try {
    const built = await buildClubArchive(row.clubId);
    // The deletion of the club may have started while the ZIP was built: nothing is stored any more.
    if (await isClubBeingDeleted(row.clubId)) return;
    const media = await storeClubArchive({ buffer: built.buffer, clubId: row.clubId, ownerId: exportId, filename: `vereinsarchiv-${new Date().toISOString().slice(0, 10)}.zip`, uploadedBy: row.requestedBy });
    if (await isClubBeingDeleted(row.clubId)) {
      await deleteMedia(media.storageKey, row.clubId);
      return;
    }
    const now = new Date();
    // Only one finished archive per club stays around: the earlier ones go away now.
    const older = await db.select({ id: clubArchiveExports.id, key: clubArchiveExports.storageKey }).from(clubArchiveExports).where(and(eq(clubArchiveExports.clubId, row.clubId), eq(clubArchiveExports.status, "ready"), ne(clubArchiveExports.id, exportId)));
    await db
      .update(clubArchiveExports)
      .set({ status: "ready", storageKey: media.storageKey, sizeBytes: media.sizeBytes, fileCount: built.fileCount, finishedAt: now, expiresAt: new Date(now.getTime() + archiveTtlDays() * 86_400_000), errorCode: null })
      .where(eq(clubArchiveExports.id, exportId));
    for (const o of older) await expireArchive(o.id, o.key, row.clubId);
  } catch (err) {
    const tooLarge = err instanceof ArchiveTooLargeError;
    if (!tooLarge) logger.error({ err, exportId }, "[archive] build failed");
    // No retry for a deterministic failure; an unexpected one is retried by the queue while attempts are left.
    await db.update(clubArchiveExports).set({ status: "failed", errorCode: tooLarge ? "archive_too_large" : "archive_failed", finishedAt: new Date() }).where(eq(clubArchiveExports.id, exportId));
    if (!tooLarge && job.attempt < job.maxAttempts) {
      await db.update(clubArchiveExports).set({ status: "queued", errorCode: null, finishedAt: null }).where(eq(clubArchiveExports.id, exportId));
      throw err;
    }
  }
}

async function expireArchive(id: string, key: string | null, clubId: string): Promise<void> {
  if (key) await deleteMedia(key, clubId);
  await db.update(clubArchiveExports).set({ status: "expired", storageKey: null }).where(eq(clubArchiveExports.id, id));
}

/** Hourly job: archives past their expiry are removed (file + registry tombstone), also stray ones whose export row is gone. */
export async function handleArchiveSweep(): Promise<void> {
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
