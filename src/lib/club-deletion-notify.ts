import { and, eq, gt, inArray, like, sql } from "drizzle-orm";

import { organization, user } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { clubDeletionRequests, type ClubDeletionRequestRow } from "../db/schema/club-deletion.js";
import { messageDeliveries } from "../db/schema/communication.js";
import { jobs } from "../db/schema/jobs.js";
import { clubMailLanguage } from "./club-settings.js";
import { clubOwners } from "./dpa.js";
import { enqueue, type JobExecutor } from "./jobs/queue.js";
import type { JobContext } from "./jobs/registry.js";
import { logger } from "./logger.js";
import { formatIsoDay, tr } from "./notify/i18n.js";
import { notify } from "./notify/dispatcher.js";
import { CodedError } from "./safe-error.js";

/**
 * Notifications of the club deletion (Wave 18 B6), through the central pipeline (`notify`):
 *
 *   announce       once, when the request is created: ALL members (with their guardians) by e-mail and push, in-app for the banner
 *   rescheduled    whenever the platform moves the date (release of a hold, expedite): ALL members
 *   cancelled      when the deletion is taken back: ALL members, but only if they had been told about it
 *   reminder_7d    to the owner(s) 7 days after the request
 *   reminder_2d    to the owner(s) 2 days before the date (again when the date moved)
 *   confirmation   to the owner(s) after the deletion: club name, date and protocol number, nothing else
 *
 * The messages are `mandatory` (a legal notice, no opt-out; only "no push at all" is honoured, like every mandatory message), have
 * their own event keys (`club_deletion.*`, also sent for a suspended club) and are idempotent per request and date (`refId`). The text
 * says who started the deletion: only a request of the club itself (`origin = owner`) can be cancelled by the owner. Members without an
 * e-mail address only see the in-app banner. The confirmation is sent AFTER the club is gone: it carries the name from the job payload
 * (scrubbed when the job ends, however it ends); the name is only in the e-mail, whose stored copy is wiped once it is sent.
 */

export const CLUB_DELETION_NOTIFY_JOB_TYPE = "club_deletion_notify";
export type DeletionNoticeKind = "announce" | "rescheduled" | "cancelled" | "reminder_7d" | "reminder_2d" | "confirmation";

/** Reminder days (relative to the request / the date), exported for the sweeper and the tests. */
export const REMINDER_AFTER_REQUEST_DAYS = 7;
export const REMINDER_BEFORE_DATE_DAYS = 2;
const DAY_MS = 86_400_000;

const dayOf = (date: Date): string => date.toISOString().slice(0, 10);
/** Calendar days (UTC, like the date in the texts) from now to the date; never negative. */
const daysUntil = (date: Date, now: Date): number => Math.max(0, Math.round((Date.parse(dayOf(date)) - Date.parse(dayOf(now))) / DAY_MS));

/** Schedules one notice. The dedupe key is per request and kind; `discriminator` (date, releases) makes a new one when the situation changed. */
export async function enqueueDeletionNotice(requestId: string, kind: DeletionNoticeKind, executor: JobExecutor = db, discriminator = ""): Promise<boolean> {
  const { created } = await enqueue({ type: CLUB_DELETION_NOTIFY_JOB_TYPE, payload: { requestId, kind }, dedupeKey: `${CLUB_DELETION_NOTIFY_JOB_TYPE}:${requestId}:${kind}${discriminator}` }, executor);
  return created;
}

type Lang = "de" | "en";
interface Text {
  title: string;
  body: string;
}

function announceText(lang: Lang, clubName: string, date: string, kind: "announce" | "rescheduled", byPlatform: boolean): Text {
  const when = formatIsoDay(date, lang);
  const moved = kind === "rescheduled";
  const de = [
    `${moved ? "Der Termin hat sich geändert: " : ""}${byPlatform ? `Der Betreiber von MyVerein löscht die Daten des Vereins „${clubName}“.` : `Der Vorsitz hat beantragt, die Daten des Vereins „${clubName}“ bei MyVerein zu löschen.`} Am ${when} werden alle Daten des Vereins unwiderruflich gelöscht, auch Mitgliederdaten, Dokumente und Dateien. Bis dahin ist der Verein schreibgeschützt${byPlatform ? "." : "; der Vorsitz kann die Löschung abbrechen."}`,
    `Dein Auskunftsrecht bleibt bestehen: Bis zum ${when} kannst du deine eigenen Daten exportieren (Datenschutz-Einstellungen in deinem Profil) und Auskunft zu deinen Daten verlangen. Dein Konto bleibt bestehen, wenn du auch in einem anderen Verein bist oder es behalten möchtest; nur die Daten dieses Vereins verschwinden.`,
    "Die Löschung betrifft nur die Daten bei MyVerein. Ob der Verein rechtlich aufgelöst wird, ist davon unabhängig.",
  ];
  const en = [
    `${moved ? "The date has changed: " : ""}${byPlatform ? `The operator of MyVerein is deleting the data of "${clubName}".` : `The chairperson has asked for the data of "${clubName}" to be deleted at MyVerein.`} On ${when} all data of the club will be deleted irreversibly, including member data, documents and files. Until then the club is read-only${byPlatform ? "." : "; the chairperson can cancel the deletion."}`,
    `Your right of access remains: until ${when} you can export your own data (privacy settings in your profile) and request information about your data. Your account stays if you are in another club or want to keep it; only the data of this club disappears.`,
    "The deletion concerns the data at MyVerein only. Whether the club is dissolved legally is independent of it.",
  ];
  return {
    title: tr(lang, `„${clubName}“ wird am ${when} bei MyVerein gelöscht`, `"${clubName}" will be deleted at MyVerein on ${when}`),
    body: tr(lang, de, en).join("\n\n"),
  };
}

function reminderText(lang: Lang, clubName: string, date: string, daysLeft: number | null, byPlatform: boolean): Text {
  const when = formatIsoDay(date, lang);
  const left = daysLeft === null ? "" : daysLeft === 0 ? tr(lang, " Das ist heute.", " That is today.") : daysLeft === 1 ? tr(lang, " Das ist morgen.", " That is tomorrow.") : tr(lang, ` Das ist in ${daysLeft} Tagen.`, ` That is in ${daysLeft} days.`);
  return {
    title: tr(lang, `Erinnerung: „${clubName}“ wird am ${when} gelöscht`, `Reminder: "${clubName}" will be deleted on ${when}`),
    body: byPlatform
      ? tr(
          lang,
          `Der Betreiber von MyVerein löscht die Daten des Vereins „${clubName}“ am ${when} unwiderruflich.${left} Bis dahin kannst du das Vereinsarchiv herunterladen (Verein, Einstellungen, Gefahrenzone). Diese Löschung kann nur der Betreiber zurücknehmen; bei Fragen wende dich an den Support. Danach ist keine Wiederherstellung möglich.`,
          `The operator of MyVerein will delete the data of "${clubName}" irreversibly on ${when}.${left} Until then you can download the club archive (club, settings, danger zone). Only the operator can take this deletion back; please contact support if you have questions. Afterwards nothing can be restored.`,
        )
      : tr(
          lang,
          `Die Daten des Vereins „${clubName}“ werden am ${when} bei MyVerein unwiderruflich gelöscht.${left} Bis dahin kannst du die Löschung abbrechen (Verein, Einstellungen, Gefahrenzone) und das Vereinsarchiv herunterladen. Danach ist keine Wiederherstellung möglich.`,
          `The data of "${clubName}" will be deleted irreversibly at MyVerein on ${when}.${left} Until then you can cancel the deletion (club, settings, danger zone) and download the club archive. Afterwards nothing can be restored.`,
        ),
  };
}

const cancelledText = (lang: Lang, clubName: string): Text => ({
  title: tr(lang, `„${clubName}“ wird nicht gelöscht`, `"${clubName}" will not be deleted`),
  body: tr(
    lang,
    `Die angekündigte Löschung des Vereins „${clubName}“ bei MyVerein wurde abgebrochen. Alle Daten bleiben erhalten, und der Verein kann wieder wie gewohnt genutzt werden. Du musst nichts tun.`,
    `The announced deletion of "${clubName}" at MyVerein was cancelled. All data stays, and the club can be used as before. You do not have to do anything.`,
  ),
});

/** Job `club_deletion_notify`. A request that is no longer waiting (cancelled, running, done) sends nothing, except the cancel notice and the confirmation. */
export async function handleClubDeletionNotify(job: JobContext): Promise<void> {
  const requestId = job.payload.requestId;
  const kind = job.payload.kind as DeletionNoticeKind | undefined;
  if (typeof requestId !== "string" || !kind) return;
  if (kind === "confirmation") return sendConfirmation(job, requestId);

  const [req] = await db.select().from(clubDeletionRequests).where(eq(clubDeletionRequests.id, requestId)).limit(1);
  if (!req) return;
  if (kind === "cancelled") return sendCancelled(req);
  if (!["requested", "on_hold"].includes(req.status)) return;
  if (req.status === "on_hold" && kind !== "announce") return;
  const [club] = await db.select({ name: organization.name }).from(organization).where(eq(organization.id, req.clubId)).limit(1);
  if (!club) return;
  const lang = await clubMailLanguage(db, req.clubId);
  const date = dayOf(req.scheduledFor);
  const byPlatform = req.origin === "platform";

  if (kind === "announce" || kind === "rescheduled") {
    await notify({
      clubId: req.clubId,
      class: "mandatory",
      eventKey: "club_deletion.announced",
      // Per moved date, not per day: a date that moved away and back is news again.
      refId: kind === "rescheduled" ? `${req.id}#${req.scheduledFor.toISOString()}` : req.id,
      audience: { all: true, includeGuardians: true },
      content: { ...announceText(lang, club.name, date, kind, byPlatform), template: "notice", lang },
      channels: ["in_app", "email", "push"],
      limit: 50_000,
    });
    return;
  }
  const owners = await clubOwners(req.clubId);
  if (owners.length === 0) return;
  await notify({
    clubId: req.clubId,
    class: "mandatory",
    eventKey: "club_deletion.reminder",
    refId: kind === "reminder_2d" ? `${req.id}#${kind}#${date}` : `${req.id}#${kind}`,
    recipients: owners.map((o) => ({ userId: o.userId, name: o.name, email: o.email })),
    content: { ...reminderText(lang, club.name, date, kind === "reminder_2d" ? daysUntil(req.scheduledFor, new Date()) : null, byPlatform), template: "reminder", lang },
    channels: ["in_app", "email"],
  });
}

/** The members are only told about the cancel if the deletion had been announced to them. */
async function sendCancelled(req: ClubDeletionRequestRow): Promise<void> {
  if (req.status !== "cancelled") return;
  // The announcement is being written right now: wait for it (the queue retries), otherwise nobody would seem to know about it.
  const [announcing] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.type, CLUB_DELETION_NOTIFY_JOB_TYPE), eq(jobs.status, "running"), gt(jobs.lockedUntil, sql`now()`), sql`${jobs.payload}->>'requestId' = ${req.id}`, sql`${jobs.payload}->>'kind' IN ('announce', 'rescheduled')`))
    .limit(1);
  if (announcing) throw new CodedError("announcement_running");
  const [announced] = await db.select({ id: messageDeliveries.id }).from(messageDeliveries).where(and(eq(messageDeliveries.eventKey, "club_deletion.announced"), like(messageDeliveries.refId, `${req.id}%`))).limit(1);
  if (!announced) return;
  const [club] = await db.select({ name: organization.name }).from(organization).where(eq(organization.id, req.clubId)).limit(1);
  if (!club) return;
  const lang = await clubMailLanguage(db, req.clubId);
  await notify({
    clubId: req.clubId,
    class: "mandatory",
    eventKey: "club_deletion.cancelled",
    refId: req.id,
    audience: { all: true, includeGuardians: true },
    content: { ...cancelledText(lang, club.name), template: "notice", lang },
    channels: ["in_app", "email", "push"],
    limit: 50_000,
  });
}

// --- confirmation -----------------------------------------------------------------------------------------------------------

/** Attempts of the confirmation job (club name and owners exist nowhere else any more, so it tries longer than others). */
export const CONFIRMATION_MAX_ATTEMPTS = 10;

/** The name and the owners of the club must not stay in a job row that is over. */
async function scrubConfirmationJob(jobId: string, requestId: string): Promise<void> {
  await db.update(jobs).set({ payload: { requestId, kind: "confirmation", scrubbed: true } }).where(eq(jobs.id, jobId));
}

/** Confirmation jobs that ended without their handler (process killed on the last attempt): called by the sweeper. Returns the number. */
export async function scrubFinishedConfirmations(): Promise<number> {
  const rows = await db
    .update(jobs)
    .set({ payload: sql`jsonb_build_object('requestId', ${jobs.payload}->'requestId', 'kind', 'confirmation', 'scrubbed', true)` })
    .where(and(eq(jobs.type, CLUB_DELETION_NOTIFY_JOB_TYPE), inArray(jobs.status, ["done", "dead"]), sql`${jobs.payload}->>'kind' = 'confirmation'`, sql`${jobs.payload}->'scrubbed' IS NULL`))
    .returning({ id: jobs.id });
  return rows.length;
}

/** After the deletion: to the owners of the club (account ids from the job payload) with club name, date and protocol number only. */
async function sendConfirmation(job: JobContext, requestId: string): Promise<void> {
  try {
    await deliverConfirmation(job, requestId);
  } catch (err) {
    if (job.attempt >= job.maxAttempts) {
      await scrubConfirmationJob(job.id, requestId);
      logger.error({ requestId }, "[club-deletion] confirmation could not be sent");
    }
    throw err;
  }
  await scrubConfirmationJob(job.id, requestId);
}

async function deliverConfirmation(job: JobContext, requestId: string): Promise<void> {
  const clubName = typeof job.payload.clubName === "string" ? job.payload.clubName : null;
  const protocolId = typeof job.payload.protocolId === "string" ? job.payload.protocolId : null;
  const deletedAt = typeof job.payload.deletedAt === "string" ? job.payload.deletedAt : null;
  const ownerIds = Array.isArray(job.payload.ownerUserIds) ? job.payload.ownerUserIds.filter((v): v is string => typeof v === "string") : [];
  if (!clubName || !protocolId || !deletedAt || ownerIds.length === 0) return;
  const owners = await db.select({ id: user.id, name: user.name, email: user.email }).from(user).where(inArray(user.id, ownerIds));
  if (owners.length === 0) return;
  const when = formatIsoDay(deletedAt.slice(0, 10));
  const title = "Die Löschung deines Vereins bei MyVerein ist abgeschlossen";
  const protocol = `Löschprotokoll-Nummer: ${protocolId}`;
  const common = { clubId: null, class: "mandatory", eventKey: "club_deletion.confirmed", refId: requestId, recipients: owners.map((o) => ({ userId: o.id, name: o.name, email: o.email })) } as const;
  // The copy in the app stays stored, so it does not name the club.
  await notify({ ...common, content: { title, body: `Alle Daten des Vereins wurden am ${when} unwiderruflich gelöscht.\n\n${protocol}\n\nEinzelheiten stehen in der E-Mail, die du dazu bekommst.`, template: "notice", lang: "de" }, channels: ["in_app"] });
  // The e-mail names it; `sensitive`: its stored text is wiped as soon as it is sent (or failed for good).
  await notify({
    ...common,
    content: {
      title,
      body: `Die Daten des Vereins „${clubName}“ wurden am ${when} bei MyVerein unwiderruflich gelöscht.\n\n${protocol}\n\nDas Löschprotokoll enthält nur Metadaten (Datum und Zahlen), keine Namen und keine Mitgliederdaten. Bitte hebe diese Nummer als Nachweis auf. Die Daten können nicht wiederhergestellt werden; Sicherungskopien laufen nach der üblichen Aufbewahrungsfrist aus.`,
      template: "notice",
      lang: "de",
      sensitive: true,
    },
    channels: ["email"],
  });
  logger.info({ requestId, recipients: owners.length }, "[club-deletion] confirmation sent");
}
