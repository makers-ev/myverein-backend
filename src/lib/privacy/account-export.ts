import { and, asc, desc, eq, gte, isNull, or } from "drizzle-orm";

import { account, member, organization, session, user } from "../../auth/auth-schema.js";
import { db } from "../../db/client.js";
import { accountEmailChanges, accountExportRequests } from "../../db/schema/account-export.js";
import { clubMembers } from "../../db/schema/club-members.js";
import { notificationPreferences, pushTokens } from "../../db/schema/communication.js";
import { notification, notificationState } from "../../db/schema/notifications.js";
import { deliveryRetentionDays } from "../delivery-retention.js";
import { AppError, NotFoundError } from "../errors.js";
import type { EmailAttachment } from "../email.js";

/**
 * Export of the ACCOUNT data (Art. 15 GDPR, platform operator as controller). Club data is deliberately not part of it: there the club
 * is the controller and answers through its own export (`lib/privacy/export.ts`, the contributor registry). Only the names of the clubs
 * are listed, so the person knows whom to ask.
 *
 * Every column is picked by name. Never add a whole row: `account`, `session` and `two_factor` hold password hashes, tokens and secrets.
 */

const MAX_NOTIFICATIONS = 1000;
/** Same bound as the export of a club (`export.ts`, not imported: this module is part of the mail job). */
const MAX_BYTES = 5 * 1024 * 1024;

/** The last characters are enough to tell two devices apart; the token itself can be used to send pushes. */
function maskToken(token: string): string {
  return `…${token.replace(/\]$/, "").slice(-4)}`;
}

export async function buildAccountExport(userId: string) {
  const [person] = await db
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      emailChangedAt: accountEmailChanges.changedAt,
      image: user.image,
      role: user.role,
      banned: user.banned,
      banReason: user.banReason,
      banExpires: user.banExpires,
      twoFactorEnabled: user.twoFactorEnabled,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    })
    .from(user)
    .leftJoin(accountEmailChanges, eq(accountEmailChanges.userId, user.id))
    .where(eq(user.id, userId));
  if (!person) throw new NotFoundError("User not found");

  const signInMethods = await db
    .select({ provider: account.providerId, accountId: account.accountId, scope: account.scope, createdAt: account.createdAt, updatedAt: account.updatedAt })
    .from(account)
    .where(eq(account.userId, userId))
    .orderBy(asc(account.createdAt));

  const sessions = await db
    .select({ createdAt: session.createdAt, updatedAt: session.updatedAt, expiresAt: session.expiresAt, ipAddress: session.ipAddress, userAgent: session.userAgent, impersonatedBy: session.impersonatedBy })
    .from(session)
    .where(eq(session.userId, userId))
    .orderBy(desc(session.createdAt));

  const devices = await db
    .select({ platform: pushTokens.platform, appVersion: pushTokens.appVersion, language: pushTokens.language, token: pushTokens.token, createdAt: pushTokens.createdAt, lastUsedAt: pushTokens.lastSeenAt, disabledAt: pushTokens.disabledAt })
    .from(pushTokens)
    .where(eq(pushTokens.userId, userId))
    .orderBy(asc(pushTokens.createdAt));

  const preferences = await db
    .select({ category: notificationPreferences.category, channel: notificationPreferences.channel, enabled: notificationPreferences.enabled, clubId: notificationPreferences.clubId, updatedAt: notificationPreferences.updatedAt })
    .from(notificationPreferences)
    .where(eq(notificationPreferences.userId, userId))
    .orderBy(asc(notificationPreferences.category), asc(notificationPreferences.channel));

  const received = await db
    .select({
      id: notification.id,
      kind: notification.kind,
      targetUserId: notification.targetUserId,
      translationKey: notification.translationKey,
      translations: notification.translations,
      dedupeKey: notification.dedupeKey,
      createdAt: notification.createdAt,
      read: notificationState.read,
      readAt: notificationState.readAt,
      deleted: notificationState.deleted,
      deletedAt: notificationState.deletedAt,
    })
    .from(notification)
    .leftJoin(notificationState, and(eq(notificationState.notificationId, notification.id), eq(notificationState.userId, userId)))
    // Broadcasts from before the account existed were not addressed to this person.
    .where(or(eq(notification.targetUserId, userId), and(isNull(notification.targetUserId), gte(notification.createdAt, person.createdAt))))
    .orderBy(desc(notification.createdAt))
    .limit(MAX_NOTIFICATIONS + 1);

  const clubs = await db
    .select({ id: organization.id, name: organization.name, accountLinkedAt: member.createdAt })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, userId))
    .orderBy(asc(organization.name));
  // Clubs the account once belonged to may still hold a member record; an unlinked record (linked by mistake) is not this person's.
  const former = await db
    .selectDistinct({ id: organization.id, name: organization.name })
    .from(clubMembers)
    .innerJoin(organization, eq(organization.id, clubMembers.clubId))
    .where(and(eq(clubMembers.lastUserId, userId), isNull(clubMembers.memberId), isNull(clubMembers.accountUnlinkedAt)))
    .orderBy(asc(organization.name));
  const current = new Set(clubs.map((c) => c.id));

  const exportsSent = await db.select({ createdAt: accountExportRequests.createdAt }).from(accountExportRequests).where(eq(accountExportRequests.userId, userId)).orderBy(desc(accountExportRequests.createdAt));

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    account: person,
    signInMethods,
    // A session the platform support opened in the person's name carries the address and browser of the support, not of the person.
    sessions: sessions.map(({ impersonatedBy, ipAddress, userAgent, ...s }) => ({ ...s, openedBySupport: impersonatedBy !== null, ipAddress: impersonatedBy ? null : ipAddress, userAgent: impersonatedBy ? null : userAgent })),
    devices: devices.map(({ token, disabledAt, ...d }) => ({ ...d, active: disabledAt === null, tokenEnding: maskToken(token) })),
    notificationPreferences: preferences,
    platformNotifications: received.slice(0, MAX_NOTIFICATIONS).map(({ targetUserId, dedupeKey, translations, ...n }) => ({
      ...n,
      toEveryone: targetUserId === null,
      // Generated notices to platform admins (a dedupe key marks them) name applicants: other people's data, so the text stays out.
      translations: n.kind === "admin" && dedupeKey !== null ? null : translations,
      read: n.read ?? false,
      deleted: n.deleted ?? false,
    })),
    platformNotificationsTruncated: received.length > MAX_NOTIFICATIONS,
    clubs: [...clubs.map((c) => ({ ...c, status: "current" as const })), ...former.filter((c) => !current.has(c.id)).map((c) => ({ ...c, accountLinkedAt: null, status: "former" as const }))],
    accountExportsSent: exportsSent,
    notes: [
      "Vereinsdaten: Für die Daten in deinen Vereinen ist der jeweilige Verein verantwortlich. Die Auskunft bekommst du je Verein unter „Mein Datenschutz“ oder direkt beim Vorstand.",
      "Nicht enthalten sind Passwörter, Sicherheitsschlüssel und Zugangstoken sowie Protokolleinträge und frühere Anfragen an die Plattform (Vereinsgründung, Beta-Zugang). Dazu gibt der Plattformbetreiber auf Anfrage Auskunft.",
      `Ebenfalls gespeichert, aber hier nicht aufgeführt: die Begründung, mit der der Plattformbetreiber eine Kontoauskunft ausgelöst hat (höchstens drei Jahre), und Versandnachweise der Nachrichten, die die Plattform an dich geschickt hat (Art, Zeitpunkt und Status; die E-Mail-Adresse darin höchstens ${deliveryRetentionDays()} Tage). Auch dazu gibt er auf Anfrage Auskunft.`,
    ],
  };
}

export type AccountExport = Awaited<ReturnType<typeof buildAccountExport>>;

/** The export as a JSON document, refused above the size every export has (`413`). */
export async function renderAccountExport(userId: string): Promise<string> {
  const json = JSON.stringify(await buildAccountExport(userId), null, 2);
  if (Buffer.byteLength(json, "utf8") > MAX_BYTES) throw new AppError("BAD_REQUEST", 413, "The export is too large to be delivered in one document");
  return json;
}

export const accountExportFilename = (now: Date = new Date()): string => `myverein-kontodaten-${now.toISOString().slice(0, 10)}.json`;

/** The attachment for the mail of `POST /admin/data-export/:userId`; NULL unless `address` still is the verified address of the account. */
export async function accountExportAttachment(userId: string | null, address: string): Promise<EmailAttachment | null> {
  if (!userId) return null;
  const [person] = await db.select({ email: user.email, emailVerified: user.emailVerified }).from(user).where(eq(user.id, userId));
  if (!person?.emailVerified || person.email.trim().toLowerCase() !== address.trim().toLowerCase()) return null;
  return { filename: accountExportFilename(), content: Buffer.from(await renderAccountExport(userId), "utf8"), contentType: "application/json" };
}
