import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { and, eq, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { Context } from "hono";

import { db } from "../db/client.js";
import {
  ARCHIVE_OWNER,
  mediaFiles,
  UNATTACHED_OWNER,
  type MediaFileRow,
  type MediaKind,
  type MediaVisibility,
} from "../db/schema/media-files.js";
import { ConflictError, NotFoundError, ValidationError } from "./errors.js";
import { MalformedImageError, stripImageMetadata } from "./image-sanitize.js";
import { logger } from "./logger.js";
import { buildMediaUrl, buildPublicMediaUrl } from "./media-url.js";
import { checkStorageThresholds, effectiveQuotaBytes, platformQuotaBytes, usedBytes } from "./media-quota.js";
import { deleteObject, getObject, listObjects, objectMtimeMs, objectSize, openObjectStream, openObjectWriter, prefixExists, putObject, removePrefix, sanitizeFilename, writeObject } from "./storage.js";
import { writeAudit } from "./audit.js";
import { incCounter } from "./metrics.js";

/**
 * Central media security layer (Wave 7 B18). THE only module that touches stored user files: every upload, URL and
 * download of an image or document goes through here (a test greps for violations).
 *
 *   upload   storeUpload()          allowlist + magic bytes + size + EXIF/GPS strip + quota + registry row
 *   URLs     signedMediaUrls()      short-lived HMAC URL, call ONLY after the feature route's own permission check
 *   serve    GET /media/* (routes/media.ts) signature + registry only; sensitive files never
 *   stream   streamSensitiveMedia() authenticated stream + audit entry per retrieval (proof documents, ID checks)
 *   delete   deleteMedia()          file + registry tombstone
 */

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const DOCUMENT_TYPES = ["application/pdf", ...IMAGE_TYPES] as const;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

const EXTENSION_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

/** Content type from the magic bytes -- the only thing we trust. `null` = not an allowed format. */
export function sniffMimeType(buffer: Buffer): string | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.length >= 12 && buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (buffer.length >= 5 && buffer.toString("latin1", 0, 5) === "%PDF-") return "application/pdf";
  return null;
}

/** Platform default storage quota per club in bytes (`MEDIA_QUOTA_BYTES_PER_CLUB`, default 1 GiB); a club may carry its own (`club_settings.storage_quota_bytes`). */
export const clubQuotaBytes = platformQuotaBytes;

/** Generated PDFs are capped like the engine output (20 MiB). */
export const MAX_GENERATED_PDF_BYTES = 20 * 1024 * 1024;
/** Logo files of the branding (PNG/JPEG only, never SVG). */
export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
/** `owner_type` values of the document area (Wave 13 BM). */
export const DOCUMENT_OWNER_TYPES = { archive: "document", personal: "member_document", branding: "branding", generated: "generated_pdf" } as const;

/** Optional antivirus hook: set it at startup, it rejects an upload by throwing. Unset (default) = no scan. */
export type UploadScanner = (buffer: Buffer, info: { mimeType: string; filename: string }) => Promise<void>;
let uploadScanner: UploadScanner | null = null;
export function setUploadScanner(scanner: UploadScanner | null): void {
  uploadScanner = scanner;
}

const TYPE_ALIASES: Record<string, string> = { "image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg", "image/x-png": "image/png" };

/** Declared content type as browsers/clients send it: case, parameters and the usual aliases (image/jpg) normalised. */
export function normalizeContentType(type: string): string {
  const base = type.split(";")[0]!.trim().toLowerCase();
  return TYPE_ALIASES[base] ?? base;
}

/** Cap for files that no feature has claimed yet (`POST /media`): files and bytes per user (env-tunable). */
function unattachedLimits(): { files: number; bytes: number } {
  const files = Number(process.env.MEDIA_UNATTACHED_MAX_FILES_PER_USER);
  const bytes = Number(process.env.MEDIA_UNATTACHED_MAX_BYTES_PER_USER);
  return { files: Number.isFinite(files) && files > 0 ? Math.floor(files) : 25, bytes: Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 50 * 1024 * 1024 };
}

/** Hours after which an unclaimed upload is swept (`MEDIA_UNATTACHED_TTL_HOURS`, default 24). */
export function unattachedTtlMs(): number {
  const hours = Number(process.env.MEDIA_UNATTACHED_TTL_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 60 * 60 * 1000;
}

/** Locks the club's quota (advisory lock per club, released with the transaction) and refuses a write that would exceed it. */
export async function assertQuota(tx: DbExecutor, clubId: string, addBytes: number, share = 1): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`media-quota:${clubId}`}, 0))`);
  const [used, quota] = await Promise.all([usedBytes(tx, clubId), effectiveQuotaBytes(tx, clubId)]);
  // `share` < 1: self-service writes may only fill part of the quota, the rest stays reserved for the board and the system
  // (receipts, confirmations and protocols must still fit when members have filled their storage).
  if (used + addBytes > Math.floor(quota * share)) {
    throw new ValidationError("The storage quota of this club is exhausted", { code: "QUOTA_EXCEEDED", details: { code: "club_quota", usedBytes: used, quotaBytes: quota } });
  }
}

export interface StoreUploadInput {
  file: File;
  /** Owning club (quota scope); null for platform-level files such as club registration proofs. */
  clubId: string | null;
  /** Storage directory; defaults to the club id. */
  storagePrefix?: string;
  kind: MediaKind;
  allowedTypes: readonly string[];
  maxBytes: number;
  visibility?: MediaVisibility;
  sensitive?: boolean;
  owner?: { type: string; id: string | null };
  uploadedBy: string | null;
  /** Pass a transaction to make the registry row part of the caller's transaction (then call `discardStoredFile` if the caller's transaction rolls back later). */
  executor?: DbExecutor;
  /** Fraction of the club quota this write may use (default 1); see `assertQuota`. */
  quotaShare?: number;
}

/**
 * Validates and stores one uploaded file and registers it. Order: size -> magic bytes (must match the allowlist AND the
 * declared type) -> metadata strip (images) -> optional scanner -> file write -> quota check + registry row in one
 * transaction (per-club advisory lock, so parallel uploads cannot overshoot the quota).
 */
export async function storeUpload(input: StoreUploadInput): Promise<MediaFileRow> {
  const { file } = input;
  if (file.size === 0) throw new ValidationError("File is empty");
  if (file.size > input.maxBytes) throw new ValidationError(`File exceeds maximum size of ${input.maxBytes} bytes`);

  const raw = Buffer.from(await file.arrayBuffer());
  if (raw.length > input.maxBytes) throw new ValidationError(`File exceeds maximum size of ${input.maxBytes} bytes`);

  const sniffed = sniffMimeType(raw);
  if (!sniffed || !input.allowedTypes.includes(sniffed)) {
    throw new ValidationError(`Unsupported file type (allowed: ${input.allowedTypes.join(", ")})`);
  }
  // The declared type is client-controlled -- it has to agree with the content (an empty declaration is tolerated).
  if (file.type && normalizeContentType(file.type) !== sniffed) throw new ValidationError("File content does not match its declared content type");
  const isImage = sniffed.startsWith("image/");
  if (input.kind === "image" && !isImage) throw new ValidationError("Only images are accepted here");

  let buffer: Buffer = raw;
  if (isImage) {
    try {
      buffer = stripImageMetadata(raw, sniffed);
    } catch (err) {
      if (err instanceof MalformedImageError) throw new ValidationError(`Corrupt image: ${err.message}`);
      throw err;
    }
  }
  const filename = sanitizeFilename(file.name || "file");
  if (uploadScanner) await uploadScanner(buffer, { mimeType: sniffed, filename });

  const prefix = input.storagePrefix ?? input.clubId;
  if (!prefix) throw new Error("storeUpload needs a clubId or a storagePrefix");
  const { key } = await putObject({ prefix, extension: EXTENSION_BY_TYPE[sniffed] ?? "", buffer });

  const insert = async (tx: DbExecutor): Promise<MediaFileRow> => {
    if (input.clubId) await assertQuota(tx, input.clubId, buffer.length, input.quotaShare ?? 1);
    // Unclaimed uploads are capped per user so POST /media cannot be used as free storage (they are swept after a TTL).
    if (!input.owner && input.uploadedBy) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`media-unattached:${input.uploadedBy}`}, 0))`);
      const [{ files, bytes }] = await tx
        .select({ files: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${mediaFiles.sizeBytes}), 0)::bigint::float8` })
        .from(mediaFiles)
        .where(and(eq(mediaFiles.uploadedBy, input.uploadedBy), eq(mediaFiles.ownerType, UNATTACHED_OWNER), isNull(mediaFiles.deletedAt)));
      const limits = unattachedLimits();
      if (files + 1 > limits.files || Number(bytes) + buffer.length > limits.bytes) {
        throw new ValidationError("Too many unused uploads: attach or wait for the pending ones to expire", { code: "QUOTA_EXCEEDED", details: { code: "unattached_cap" } });
      }
    }
    const [row] = await tx
      .insert(mediaFiles)
      .values({
        clubId: input.clubId,
        storageKey: key,
        ownerType: input.owner?.type ?? UNATTACHED_OWNER,
        ownerId: input.owner?.id ?? null,
        kind: input.kind,
        mimeType: sniffed,
        sizeBytes: buffer.length,
        sha256: createHash("sha256").update(buffer).digest("hex"),
        originalFilename: filename,
        sensitive: input.sensitive ?? false,
        visibility: input.visibility ?? "private",
        uploadedBy: input.uploadedBy,
      })
      .returning();
    return row!;
  };

  try {
    const row = input.executor ? await insert(input.executor) : await db.transaction(insert);
    // 80 / 100 % notices; with the caller's transaction still open the numbers are not final, so the caller does it after its commit.
    if (!input.executor && input.clubId) await checkStorageThresholds(input.clubId);
    incCounter("app_media_uploads_total");
    return row;
  } catch (err) {
    await discardStoredFile(key);
    throw err;
  }
}

export interface StoreGeneratedPdfInput {
  buffer: Buffer;
  clubId: string;
  /** Storage directory below the club (default `generated`): the key becomes `<clubId>/<dir>/<uuid>.pdf`. */
  directory?: string;
  filename: string;
  owner: { type: string; id: string | null };
  /** Personal and evidence documents are streamed authenticated with an audit entry, never as a signed URL. */
  sensitive: boolean;
  uploadedBy: string | null;
  executor?: DbExecutor;
}

/**
 * Registers a PDF produced by the render pipeline (server-made, so no client content type to check): size cap, `%PDF-`
 * magic bytes, quota under the per-club lock, registry row. Same rules as an upload for everything else.
 */
export async function storeGeneratedPdf(input: StoreGeneratedPdfInput): Promise<MediaFileRow> {
  if (input.buffer.length === 0 || input.buffer.length > MAX_GENERATED_PDF_BYTES) throw new ValidationError("Generated file has an invalid size");
  if (sniffMimeType(input.buffer) !== "application/pdf") throw new ValidationError("Generated file is not a PDF");
  const { key } = await putObject({ prefix: `${input.clubId}/${input.directory ?? "generated"}`, extension: "pdf", buffer: input.buffer });
  const insert = async (tx: DbExecutor): Promise<MediaFileRow> => {
    await assertQuota(tx, input.clubId, input.buffer.length);
    const [row] = await tx
      .insert(mediaFiles)
      .values({
        clubId: input.clubId,
        storageKey: key,
        ownerType: input.owner.type,
        ownerId: input.owner.id,
        kind: "document",
        mimeType: "application/pdf",
        sizeBytes: input.buffer.length,
        sha256: createHash("sha256").update(input.buffer).digest("hex"),
        originalFilename: sanitizeFilename(input.filename),
        sensitive: input.sensitive,
        visibility: "private",
        uploadedBy: input.uploadedBy,
      })
      .returning();
    return row!;
  };
  try {
    const row = input.executor ? await insert(input.executor) : await db.transaction(insert);
    if (!input.executor) await checkStorageThresholds(input.clubId);
    return row;
  } catch (err) {
    await discardStoredFile(key);
    throw err;
  }
}

/** Largest size the `integer` columns (`media_files.size_bytes`) can hold. */
const MAX_REGISTERED_BYTES = 2_147_483_647;

/** Cap of the club archive ZIP and of its unpacked content (`ARCHIVE_EXPORT_MAX_BYTES`, default 256 MiB, at most 2 GiB). */
export function maxArchiveBytes(): number {
  const n = Number(process.env.ARCHIVE_EXPORT_MAX_BYTES);
  return Number.isFinite(n) && n >= 1024 ? Math.min(MAX_REGISTERED_BYTES, Math.floor(n)) : 256 * 1024 * 1024;
}

export class ArchiveTooLargeError extends Error {
  constructor() {
    super("The club archive exceeds the size limit");
    this.name = "ArchiveTooLargeError";
  }
}

/**
 * Stores and registers the ZIP archive of a whole club (Wave 18 B3) built by the server: `build` writes it piece by piece, so it never
 * lies in memory as a whole. Size cap, `PK\x03\x04` magic bytes, registry row (`owner_type = club_archive`, ALWAYS sensitive and
 * private: only streamed to an authenticated, authorised caller with an audit entry, never as a signed URL). It is excluded from the
 * storage quota (see `usedBytes`) so a full club can still take its data along; the cap and the 7-day expiry bound the space instead.
 * When `build` (or anything after it) throws, the partial file is removed and nothing is registered.
 */
export async function storeClubArchive<T>(input: { clubId: string; ownerId: string; filename: string; uploadedBy: string | null; build: (write: (chunk: Uint8Array) => Promise<void>) => Promise<T> }): Promise<{ media: MediaFileRow; result: T }> {
  const writer = await openObjectWriter({ prefix: `${input.clubId}/archive`, extension: "zip" });
  const hash = createHash("sha256");
  const magic: number[] = [];
  let size = 0;
  try {
    let result: T;
    try {
      result = await input.build(async (chunk) => {
        size += chunk.length;
        if (size > maxArchiveBytes()) throw new ArchiveTooLargeError();
        for (let i = 0; magic.length < 4 && i < chunk.length; i += 1) magic.push(chunk[i]!);
        hash.update(chunk);
        await writer.write(chunk);
      });
    } finally {
      await writer.close();
    }
    if (size === 0) throw new ValidationError("Generated archive is empty");
    if (!(magic[0] === 0x50 && magic[1] === 0x4b && magic[2] === 0x03 && magic[3] === 0x04)) throw new ValidationError("Generated archive is not a ZIP file");
    const [row] = await db
      .insert(mediaFiles)
      .values({
        clubId: input.clubId,
        storageKey: writer.key,
        ownerType: ARCHIVE_OWNER,
        ownerId: input.ownerId,
        kind: "document",
        mimeType: "application/zip",
        sizeBytes: size,
        sha256: hash.digest("hex"),
        originalFilename: sanitizeFilename(input.filename),
        sensitive: true,
        visibility: "private",
        uploadedBy: input.uploadedBy,
      })
      .returning();
    return { media: row!, result };
  } catch (err) {
    await discardStoredFile(writer.key);
    throw err;
  }
}

/** Best-effort removal of a file whose registry row never got committed (caller rolled back). */
export async function discardStoredFile(storageKey: string): Promise<void> {
  await deleteObject(storageKey).catch((err) => logger.error({ err, key: storageKey }, "[media] failed to remove orphaned upload"));
}

export async function findMediaByKey(storageKey: string, executor: DbExecutor = db): Promise<MediaFileRow | null> {
  const [row] = await executor.select().from(mediaFiles).where(and(eq(mediaFiles.storageKey, storageKey), isNull(mediaFiles.deletedAt))).limit(1);
  return row ?? null;
}

/**
 * Soft-deletes the registry row (tombstone, GET answers 404); `clubId` scopes it to one club. Returns whether a live row
 * was marked. Pass the caller's transaction to make it atomic with the feature row update, and call `purgeMediaFile`
 * after the commit -- only if this returned true, so a stale/foreign key never deletes someone else's file.
 */
export async function markMediaDeleted(storageKey: string, executor: DbExecutor = db, clubId?: string): Promise<boolean> {
  const rows = await executor
    .update(mediaFiles)
    .set({ deletedAt: new Date() })
    .where(and(eq(mediaFiles.storageKey, storageKey), isNull(mediaFiles.deletedAt), ...(clubId ? [eq(mediaFiles.clubId, clubId)] : [])))
    .returning({ id: mediaFiles.id });
  return rows.length > 0;
}

export async function purgeMediaFile(storageKey: string): Promise<void> {
  await deleteObject(storageKey).catch((err) => logger.error({ err, key: storageKey }, "[media] failed to remove deleted file"));
}

/** One path segment made of an id: guards the recursive removals below against an empty or climbing value. */
function idSegment(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error("Invalid storage prefix");
  return id;
}

/** Every storage prefix that belongs to a club: its own directory and the uploads into its forms (`forms/<club>/<submission>`). */
export const clubStoragePrefixes = (clubId: string): string[] => [idSegment(clubId), `forms/${idSegment(clubId)}`];
/** The proof documents of a founding application (belong to no club in the registry). */
export const registrationStoragePrefix = (registrationId: string): string => `registrations/${idSegment(registrationId)}`;

/**
 * Removes files, then their registry rows. Unlike `purgeMediaFile` an I/O error is THROWN (the deletion of a club must not forget a
 * file): the row is still there, so the next run removes it again. A missing file is not an error.
 */
async function purgeRowsStrict(rows: ReadonlyArray<{ id: string; key: string }>): Promise<void> {
  for (const row of rows) await deleteObject(row.key);
  if (rows.length > 0) await db.delete(mediaFiles).where(inArray(mediaFiles.id, rows.map((r) => r.id)));
}

/**
 * Wave 18 B4: removes EVERY file of a club -- live files, tombstones, archive ZIPs -- from the disk and the registry, then whatever is left
 * below the storage prefixes of the club (files that never got a registry row). `onBatch` runs after each batch (lease renewal of the
 * deletion job). Idempotent; throws on an I/O error (the caller retries); returns the number of registry rows removed.
 */
export async function purgeClubMedia(clubId: string, onBatch?: () => Promise<void>): Promise<number> {
  const BATCH = 200;
  let removed = 0;
  for (;;) {
    const rows = await db.select({ id: mediaFiles.id, key: mediaFiles.storageKey }).from(mediaFiles).where(eq(mediaFiles.clubId, clubId)).limit(BATCH);
    if (rows.length === 0) break;
    await purgeRowsStrict(rows);
    removed += rows.length;
    await onBatch?.();
  }
  for (const prefix of clubStoragePrefixes(clubId)) await removePrefix(prefix);
  return removed;
}

/** Wave 18 B4: every proof document of a founding application (also removed ones, whose tombstone keeps the file name). Throws on an I/O error. */
export async function purgeRegistrationMedia(registrationIds: readonly string[]): Promise<void> {
  for (const id of registrationIds) {
    const prefix = registrationStoragePrefix(id);
    const rows = await db
      .select({ id: mediaFiles.id, key: mediaFiles.storageKey })
      .from(mediaFiles)
      .where(or(sql`starts_with(${mediaFiles.storageKey}, ${`${prefix}/`})`, and(eq(mediaFiles.ownerType, "club_registration"), eq(mediaFiles.ownerId, id))));
    await purgeRowsStrict(rows);
    await removePrefix(prefix);
  }
}

/** Storage prefixes that still exist on the disk (the completion check of the deletion job). */
export async function existingStoragePrefixes(prefixes: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const prefix of prefixes) if (await prefixExists(prefix)) found.push(prefix);
  return found;
}

/** Delete = registry tombstone + file. */
export async function deleteMedia(storageKey: string, clubId?: string): Promise<void> {
  if (await markMediaDeleted(storageKey, db, clubId)) await purgeMediaFile(storageKey);
}

/**
 * Deletes uploads that no feature row claimed within the TTL (file + registry tombstone). Returns the number removed.
 * Runs at startup and periodically (`startMediaSweeper`).
 */
export async function sweepUnattachedUploads(now = Date.now()): Promise<number> {
  const cutoff = new Date(now - unattachedTtlMs());
  const stale = await db
    .update(mediaFiles)
    .set({ deletedAt: new Date(now) })
    .where(and(eq(mediaFiles.ownerType, UNATTACHED_OWNER), isNull(mediaFiles.deletedAt), lt(mediaFiles.createdAt, cutoff)))
    .returning({ storageKey: mediaFiles.storageKey });
  for (const { storageKey } of stale) await purgeMediaFile(storageKey);
  return stale.length;
}

/** Namespaces that exist only since the registry (Wave 13): a file there without a registry row is an orphan, never a legacy file. */
const REGISTRY_ONLY_DIRECTORIES = ["documents", "personal", "generated", "branding", "archive"] as const;
/** A file younger than this may belong to an upload whose registry row is about to be committed. */
const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * Removes files of the registry-only namespaces (`<club>/documents|personal|generated|branding/...`) that have no registry
 * row (crash between file write and commit) and are older than an hour; also files whose row is a tombstone. Files of the
 * older namespaces are NOT touched (they are registered lazily on first use). Returns the number removed.
 */
export async function sweepOrphanFiles(clubIds: readonly string[], now = Date.now()): Promise<number> {
  let removed = 0;
  for (const clubId of clubIds) {
    for (const dir of REGISTRY_ONLY_DIRECTORIES) {
      const keys = await listObjects(`${clubId}/${dir}`);
      for (let i = 0; i < keys.length; i += 200) {
        const batch = keys.slice(i, i + 200);
        const live = new Set((await db.select({ key: mediaFiles.storageKey }).from(mediaFiles).where(and(inArray(mediaFiles.storageKey, batch), isNull(mediaFiles.deletedAt)))).map((r) => r.key));
        for (const key of batch) {
          if (live.has(key)) continue;
          try {
            if (now - (await objectMtimeMs(key)) < ORPHAN_MIN_AGE_MS) continue;
            await deleteObject(key);
            removed += 1;
          } catch (err) {
            logger.error({ err, key }, "[media] failed to remove orphan file");
          }
        }
      }
    }
  }
  return removed;
}

/**
 * Storage prefixes of clubs that were deleted: normally nothing is there (the deletion checks it), a write that was still running at that
 * moment could have left a file. Only for ids whose organization is gone. Returns the number of prefixes removed.
 */
export async function sweepDeletedClubFiles(deletedClubIds: readonly string[]): Promise<number> {
  let removed = 0;
  for (const clubId of deletedClubIds) {
    try {
      for (const prefix of await existingStoragePrefixes(clubStoragePrefixes(clubId))) {
        await removePrefix(prefix);
        removed += 1;
      }
    } catch (err) {
      logger.error({ errCode: (err as { code?: unknown }).code }, "[media] failed to remove files of a deleted club");
    }
  }
  return removed;
}

/** Starts the sweep now and then hourly; the timer does not keep the process alive. */
export function startMediaSweeper(intervalMs = 60 * 60 * 1000): () => void {
  const run = () => sweepUnattachedUploads().then((n) => (n > 0 ? logger.info({ removed: n }, "[media] swept unused uploads") : undefined)).catch((err) => logger.error({ err }, "[media] sweep failed"));
  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * The bytes of a registered file of this club (server-side consumers such as the PDF renderer reading the logo). `null` if the
 * key is unknown, deleted, foreign or larger than `maxBytes`.
 */
export async function readRegisteredFile(clubId: string, storageKey: string, maxBytes: number): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const row = await findMediaByKey(storageKey);
  if (!row || row.clubId !== clubId || row.sizeBytes > maxBytes) return null;
  try {
    return { buffer: await getObject(storageKey), mimeType: row.mimeType };
  } catch {
    return null;
  }
}

/** Opt a file into unauthenticated serving (`public_opt_in`). Sensitive files and files without a club can never be public. */
export async function setMediaVisibility(storageKey: string, visibility: MediaVisibility): Promise<void> {
  const row = await findMediaByKey(storageKey);
  if (!row) throw new NotFoundError("File not found");
  if (visibility === "public_opt_in" && (row.sensitive || !row.clubId || row.kind !== "image")) {
    throw new ValidationError("Only non-sensitive club images can be made public");
  }
  await db.update(mediaFiles).set({ visibility }).where(eq(mediaFiles.id, row.id));
}

/**
 * Public opt-in of feature images (Wave 15 BM): makes exactly `wanted` of the club's live, non-sensitive images of the given
 * owner types `public_opt_in` and puts every other `public_opt_in` file of those owner types back to `private` (revocation is
 * immediate: `GET /media/<key>` without a signature then answers 403). The caller decides `wanted` from its own rules (published
 * club page, active public sponsors); nothing outside the owner types is touched. Returns the number of changed rows.
 */
export async function syncPublicOptIn(clubId: string, ownerTypes: readonly string[], wanted: ReadonlySet<string>, executor: DbExecutor = db): Promise<number> {
  if (ownerTypes.length === 0) return 0;
  const keys = [...wanted];
  const scope = and(eq(mediaFiles.clubId, clubId), inArray(mediaFiles.ownerType, [...ownerTypes]), isNull(mediaFiles.deletedAt));
  const revoked = await executor
    .update(mediaFiles)
    .set({ visibility: "private" })
    .where(and(scope, eq(mediaFiles.visibility, "public_opt_in"), keys.length > 0 ? notInArray(mediaFiles.storageKey, keys) : undefined))
    .returning({ id: mediaFiles.id });
  const granted = keys.length
    ? await executor
        .update(mediaFiles)
        .set({ visibility: "public_opt_in" })
        .where(and(scope, inArray(mediaFiles.storageKey, keys), eq(mediaFiles.kind, "image"), eq(mediaFiles.sensitive, false), sql`${mediaFiles.visibility} <> 'public_opt_in'`))
        .returning({ id: mediaFiles.id })
    : [];
  return revoked.length + granted.length;
}

/**
 * Unsigned URLs of released files (Wave 15 BM) for the PUBLIC endpoints: only live, non-sensitive images of this club whose
 * registry row is `public_opt_in`. Anything else (private/club files, foreign or deleted keys) is simply missing from the map,
 * so a public response can never carry a link to a non-released file.
 */
export async function publicMediaUrls(clubId: string, keys: ReadonlyArray<string | null | undefined>): Promise<Map<string, string>> {
  const wanted = [...new Set(keys.filter((k): k is string => typeof k === "string" && k.length > 0))];
  const urls = new Map<string, string>();
  if (wanted.length === 0) return urls;
  const rows = await db
    .select({ key: mediaFiles.storageKey })
    .from(mediaFiles)
    .where(and(inArray(mediaFiles.storageKey, wanted), eq(mediaFiles.clubId, clubId), isNull(mediaFiles.deletedAt), eq(mediaFiles.visibility, "public_opt_in"), eq(mediaFiles.sensitive, false), eq(mediaFiles.kind, "image")));
  for (const r of rows) urls.set(r.key, buildPublicMediaUrl(r.key));
  return urls;
}

/**
 * Files written before the registry existed (damage photos, wave 6 proofs) have no row. Registers such a file on first
 * use from what is on disk (content type from the magic bytes, never from the extension) -- "resign on read", no
 * backfill job. Returns null if the file is gone or not an allowed format.
 */
export async function registerLegacyFile(input: {
  storageKey: string;
  clubId: string | null;
  kind: MediaKind;
  owner: { type: string; id: string | null };
  sensitive?: boolean;
  filename?: string;
}): Promise<MediaFileRow | null> {
  let buffer: Buffer;
  try {
    // Cap BEFORE reading: a huge stray file must not be pulled into memory.
    if ((await objectSize(input.storageKey)) > MAX_DOCUMENT_BYTES) return null;
    buffer = await getObject(input.storageKey);
  } catch {
    return null;
  }
  const mimeType = sniffMimeType(buffer);
  if (!mimeType || (input.kind === "image" && !mimeType.startsWith("image/"))) return null;
  if (mimeType.startsWith("image/")) {
    // Old files were never sanitised: strip EXIF/GPS now and rewrite the file, so the registry describes what is served.
    try {
      const stripped = stripImageMetadata(buffer, mimeType);
      if (!stripped.equals(buffer)) await writeObject(input.storageKey, stripped);
      buffer = stripped;
    } catch {
      return null;
    }
  }
  await db
    .insert(mediaFiles)
    .values({
      clubId: input.clubId,
      storageKey: input.storageKey,
      ownerType: input.owner.type,
      ownerId: input.owner.id,
      kind: input.kind,
      mimeType,
      sizeBytes: buffer.length,
      sha256: createHash("sha256").update(buffer).digest("hex"),
      originalFilename: sanitizeFilename(input.filename ?? input.storageKey.split("/").pop() ?? "file"),
      sensitive: input.sensitive ?? false,
      visibility: "private",
    })
    .onConflictDoNothing({ target: mediaFiles.storageKey });
  return findMediaByKey(input.storageKey);
}

/**
 * Signed URLs for storage keys of one club, to be called AFTER the route's own permission check. Keys that are unknown,
 * deleted, sensitive or belong to another club are simply missing from the result (the caller answers `null`).
 * A key of a pre-registry file is registered on the fly (see `registerLegacyFile`).
 */
export async function signedMediaUrls(clubId: string, keys: ReadonlyArray<string | null | undefined>, legacyOwner = "legacy"): Promise<Map<string, string>> {
  const wanted = [...new Set(keys.filter((k): k is string => typeof k === "string" && k.length > 0))];
  const urls = new Map<string, string>();
  if (wanted.length === 0) return urls;

  const rows = await db
    .select()
    .from(mediaFiles)
    .where(and(inArray(mediaFiles.storageKey, wanted), eq(mediaFiles.clubId, clubId), isNull(mediaFiles.deletedAt)));
  const known = new Map(rows.map((r) => [r.storageKey, r]));

  for (const key of wanted) {
    let row = known.get(key) ?? null;
    if (!row && key.startsWith(`${clubId}/`) && !key.includes("..")) {
      // Only register if nobody else owns this key (a row of another club / a deleted row must not be resurrected).
      const [existing] = await db.select({ id: mediaFiles.id }).from(mediaFiles).where(eq(mediaFiles.storageKey, key)).limit(1);
      if (!existing) row = await registerLegacyFile({ storageKey: key, clubId, kind: "image", owner: { type: legacyOwner, id: null } });
    }
    if (row && !row.sensitive) urls.set(key, buildMediaUrl(key));
  }
  return urls;
}

export async function signedMediaUrl(clubId: string, key: string | null | undefined, legacyOwner?: string): Promise<string | null> {
  if (!key) return null;
  return (await signedMediaUrls(clubId, [key], legacyOwner)).get(key) ?? null;
}

/**
 * Marks a freshly uploaded, still unattached file as belonging to a feature row. The file must be an image of this club
 * uploaded by the caller; a file can be attached only once. Run inside the feature transaction.
 */
export async function attachUploadedImage(executor: DbExecutor, input: { clubId: string; storageKey: string; uploadedBy: string; owner: { type: string; id: string | null } }): Promise<MediaFileRow> {
  const [row] = await executor
    .update(mediaFiles)
    .set({ ownerType: input.owner.type, ownerId: input.owner.id })
    .where(
      and(
        eq(mediaFiles.storageKey, input.storageKey),
        eq(mediaFiles.clubId, input.clubId),
        eq(mediaFiles.ownerType, UNATTACHED_OWNER),
        eq(mediaFiles.uploadedBy, input.uploadedBy),
        eq(mediaFiles.kind, "image"),
        eq(mediaFiles.sensitive, false),
        isNull(mediaFiles.deletedAt),
      ),
    )
    .returning();
  if (!row) throw new ValidationError("Unknown media key: upload the image via POST /media first (each upload can be used once)");
  return row;
}

/**
 * Hands a registered file over from one feature row to another WITHOUT copying it (e.g. the photo of an accepted
 * application becomes the member's profile photo): only the registry owner changes, the key stays. Applies only to a
 * live, non-sensitive file of this club of the expected kind that is currently owned by `from`; returns null otherwise
 * (the caller then keeps the file where it was). Run inside the feature transaction.
 */
export async function reassignMediaOwner(
  executor: DbExecutor,
  input: { storageKey: string; clubId: string; kind: MediaKind; from: { type: string; id: string }; to: { type: string; id: string } },
): Promise<MediaFileRow | null> {
  const [row] = await executor
    .update(mediaFiles)
    .set({ ownerType: input.to.type, ownerId: input.to.id })
    .where(
      and(
        eq(mediaFiles.storageKey, input.storageKey),
        eq(mediaFiles.clubId, input.clubId),
        eq(mediaFiles.ownerType, input.from.type),
        eq(mediaFiles.ownerId, input.from.id),
        eq(mediaFiles.kind, input.kind),
        eq(mediaFiles.sensitive, false),
        isNull(mediaFiles.deletedAt),
      ),
    )
    .returning();
  return row ?? null;
}

/** Headers every media response carries. */
function applyMediaHeaders(c: Context, row: MediaFileRow, cacheControl: string, disposition: "inline" | "attachment"): void {
  const asciiName = row.originalFilename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  c.header("Content-Type", row.mimeType);
  c.header("Content-Disposition", `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(row.originalFilename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`);
  c.header("Cache-Control", cacheControl);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Cross-Origin-Resource-Policy", "cross-origin");
  c.header("Content-Length", String(row.sizeBytes));
}

/** A web stream of the stored file (no full read into memory); a missing file is the same 404 as an unknown key. */
async function streamOrNotFound(row: MediaFileRow): Promise<ReadableStream<Uint8Array>> {
  try {
    await objectSize(row.storageKey);
    return Readable.toWeb(openObjectStream(row.storageKey) as Readable) as ReadableStream<Uint8Array>;
  } catch {
    throw new NotFoundError("File not found");
  }
}

/**
 * Response for a PDF the server just rendered for the caller (e.g. the branding test page): nothing is stored, so there is no
 * registry row; same hardening headers as every file response (`attachment`/`inline`, `no-store`, `nosniff`).
 */
export function respondRenderedPdf(c: Context, bytes: Buffer, filename: string, disposition: "inline" | "attachment" = "inline"): Response {
  const safeName = sanitizeFilename(filename).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  c.header("Content-Type", "application/pdf");
  c.header("Content-Disposition", `${disposition}; filename="${safeName}"`);
  c.header("Cache-Control", "private, no-store");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Content-Length", String(bytes.length));
  return c.body(new Uint8Array(bytes));
}

/**
 * Serves a registered file after a valid signature (or `public_opt_in`) -- called by `GET /media/*` only. Sensitive
 * files are refused here no matter how valid the signature is: they exist only on the authenticated, audited path.
 */
export async function serveSignedMedia(c: Context, row: MediaFileRow, maxAgeSeconds: number): Promise<Response> {
  if (row.sensitive) throw new NotFoundError("File not found");
  const isPublic = row.visibility === "public_opt_in";
  // `private`: a shared/CDN cache must never hand a signed response to someone else.
  // Released files: cacheable, but revalidated on every request (`no-cache` + ETag of the content hash), so revoking the opt-in
  // takes effect immediately even behind a shared cache (Wave 15 BM).
  if (isPublic) c.header("ETag", `"${row.sha256}"`);
  if (isPublic && c.req.header("if-none-match") === `"${row.sha256}"`) {
    c.header("Cache-Control", "public, no-cache");
    return c.body(null, 304);
  }
  const body = await streamOrNotFound(row);
  applyMediaHeaders(c, row, isPublic ? "public, no-cache" : `private, max-age=${Math.max(0, maxAgeSeconds)}`, row.kind === "document" ? "attachment" : "inline");
  return c.body(body);
}

/** Authenticated stream of a non-sensitive file (the caller's route did the permission check). No signature involved. */
export async function streamMedia(c: Context, row: MediaFileRow): Promise<Response> {
  const body = await streamOrNotFound(row);
  applyMediaHeaders(c, row, "private, no-store", row.kind === "document" ? "attachment" : "inline");
  return c.body(body);
}

/**
 * Authenticated stream of a SENSITIVE document (never a signed URL). The audit entry is written BEFORE the bytes are
 * read, so a failing audit write fails the request closed. `accessedBy` is the user id of the caller.
 */
export async function streamSensitiveMedia(c: Context, row: MediaFileRow, access: { accessedBy: string; subjectId?: string; reason?: string }): Promise<Response> {
  if (!row.sensitive) throw new ConflictError("Not a sensitive file");
  await writeAudit(db, {
    eventType: "media.sensitive_access",
    subjectId: access.subjectId ?? row.id,
    // Explicit, not taken from the request context: who looked at which club's file is the whole point of this entry.
    actorUserId: access.accessedBy,
    clubId: row.clubId,
    payload: { mediaId: row.id, ownerType: row.ownerType, ownerId: row.ownerId, accessedBy: access.accessedBy, ...(access.reason ? { reason: access.reason } : {}) },
  });
  const body = await streamOrNotFound(row);
  applyMediaHeaders(c, row, "private, no-store", "attachment");
  return c.body(body);
}
