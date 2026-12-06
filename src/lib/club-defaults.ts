import { sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { clubSettings } from "../db/schema/club-settings.js";
import type { ClubRegistrationRow } from "../db/schema/club-registrations.js";
import { defaultSignature } from "./club-setup.js";
import { type DbExecutor, ensureDefaultCategories } from "./club-members.js";
import { ensureDefaultForms } from "./form-defaults.js";

/** The values taken over from the founding application (D10): letterhead address, register line and controller. Pure, unit-testable. */
export function registrationDefaults(reg: Pick<ClubRegistrationRow, "clubName" | "legalForm" | "registerCourt" | "registerNumber" | "street" | "postalCode" | "city">) {
  const address = `${reg.street.trim()}, ${reg.postalCode.trim()} ${reg.city.trim()}`;
  const court = reg.registerCourt?.trim();
  const number = reg.registerNumber?.trim();
  return {
    letterheadAddress: address,
    // The register line only exists for a registered association (e. V.) with both values.
    letterheadRegister: reg.legalForm === "e_v" && court && number ? `${court}, ${number}` : null,
    privacyController: `${reg.clubName.trim()}, ${address}`,
    senderName: reg.clubName.trim(),
    signature: defaultSignature(reg.clubName.trim()),
  };
}

/** `coalesce(existing, excluded)`: keeps a value somebody already set and only fills an empty column. */
const keep = (col: PgColumn) => sql`coalesce(${col}, excluded.${sql.identifier(col.name)})`;

/**
 * Standard values of a freshly approved club (Wave 17 B3), so the setup can say "Standard aktiv, hier anpassen" instead of
 * starting empty: default categories, the standard forms (incl. the exit form), sender name = club name, the standard
 * signature, and letterhead / register / controller from the founding application. NOT seeded: privacy contact, representatives,
 * contact line (the application holds no such data). `setup_intro_pending` is raised so the intro shows the setup once.
 *
 * Idempotent and never overwrites: an existing value stays, a value that is still empty is filled; the intro flag is only
 * set when the settings row is created here, so a second run cannot raise it again after the board has seen it.
 *
 * Runs on the executor of the approval transaction on purpose: the exit form is created by `ensureDefaultForms` (the same code
 * `ensureExitForm` / `ensureClubFormDefaults` run, which would open a second connection and wait for the uncommitted categories).
 */
export async function seedClubDefaults(clubId: string, registration: ClubRegistrationRow, executor: DbExecutor): Promise<void> {
  await ensureDefaultCategories(clubId, executor);
  await ensureDefaultForms(clubId, executor);
  const v = registrationDefaults(registration);
  await executor
    .insert(clubSettings)
    .values({ clubId, ...v, setupIntroPending: true })
    .onConflictDoUpdate({
      target: clubSettings.clubId,
      set: {
        senderName: keep(clubSettings.senderName),
        signature: keep(clubSettings.signature),
        letterheadAddress: keep(clubSettings.letterheadAddress),
        letterheadRegister: keep(clubSettings.letterheadRegister),
        privacyController: keep(clubSettings.privacyController),
      },
    });
}
