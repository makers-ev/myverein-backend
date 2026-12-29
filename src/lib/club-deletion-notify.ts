import { and, eq, inArray } from "drizzle-orm";

import { organization, user } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { clubDeletionRequests } from "../db/schema/club-deletion.js";
import { jobs } from "../db/schema/jobs.js";
import { clubMailLanguage } from "./club-settings.js";
import { clubOwners } from "./dpa.js";
import { enqueue, type JobExecutor } from "./jobs/queue.js";
import type { JobContext } from "./jobs/registry.js";
import { logger } from "./logger.js";
import { formatIsoDay, tr } from "./notify/i18n.js";
import { notify } from "./notify/dispatcher.js";

/**
 * Notifications of the club deletion (Wave 18 B6), through the central pipeline (`notify`):
 *
 *   announce       once, when the request is created: ALL members (with their guardians) by e-mail and push, in-app for the banner
 *   rescheduled    when a platform hold ends and the date moved
 *   reminder_7d    to the owner(s) 7 days after the request
 *   reminder_2d    to the owner(s) 2 days before the date
 *   confirmation   to the owner(s) after the deletion: club name, date and protocol number, nothing else
 *
 * The messages are `mandatory` (a legal notice, no opt-out; only "no push at all" is honoured, like every mandatory message), have
 * their own event keys (`club_deletion.*`) and are idempotent per request (`refId`). Members without an e-mail address only see the
 * in-app banner. The confirmation is sent AFTER the club is gone: it carries the name from the job payload (scrubbed when sent) and
 * addresses accounts by id, never a club member row.
 */

export const CLUB_DELETION_NOTIFY_JOB_TYPE = "club_deletion_notify";
export type DeletionNoticeKind = "announce" | "rescheduled" | "reminder_7d" | "reminder_2d" | "confirmation";

/** Reminder days (relative to the request / the date), exported for the sweeper and the tests. */
export const REMINDER_AFTER_REQUEST_DAYS = 7;
export const REMINDER_BEFORE_DATE_DAYS = 2;

const dayOf = (date: Date): string => date.toISOString().slice(0, 10);

/** Schedules one notice (dedupe key per request and kind; a re-scheduled date makes a new key). */
export async function enqueueDeletionNotice(requestId: string, kind: DeletionNoticeKind, executor: JobExecutor = db, discriminator = ""): Promise<void> {
  await enqueue({ type: CLUB_DELETION_NOTIFY_JOB_TYPE, payload: { requestId, kind }, dedupeKey: `${CLUB_DELETION_NOTIFY_JOB_TYPE}:${requestId}:${kind}${discriminator}` }, executor);
}

interface Text {
  title: string;
  body: string;
}

function announceText(lang: "de" | "en", clubName: string, date: string, kind: "announce" | "rescheduled"): Text {
  const when = formatIsoDay(date, lang);
  return {
    title: tr(lang, `„${clubName}“ wird am ${when} bei MyVerein gelöscht`, `"${clubName}" will be deleted at MyVerein on ${when}`),
    body: tr(
      lang,
      `${kind === "rescheduled" ? "Der Termin hat sich geändert: " : ""}Der Vorsitz hat beantragt, die Daten des Vereins „${clubName}“ bei MyVerein zu löschen. Am ${when} werden alle Daten des Vereins unwiderruflich gelöscht, auch Mitgliederdaten, Dokumente und Dateien. Bis dahin ist der Verein schreibgeschützt; der Vorsitz kann die Löschung abbrechen.\n\nDein Auskunftsrecht bleibt bestehen: Bis zum ${when} kannst du deine eigenen Daten exportieren (Datenschutz-Einstellungen in deinem Profil) und Auskunft zu deinen Daten verlangen. Dein Konto bleibt bestehen, wenn du auch in einem anderen Verein bist oder es behalten möchtest; nur die Daten dieses Vereins verschwinden.\n\nDie Löschung betrifft nur die Daten bei MyVerein. Ob der Verein rechtlich aufgelöst wird, ist davon unabhängig.`,
      `${kind === "rescheduled" ? "The date has changed: " : ""}The chairperson has asked for the data of "${clubName}" to be deleted at MyVerein. On ${when} all data of the club will be deleted irreversibly, including member data, documents and files. Until then the club is read-only; the chairperson can cancel the deletion.\n\nYour right of access remains: until ${when} you can export your own data (privacy settings in your profile) and request information about your data. Your account stays if you are in another club or want to keep it; only the data of this club disappears.\n\nThe deletion concerns the data at MyVerein only. Whether the club is dissolved legally is independent of it.`,
    ),
  };
}

function reminderText(lang: "de" | "en", clubName: string, date: string, kind: "reminder_7d" | "reminder_2d"): Text {
  const when = formatIsoDay(date, lang);
  return {
    title: tr(lang, `Erinnerung: „${clubName}“ wird am ${when} gelöscht`, `Reminder: "${clubName}" will be deleted on ${when}`),
    body: tr(
      lang,
      `Die Daten des Vereins „${clubName}“ werden am ${when} bei MyVerein unwiderruflich gelöscht.${kind === "reminder_2d" ? " Das ist in 2 Tagen." : ""} Bis dahin kannst du die Löschung abbrechen (Verein, Einstellungen, Gefahrenzone) und das Vereinsarchiv herunterladen. Danach ist keine Wiederherstellung möglich.`,
      `The data of "${clubName}" will be deleted irreversibly at MyVerein on ${when}.${kind === "reminder_2d" ? " That is in 2 days." : ""} Until then you can cancel the deletion (club, settings, danger zone) and download the club archive. Afterwards nothing can be restored.`,
    ),
  };
}

/** Job `club_deletion_notify`. A request that is no longer waiting (cancelled, running, done) sends nothing, except the confirmation. */
export async function handleClubDeletionNotify(job: JobContext): Promise<void> {
  const requestId = job.payload.requestId;
  const kind = job.payload.kind as DeletionNoticeKind | undefined;
  if (typeof requestId !== "string" || !kind) return;
  if (kind === "confirmation") return sendConfirmation(job, requestId);

  const [req] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, requestId)).limit(1);
  if (!req || !["requested", "on_hold"].includes(req.status)) return;
  if (req.status === "on_hold" && kind !== "announce") return;
  const [club] = await db.select({ name: organization.name }).from(organization).where(eq(organization.id, req.clubId)).limit(1);
  if (!club) return;
  const lang = await clubMailLanguage(db, req.clubId);
  const date = dayOf(req.scheduledFor);

  if (kind === "announce" || kind === "rescheduled") {
    const text = announceText(lang, club.name, date, kind);
    await notify({
      clubId: req.clubId,
      class: "mandatory",
      eventKey: "club_deletion.announced",
      refId: kind === "rescheduled" ? `${req.id}#${date}` : req.id,
      audience: { all: true, includeGuardians: true },
      content: { ...text, template: "notice", lang },
      channels: ["in_app", "email", "push"],
      limit: 50_000,
    });
    return;
  }
  const owners = await clubOwners(req.clubId);
  if (owners.length === 0) return;
  const text = reminderText(lang, club.name, date, kind);
  await notify({
    clubId: req.clubId,
    class: "mandatory",
    eventKey: "club_deletion.reminder",
    refId: `${req.id}#${kind}`,
    recipients: owners.map((o) => ({ userId: o.userId, name: o.name, email: o.email })),
    content: { ...text, template: "reminder", lang },
    channels: ["in_app", "email"],
  });
}

/** After the deletion: to the owners of the club (account ids from the job payload) with club name, date and protocol number only. */
async function sendConfirmation(job: JobContext, requestId: string): Promise<void> {
  const clubName = typeof job.payload.clubName === "string" ? job.payload.clubName : null;
  const protocolId = typeof job.payload.protocolId === "string" ? job.payload.protocolId : null;
  const deletedAt = typeof job.payload.deletedAt === "string" ? job.payload.deletedAt : null;
  const ownerIds = Array.isArray(job.payload.ownerUserIds) ? job.payload.ownerUserIds.filter((v): v is string => typeof v === "string") : [];
  if (!clubName || !protocolId || !deletedAt) return;
  const owners = ownerIds.length > 0 ? await db.select({ id: user.id, name: user.name, email: user.email }).from(user).where(inArray(user.id, ownerIds)) : [];
  if (owners.length > 0) {
    const when = formatIsoDay(deletedAt.slice(0, 10));
    await notify({
      clubId: null,
      class: "mandatory",
      eventKey: "club_deletion.confirmed",
      refId: requestId,
      recipients: owners.map((o) => ({ userId: o.id, name: o.name, email: o.email })),
      content: {
        title: `„${clubName}“ wurde bei MyVerein gelöscht`,
        body: `Die Daten des Vereins „${clubName}“ wurden am ${when} bei MyVerein unwiderruflich gelöscht.\n\nLöschprotokoll-Nummer: ${protocolId}\n\nDas Löschprotokoll enthält nur Metadaten (Datum und Zahlen), keine Namen und keine Mitgliederdaten. Bitte hebe diese Nummer als Nachweis auf. Die Daten können nicht wiederhergestellt werden; Sicherungskopien laufen nach der üblichen Aufbewahrungsfrist aus.`,
        template: "notice",
        lang: "de",
      },
      channels: ["in_app", "email"],
    });
  }
  // The name and the owners of the club must not stay in the (finished) job row.
  await db.update(jobs).set({ payload: { requestId, kind: "confirmation", scrubbed: true } }).where(and(eq(jobs.id, job.id)));
  logger.info({ requestId, recipients: owners.length }, "[club-deletion] confirmation sent");
}
