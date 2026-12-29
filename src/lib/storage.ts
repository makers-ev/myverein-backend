import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { isCleanText } from "./text-policy.js";

// Raw local-disk object storage, adapted from mycouple-backend's src/lib/storage.ts (no Cloudflare R2 yet).
// This is the LOWEST layer: nothing outside src/lib/media.ts (the central media security layer, Wave 7 B18) may call
// putObject/getObject/deleteObject -- a test enforces that. It returns only a `key`, never a URL.
export const UPLOADS_DIR = process.env.UPLOADS_DIR ?? "./uploads";

/** Strips path separators and control characters from a client-supplied filename before it touches the filesystem. */
export function sanitizeFilename(filename: string): string {
  const stripped = Array.from(filename.replace(/[/\\]/g, "_")).filter((ch) => isCleanText(ch)).join("");
  const trimmed = stripped.trim().slice(0, 150);
  return trimmed || "file";
}

export async function putObject({ prefix, extension, buffer }: { prefix: string; extension: string; buffer: Buffer }): Promise<{ key: string }> {
  const dir = path.join(UPLOADS_DIR, prefix);
  await mkdir(dir, { recursive: true });

  // The client filename never becomes part of the key (it lives in media_files.original_filename).
  const safeExtension = extension.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
  const key = `${prefix}/${randomUUID()}${safeExtension ? `.${safeExtension}` : ""}`;
  await writeFile(path.join(UPLOADS_DIR, key), buffer);

  return { key };
}

/** Writer of a new object that is produced piece by piece (never held in memory as a whole). The caller must `close` it, also on an error. */
export interface ObjectWriter {
  key: string;
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export async function openObjectWriter({ prefix, extension }: { prefix: string; extension: string }): Promise<ObjectWriter> {
  await mkdir(path.join(UPLOADS_DIR, prefix), { recursive: true });
  const key = `${prefix}/${randomUUID()}.${extension.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase()}`;
  const handle = await open(resolveInside(key), "wx");
  return { key, write: (chunk) => handle.appendFile(chunk), close: () => handle.close() };
}

/**
 * Reads a previously-uploaded file's raw bytes back off disk, keyed by the
 * same `key` `putObject` returned. `key` reaches here from a URL param, so a
 * caller could try `clubId/../../../etc/passwd` -- resolve and check the
 * result is still inside `UPLOADS_DIR` before touching the filesystem,
 * rather than trusting `path.join`'s own `..`-normalization.
 */
export async function getObject(key: string): Promise<Buffer> {
  const root = path.resolve(UPLOADS_DIR);
  const resolved = path.resolve(root, key);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error("Invalid object key");
  }
  return readFile(resolved);
}

/** Best-effort removal of a stored file (same traversal guard as getObject). A missing file is not an error. */
export async function deleteObject(key: string): Promise<void> {
  const root = path.resolve(UPLOADS_DIR);
  const resolved = path.resolve(root, key);
  if (resolved === root || !resolved.startsWith(root + path.sep)) {
    throw new Error("Invalid object key");
  }
  await rm(resolved, { force: true });
}

function resolveInside(key: string): string {
  const root = path.resolve(UPLOADS_DIR);
  const resolved = path.resolve(root, key);
  if (resolved === root || !resolved.startsWith(root + path.sep)) throw new Error("Invalid object key");
  return resolved;
}

/** Size in bytes of a stored file (same traversal guard), so callers can cap before reading it into memory. */
export async function objectSize(key: string): Promise<number> {
  return (await stat(resolveInside(key))).size;
}

/** Overwrites an existing stored file in place (same traversal guard). */
export async function writeObject(key: string, buffer: Buffer): Promise<void> {
  await writeFile(resolveInside(key), buffer);
}

/** Streams a stored file (same traversal guard) without loading it into memory; the caller checks existence with `objectSize` first. */
export function openObjectStream(key: string): NodeJS.ReadableStream {
  return createReadStream(resolveInside(key));
}

/** Removes a whole key prefix (directory) with everything below it (same traversal guard). A missing prefix is not an error. */
export async function removePrefix(prefix: string): Promise<void> {
  await rm(resolveInside(prefix), { recursive: true, force: true });
}

/** True if anything (a file or a directory, also an empty one) exists at the prefix (same traversal guard); any other error than "missing" is thrown. */
export async function prefixExists(prefix: string): Promise<boolean> {
  try {
    await stat(resolveInside(prefix));
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return false;
    throw err;
  }
}

/** Last modification time of a stored file in epoch milliseconds (same traversal guard). */
export async function objectMtimeMs(key: string): Promise<number> {
  return (await stat(resolveInside(key))).mtimeMs;
}

/** Lists the stored files below a key prefix (recursive, relative keys with `/`); an unknown prefix yields nothing. */
export async function listObjects(prefix: string): Promise<string[]> {
  const root = resolveInside(prefix);
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), next);
      else if (entry.isFile()) out.push(next);
    }
  };
  await walk(root, prefix);
  return out;
}
