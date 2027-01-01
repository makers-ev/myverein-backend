/**
 * Error summaries without data (Wave 18 W7). `err.message` of a database error contains the failed query and its parameters (names,
 * ids, addresses), a filesystem error its path. What may be stored in a row or a log is therefore only the class of the error and its
 * machine code: SQLSTATE (`23503`), errno (`ENOSPC`) or a code of our own (`club_jobs_running`), looked up along the `cause` chain.
 */

const SQLSTATE = /^[0-9A-Z]{5}$/;
const ERRNO = /^E[A-Z0-9_]{2,30}$/;

/** An error whose `code` is chosen in the source (never built from data), so it may be stored and shown. */
export class CodedError extends Error {
  readonly safeCode: string;
  constructor(safeCode: string, options: { cause?: unknown } = {}) {
    super(safeCode, options);
    this.name = "CodedError";
    this.safeCode = safeCode;
  }
}

const className = (err: Error): string => {
  const name = err.constructor?.name && err.constructor.name !== "Error" ? err.constructor.name : err.name;
  return /^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(name) ? name : "Error";
};

/** Machine code of the error or one of its causes (at most 5 deep), or null. */
export function errorCodeOf(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    if (current instanceof CodedError) return current.safeCode;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && (SQLSTATE.test(code) || ERRNO.test(code))) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** `DrizzleQueryError 23503`, `CodedError club_jobs_running`, `Error`: class and code, never the message. */
export function safeErrorSummary(err: unknown): string {
  if (!(err instanceof Error)) return "unknown error";
  const code = errorCodeOf(err);
  return code ? `${className(err)} ${code}` : className(err);
}

/** True for errors of the database driver: their message carries the statement and its parameters. */
export function isDatabaseError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (className(current) === "DrizzleQueryError" || className(current) === "DatabaseError" || "severity" in current) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
