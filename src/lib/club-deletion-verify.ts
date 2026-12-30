import { sql } from "drizzle-orm";

import { db } from "../db/client.js";
import type { ClubDeletionRequestRow } from "../db/schema/club-deletion.js";
import { registrationLeftovers } from "./club-deletion-registration.js";
import { clubStoragePrefixes, existingStoragePrefixes } from "./media.js";

/**
 * Completion check of the club deletion (Wave 18 review B3): run by the last step before the request may become `deleted`. It looks at
 * the real database (`information_schema`), not at a list in the code, so a table added later is covered without a change here.
 */

/** Tables that keep the club id ON PURPOSE: the deletion log itself (decision D8, plain id without foreign key, metadata only). */
export const RETAINED_BY_DESIGN: Readonly<Record<string, string>> = {
  club_deletion_requests: "the deletion log: status, dates, step; `reason` and `snapshot` are cleared when the job is done",
  club_deletion_proposals: "platform proposal of a deletion (four eyes): ids and status, kept like the log; the reason is cleared when the job is done",
};

/** Every (table, column) of the database that points at a club by its name (`club_id`, `organization_id`, `active_organization_id`, ...). */
export async function clubColumns(): Promise<Array<{ table: string; column: string }>> {
  const { rows } = await db.execute(sql`
    SELECT c.table_name AS "table", c.column_name AS "column"
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name ~ '(^|_)(club|organization)_id$'
    ORDER BY 1, 2`);
  return rows as Array<{ table: string; column: string }>;
}

/** Names of the places that still know the club (tables, `files`); empty when nothing is left. Names only, never data. */
export async function deletionLeftovers(req: Pick<ClubDeletionRequestRow, "clubId" | "snapshot">): Promise<string[]> {
  const { clubId } = req;
  const left = new Set<string>();
  const exists = async (query: ReturnType<typeof sql>): Promise<boolean> => (await db.execute(sql`SELECT 1 WHERE EXISTS (${query})`)).rows.length > 0;
  for (const { table, column } of await clubColumns()) {
    if (table in RETAINED_BY_DESIGN) continue;
    if (await exists(sql`SELECT 1 FROM ${sql.identifier(table)} WHERE ${sql.identifier(column)} = ${clubId}`)) left.add(table);
  }
  if (await exists(sql`SELECT 1 FROM organization WHERE id = ${clubId}`)) left.add("organization");
  if (await exists(sql`SELECT 1 FROM audit_log WHERE subject_id = ${clubId} OR position(${clubId} in payload::text) > 0`)) left.add("audit_log");
  if (await exists(sql`SELECT 1 FROM jobs WHERE position(${clubId} in payload::text) > 0`)) left.add("jobs");
  if (await exists(sql`SELECT 1 FROM media_files WHERE starts_with(storage_key, ${`${clubId}/`}) OR starts_with(storage_key, ${`forms/${clubId}/`})`)) left.add("media_files");
  if ((await existingStoragePrefixes(clubStoragePrefixes(clubId))).length > 0) left.add("files");
  for (const place of await registrationLeftovers(req.snapshot?.registrationIds ?? [])) left.add(place);
  return [...left].sort();
}
