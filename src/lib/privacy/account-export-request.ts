import { and, desc, eq, lt, sql } from "drizzle-orm";

import { user } from "../../auth/auth-schema.js";
import { db } from "../../db/client.js";
import { accountEmailChanges, accountExportRequests } from "../../db/schema/account-export.js";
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
  const [changed] = await db.select({ at: accountEmailChanges.changedAt }).from(accountEmailChanges).where(eq(accountEmailChanges.userId, target.id));
  if (changed && changed.at.getTime() > Date.now() - EMAIL_CHANGE_COOLDOWN_MS) throw new ConflictError("The e-mail address of this account was changed recently", { details: { code: "email_recently_changed" } });
  if (!canSendMail()) throw new ServiceUnavailableError("Mail sending is not configured", { details: { code: "mail_not_configured" } });
  await enforceLimit({ bucket: "account-export.target", subject: target.id, windowMs: DAY_MS, max: PER_ACCOUNT_AND_DAY }, "This account already received several exports today, try again tomorrow");

  // One transaction: without the mail there is neither a record nor an audit entry claiming that an export was sent.
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(accountExportRequests).values({ userId: target.id, requestedBy: input.adminId, reason: input.reason }).returning({ id: accountExportRequests.id, createdAt: accountExportRequests.createdAt });
    await writeAudit(tx, { eventType: "admin.account_export", subjectId: target.id, clubId: null, actorUserId: input.adminId, payload: { exportRequestId: row!.id, userId: target.id } });
    await notify(
      {
        clubId: null,
        class: "mandatory",
        eventKey: ACCOUNT_EXPORT_EVENT_KEY,
        refId: row!.id,
        recipients: [{ userId: target.id, name: target.name, email: target.email }],
        content: { ...TEXT, template: "notice" },
        channels: ["email"],
      },
      tx,
    );
    return row!;
  });
}

export interface AccountExportRequestView {
  id: string;
  userId: string;
  /** Platform admin who asked; NULL once that account is gone. */
  requestedBy: string | null;
  reason: string;
  createdAt: Date;
  /** `queued` includes attempts that will be repeated; `sent` = accepted by the mail server; `failed` is final. */
  status: "queued" | "sent" | "failed";
  /** Why it failed (`address_not_verified`, `export_too_large`, `job_dead`, code of the mail server, ...); NULL otherwise. */
  code: string | null;
  sentAt: Date | null;
}

const LIST_LIMIT = 50;

/** The newest requests (of one account) with the outcome of their mail. Never an address or the content. */
export async function listAccountExportRequests(userId?: string): Promise<AccountExportRequestView[]> {
  const rows = await db
    .select({
      id: accountExportRequests.id,
      userId: accountExportRequests.userId,
      requestedBy: accountExportRequests.requestedBy,
      reason: accountExportRequests.reason,
      createdAt: accountExportRequests.createdAt,
      delivery: messageDeliveries.status,
      errorCode: messageDeliveries.errorCode,
      sentAt: messageDeliveries.sentAt,
    })
    .from(accountExportRequests)
    .leftJoin(messageDeliveries, and(eq(messageDeliveries.eventKey, ACCOUNT_EXPORT_EVENT_KEY), eq(messageDeliveries.refId, sql`${accountExportRequests.id}::text`)))
    .where(userId === undefined ? undefined : eq(accountExportRequests.userId, userId))
    .orderBy(desc(accountExportRequests.createdAt), desc(accountExportRequests.id))
    .limit(LIST_LIMIT);
  return rows.map(({ delivery, errorCode, ...r }) => {
    const status = delivery === "sent" ? "sent" : delivery === "queued" || delivery === "sending" ? "queued" : "failed";
    return { ...r, status, code: status === "failed" ? (errorCode ?? delivery ?? "not_queued") : null };
  });
}

/** Retention: removes the record of sent exports after three years. */
export async function purgeAccountExportRequests(now: Date = new Date()): Promise<number> {
  const rows = await db.delete(accountExportRequests).where(lt(accountExportRequests.createdAt, new Date(now.getTime() - REQUEST_RETENTION_MS))).returning({ id: accountExportRequests.id });
  return rows.length;
}
