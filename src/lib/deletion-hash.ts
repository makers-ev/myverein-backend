import { createHmac } from "node:crypto";

/**
 * Hashes of the deletion log and the slug reservation (`deleted_clubs`, `slug_reservations`): HMAC-SHA256 instead of a plain SHA-256.
 * A slug is short and guessable (the club name), so everybody with a copy of the table could try names against a plain hash; without the
 * key the value says nothing. Key: `DELETION_HASH_SECRET`, else `BETTER_AUTH_SECRET`. Changing the key makes the stored values
 * unrecognisable (reserved slugs become free, the log can no longer be matched to a name), so it must outlive the retention period.
 */
export function deletionHash(kind: "slug" | "account", value: string): string {
  const key = process.env.DELETION_HASH_SECRET || process.env.BETTER_AUTH_SECRET;
  if (!key) throw new Error("DELETION_HASH_SECRET or BETTER_AUTH_SECRET must be set");
  return createHmac("sha256", key).update(`club-deletion:v1:${kind}:${value}`, "utf8").digest("hex");
}
