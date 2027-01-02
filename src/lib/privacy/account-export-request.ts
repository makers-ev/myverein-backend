import { and, eq, gt, lt } from "drizzle-orm";

import { user } from "../../auth/auth-schema.js";
import { db } from "../../db/client.js";
import { accountExportRequests } from "../../db/schema/account-export.js";
import { messageDeliveries } from "../../db/schema/communication.js";
import { writeAudit } from "../audit.js";
import { ConflictError, NotFoundError, ServiceUnavailableError } from "../errors.js";
import { notify } from "../notify/dispatcher.js";
import { canSendMail } from "../notify/mailer.js";
import { ACCOUNT_EXPORT_EVENT_KEY } from "../notify/types.js";
import { DAY_MS, enforceLimit } from "../rate-limits.js";

/** After an address change the export is not mailed for a while: an admin could otherwise redirect somebody's data to a mailbox of their own. */
const EMAIL_CHANGE_COOLDOWN_MS = 7 * DAY_MS;
const REQUEST_RETENTION_MS = 3 * 365 * DAY_MS;
const PER_ACCOUNT_AND_DAY = 3;

const TEXT = {
  title: "Deine Kontoauskunft von MyVerein",
  body: [
    "Im Anhang findest du die Daten, die wir zu deinem MyVerein-Konto gespeichert haben (Datei im Format JSON). Der Plattformbetreiber hat die Auskunft ausgelöst, verschickt wird sie nur an deine bestätigte E-Mail-Adresse.",
    "Daten aus deinen Vereinen sind nicht enthalten. Diese Auskunft bekommst du bei deinem Verein.",
    "Die Datei enthält persönliche Angaben. Leite diese E-Mail bitte nicht weiter. Wenn du keine Auskunft angefordert hast, melde dich über die Kontaktseite.",
  ].join("\n\n"),
};

/**
 * Mails the account export to the verified address of the account. The admin neither names an address nor sees the content: the file is
 * built by the mail job and exists only in that mail. Every call is a new request with its own id, so an earlier one never blocks it.
 */
export async function requestAccountExport(input: { userId: string; adminId: string; reason: string }): Promise<{ id: string; createdAt: Date }> {
  const [target] = await db.select({ id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified }).from(user).where(eq(user.id, input.userId));
  if (!target) throw new NotFoundError("User not found");
  if (!target.emailVerified) throw new ConflictError("The e-mail address of this account is not verified", { details: { code: "email_not_verified" } });
  const [changed] = await db
    .select({ id: messageDeliveries.id })
    .from(messageDeliveries)
    .where(and(eq(messageDeliveries.eventKey, "account.email_changed"), eq(messageDeliveries.userId, target.id), gt(messageDeliveries.createdAt, new Date(Date.now() - EMAIL_CHANGE_COOLDOWN_MS))))
    .limit(1);
  if (changed) throw new ConflictError("The e-mail address of this account was changed recently", { details: { code: "email_recently_changed" } });
  if (!canSendMail()) throw new ServiceUnavailableError("Mail sending is not configured", { details: { code: "mail_not_configured" } });
  await enforceLimit({ bucket: "account-export.target", subject: target.id, windowMs: DAY_MS, max: PER_ACCOUNT_AND_DAY }, "This account already received several exports today, try again tomorrow");

  const request = await db.transaction(async (tx) => {
    const [row] = await tx.insert(accountExportRequests).values({ userId: target.id, requestedBy: input.adminId, reason: input.reason }).returning({ id: accountExportRequests.id, createdAt: accountExportRequests.createdAt });
    await writeAudit(tx, { eventType: "admin.account_export", subjectId: target.id, clubId: null, actorUserId: input.adminId, payload: { exportRequestId: row!.id, userId: target.id } });
    return row!;
  });
  await notify({
    clubId: null,
    class: "mandatory",
    eventKey: ACCOUNT_EXPORT_EVENT_KEY,
    refId: request.id,
    recipients: [{ userId: target.id, name: target.name, email: target.email }],
    content: { ...TEXT, template: "notice" },
    channels: ["email"],
  });
  return request;
}

/** Retention: removes the record of sent exports after three years. */
export async function purgeAccountExportRequests(now: Date = new Date()): Promise<number> {
  const rows = await db.delete(accountExportRequests).where(lt(accountExportRequests.createdAt, new Date(now.getTime() - REQUEST_RETENTION_MS))).returning({ id: accountExportRequests.id });
  return rows.length;
}
