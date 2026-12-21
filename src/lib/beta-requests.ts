import { and, count, desc, asc, eq, gt, inArray, lt, sql } from "drizzle-orm";

import { auth } from "../auth/auth.js";
import { account, session, user } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { betaRequests, type BetaRequestRow } from "../db/schema/beta-requests.js";
import { generateBetaPassword } from "./beta-password.js";
import { buildCredentialsMail, buildDeclineMail, type BetaMail } from "./beta-mail.js";
import { mailTransportConfigured, sendEmail } from "./email.js";
import { ConflictError, InternalError, NotFoundError, ServiceUnavailableError } from "./errors.js";
import { writeAudit } from "./audit.js";
import { logger } from "./logger.js";
import { recordBetaDecision } from "./metrics.js";
import { isUuid } from "./club-registrations.js";

/**
 * Beta access (Wave 21). Accepting creates a VERIFIED account, generates the initial password and mails it straight away
 * (`sendEmail`, not the notification queue: nothing rendered is stored). The password and the address are never logged, audited
 * or returned; failures are reported as short codes only.
 */

/** A claim (`accepting`) older than this is a crashed attempt and is repaired. */
export const STALE_CLAIM_MS = 10 * 60_000;
/** Minimum gap between two credential mails of one request. */
export const RESEND_COOLDOWN_MS = 60_000;
/** Without a credentials mail the credential row's own `updated_at` may trail its `created_at` by a moment. */
const PASSWORD_CHANGE_TOLERANCE_MS = 5_000;

export const OPEN_STATUSES = ["pending", "accepting"] as const;
export type BetaListStatus = "pending" | "accepted" | "declined" | "all";

export function shapeBetaRequest(r: BetaRequestRow) {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    referral: r.referral,
    status: r.status,
    createdAt: r.createdAt,
    decidedAt: r.decidedAt,
    credentialsSentAt: r.credentialsSentAt,
    mailError: r.mailError,
    declineMailSent: r.declineMailSent,
    userId: r.userId,
  };
}

/** A malformed id is "not found", not a database error (uuid column). */
export function betaRequestId(raw: string): string {
  if (!isUuid(raw)) throw new NotFoundError("Beta request not found");
  return raw;
}

export async function listBetaRequests(input: { status: BetaListStatus; page: number; pageSize: number }) {
  await repairStaleClaims();
  const where = input.status === "pending" ? inArray(betaRequests.status, [...OPEN_STATUSES]) : input.status === "all" ? undefined : eq(betaRequests.status, input.status);
  const [total] = await db.select({ n: count() }).from(betaRequests).where(where);
  const rows = await db
    .select()
    .from(betaRequests)
    .where(where)
    // Open requests: oldest first (first come, first served); decided ones: newest first.
    .orderBy(input.status === "pending" ? asc(betaRequests.createdAt) : desc(betaRequests.createdAt), asc(betaRequests.id))
    .limit(input.pageSize)
    .offset((input.page - 1) * input.pageSize);
  return { rows, total: total?.n ?? 0, counts: await betaCounts() };
}

export async function betaCounts(): Promise<{ pending: number; accepted: number; declined: number }> {
  const rows = await db.select({ status: betaRequests.status, n: count() }).from(betaRequests).groupBy(betaRequests.status);
  const n = (...statuses: string[]) => rows.filter((r) => statuses.includes(r.status)).reduce((sum, r) => sum + r.n, 0);
  return { pending: n("pending", "accepting"), accepted: n("accepted"), declined: n("declined") };
}

/** Mail failures are stored as a short code only; the error text may contain the address. */
function mailErrorCode(err: unknown): string {
  return err instanceof Error && err.message === "mail_not_configured" ? "mail_not_configured" : "send_failed";
}

async function deliver(requestId: string, to: string, mail: BetaMail, sensitive: boolean): Promise<{ sent: true } | { sent: false; code: string }> {
  try {
    await sendEmail({ to, subject: mail.subject, html: mail.html, text: mail.text, sensitive });
    return { sent: true };
  } catch (err) {
    const code = mailErrorCode(err);
    // Name only: the message of a transport error may carry the recipient.
    logger.warn({ requestId, errName: (err as Error)?.name, code }, "[beta-request] mail not sent");
    return { sent: false, code };
  }
}

async function findRequest(id: string): Promise<BetaRequestRow> {
  const [row] = await db.select().from(betaRequests).where(eq(betaRequests.id, id));
  if (!row) throw new NotFoundError("Beta request not found");
  return row;
}

const notPending = () => new ConflictError("The request is not open", { details: { code: "beta_request_not_pending" } });
const notAccepted = () => new ConflictError("The request has no accepted account", { details: { code: "beta_request_not_accepted" } });
const mailNotConfigured = () => new ServiceUnavailableError("Mail sending is not configured", { details: { code: "mail_not_configured" } });
const accountExistsError = () => new ConflictError("An account with this address already exists", { details: { code: "account_exists" } });

const accountIdOf = async (email: string): Promise<string | null> => {
  try {
    const [row] = await db.select({ id: user.id }).from(user).where(eq(user.email, email)).limit(1);
    return row?.id ?? null;
  } catch (err) {
    // No `cause`: the database error text carries the query parameters (the address).
    logger.error({ errName: (err as Error)?.name }, "[beta-request] account lookup failed");
    throw new InternalError("The account lookup failed");
  }
};

/** Puts a claimed request back to `pending` (no remains of a failed attempt). */
async function release(id: string): Promise<void> {
  await db.update(betaRequests).set({ status: "pending", decidedAt: null, decidedBy: null }).where(and(eq(betaRequests.id, id), eq(betaRequests.status, "accepting")));
}

/**
 * Repairs claims left behind by a crash (`accepting`, claim time = `decided_at` older than `STALE_CLAIM_MS`): with an account
 * the request becomes `accepted` with `mail_error = unknown` (nobody knows whether the mail went out; "send again" fixes it),
 * without one it goes back to `pending`.
 */
export async function repairStaleClaims(now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - STALE_CLAIM_MS);
  const stale = and(eq(betaRequests.status, "accepting"), lt(betaRequests.decidedAt, cutoff));
  await db.update(betaRequests).set({ status: "accepted", mailError: "unknown", credentialsSentAt: null }).where(and(stale, sql`EXISTS (SELECT 1 FROM "user" u WHERE u.id = ${betaRequests.userId})`));
  await db.update(betaRequests).set({ status: "pending", decidedAt: null, decidedBy: null, userId: null }).where(stale);
}

export async function acceptBetaRequest(rawId: string, adminId: string): Promise<{ status: "accepted"; mailSent: boolean; userId: string }> {
  const id = betaRequestId(rawId);
  // The initial password only goes out by mail: without a transport nothing is created.
  if (!mailTransportConfigured()) throw mailNotConfigured();
  await repairStaleClaims();
  // 1. Atomic claim (`decided_at` = claim time): a double click or a second admin gets 409.
  const [claimed] = await db.update(betaRequests).set({ status: "accepting", decidedBy: adminId, decidedAt: new Date() }).where(and(eq(betaRequests.id, id), eq(betaRequests.status, "pending"))).returning();
  if (!claimed) {
    await findRequest(id); // 404 for an unknown id
    throw notPending();
  }
  // 2. An existing account is never overwritten: the admin decides.
  if (await accountIdOf(claimed.email)) {
    await release(id);
    await writeAudit(db, { eventType: "beta_request.account_exists", subjectId: id, clubId: null, actorUserId: adminId, payload: { requestId: id, status: "pending" } });
    throw accountExistsError();
  }
  // 3. Account (verified from the start) with a fresh password.
  const password = generateBetaPassword();
  let userId: string | null = null;
  try {
    // `emailVerified` goes in with the creation: `requireEmailVerification` would lock out an unverified account.
    const created = await auth.api.createUser({ body: { email: claimed.email, password, name: claimed.name, role: "user", data: { emailVerified: true } } });
    userId = created.user.id;
    await db.update(betaRequests).set({ userId }).where(eq(betaRequests.id, id));
  } catch (err) {
    // Better Auth writes the user row first and the credential second (not transactional): a failure in between leaves a
    // credential-less account behind. It did not exist before the claim (checked above), so it is ours to remove.
    const adapter = (await auth.$context).internalAdapter;
    const found = userId ?? (await accountIdOf(claimed.email).catch(() => null));
    let orphaned = false;
    let foreign = false;
    if (found) {
      const [credential] = await db.select({ id: account.id }).from(account).where(eq(account.userId, found)).limit(1);
      if (credential && !userId) foreign = true; // somebody else created a complete account in the meantime: never touch it
      else {
        try {
          await adapter.deleteUser(found);
        } catch (delErr) {
          orphaned = true;
          logger.error({ requestId: id, orphanUserId: found, errName: (delErr as Error)?.name }, "[beta-request] could not remove the half-created account");
        }
      }
    }
    await release(id);
    if (foreign) throw accountExistsError();
    if (orphaned) throw new InternalError("The account could not be created and a remnant stays", { details: { code: "account_orphaned" } });
    logger.error({ requestId: id, errName: (err as Error)?.name }, "[beta-request] could not create the account");
    throw new InternalError("The account could not be created");
  }
  // 4. Mail directly; the password stays in memory.
  const sent = await deliver(id, claimed.email, buildCredentialsMail({ name: claimed.name, password }), true);
  const now = new Date();
  try {
    const done = await db
      .update(betaRequests)
      .set({ status: "accepted", decidedAt: now, decidedBy: adminId, credentialsSentAt: sent.sent ? now : null, mailError: sent.sent ? null : sent.code })
      .where(and(eq(betaRequests.id, id), eq(betaRequests.status, "accepting")))
      .returning({ id: betaRequests.id });
    // The row vanished or was changed meanwhile (retention, manual edit): account and mail exist, the record does not say so.
    if (done.length === 0) throw new Error("claim_lost");
  } catch (err) {
    // The row stays `accepting` with its account: the stale-claim repair turns it into `accepted` (mail_error unknown).
    logger.error({ requestId: id, errName: (err as Error)?.name }, "[beta-request] could not record the acceptance");
    throw err;
  }
  recordBetaDecision("accepted");
  await writeAudit(db, { eventType: "beta_request.accepted", subjectId: id, clubId: null, actorUserId: adminId, payload: { requestId: id, status: "accepted", userId, mailSent: sent.sent } });
  return { status: "accepted", mailSent: sent.sent, userId };
}

export async function declineBetaRequest(rawId: string, adminId: string, sendMail: boolean): Promise<{ status: "declined"; mailSent: boolean }> {
  const id = betaRequestId(rawId);
  const [declined] = await db.update(betaRequests).set({ status: "declined", decidedAt: new Date(), decidedBy: adminId }).where(and(eq(betaRequests.id, id), eq(betaRequests.status, "pending"))).returning();
  if (!declined) {
    await findRequest(id);
    throw notPending();
  }
  recordBetaDecision("declined");
  let mailSent = false;
  if (sendMail) {
    const sent = await deliver(id, declined.email, buildDeclineMail({ name: declined.name }), false);
    mailSent = sent.sent;
    await db.update(betaRequests).set({ declineMailSent: sent.sent, mailError: sent.sent ? null : sent.code }).where(eq(betaRequests.id, id));
  }
  await writeAudit(db, { eventType: "beta_request.declined", subjectId: id, clubId: null, actorUserId: adminId, payload: { requestId: id, status: "declined", mailSent } });
  return { status: "declined", mailSent };
}

/**
 * New password for an accepted request. Order: transport check (503, nothing changed) -> checks (the person has not signed in since
 * the last credentials mail, 60 s cooldown) -> claim the send slot (compare-and-set on `credentials_sent_at`, so parallel clicks
 * cannot both send) -> mail the new password -> ONLY after the mail went out set it on the account and end the sessions. The row
 * is not locked while SMTP runs. 409 reasons: `beta_request_not_accepted`, `beta_request_resend_cooldown`, `beta_request_account_active`.
 */
export async function resendBetaCredentials(rawId: string, adminId: string): Promise<{ mailSent: boolean }> {
  const id = betaRequestId(rawId);
  if (!mailTransportConfigured()) throw mailNotConfigured();
  const row = await findRequest(id);
  if (row.status !== "accepted" || !row.userId) throw notAccepted();
  const [target] = await db.select({ id: user.id, name: user.name, email: user.email }).from(user).where(eq(user.id, row.userId));
  if (!target) throw notAccepted();
  const lastSent = row.credentialsSentAt;
  const [credential] = await db.select({ id: account.id, createdAt: account.createdAt, updatedAt: account.updatedAt }).from(account).where(and(eq(account.userId, target.id), eq(account.providerId, "credential"))).limit(1);
  if (lastSent && Date.now() - lastSent.getTime() < RESEND_COOLDOWN_MS) {
    throw new ConflictError("Credentials were sent a moment ago", { details: { code: "beta_request_resend_cooldown", retryAfterSeconds: Math.ceil((RESEND_COOLDOWN_MS - (Date.now() - lastSent.getTime())) / 1000) } });
  }
  // The person may already use the account (also after a failed or unknown mail: they could have the password from elsewhere).
  const since = lastSent ?? row.decidedAt ?? row.createdAt;
  const [active] = await db.select({ id: session.id }).from(session).where(and(eq(session.userId, target.id), gt(session.createdAt, since))).limit(1);
  // ... or changed the password since (own change, reset): the credential row is touched after the last credentials mail.
  const passwordChanged = !!credential && credential.updatedAt.getTime() > (lastSent ?? credential.createdAt).getTime() + (lastSent ? 0 : PASSWORD_CHANGE_TOLERANCE_MS);
  if (active || passwordChanged) throw new ConflictError("The account was used since the credentials were sent", { details: { code: "beta_request_account_active" } });
  const claimAt = new Date();
  const [claimed] = await db
    .update(betaRequests)
    .set({ credentialsSentAt: claimAt })
    .where(and(eq(betaRequests.id, id), eq(betaRequests.status, "accepted"), sql`${betaRequests.credentialsSentAt} IS NOT DISTINCT FROM ${lastSent}`))
    .returning({ id: betaRequests.id });
  if (!claimed) throw new ConflictError("Credentials were sent a moment ago", { details: { code: "beta_request_resend_cooldown", retryAfterSeconds: Math.ceil(RESEND_COOLDOWN_MS / 1000) } });
  const restore = (mailError: string | null) => db.update(betaRequests).set({ credentialsSentAt: lastSent, mailError }).where(eq(betaRequests.id, id));

  const password = generateBetaPassword();
  const ctx = await auth.$context;
  const hash = await ctx.password.hash(password);
  const sent = await deliver(id, target.email, buildCredentialsMail({ name: row.name || target.name, password }), true);
  if (!sent.sent) {
    await restore(sent.code);
    await writeAudit(db, { eventType: "beta_request.credentials_resent", subjectId: id, clubId: null, actorUserId: adminId, payload: { requestId: id, userId: target.id, mailSent: false } });
    return { mailSent: false };
  }
  try {
    // `updatePassword` is an update-many: with no credential row (crash between user and account insert) it would do nothing.
    if (credential) await ctx.internalAdapter.updatePassword(target.id, hash);
    else await ctx.internalAdapter.linkAccount({ userId: target.id, providerId: "credential", accountId: target.id, password: hash });
    await ctx.internalAdapter.deleteUserSessions(target.id);
  } catch (err) {
    logger.error({ requestId: id, errName: (err as Error)?.name }, "[beta-request] mail sent but the new password could not be set");
    await restore("password_not_set").catch(() => undefined);
    throw new InternalError("The new password could not be set");
  }
  // Stamped again after the password change, so the own change of the credential row is not mistaken for the person's.
  await db.update(betaRequests).set({ mailError: null, credentialsSentAt: new Date() }).where(eq(betaRequests.id, id));
  await writeAudit(db, { eventType: "beta_request.credentials_resent", subjectId: id, clubId: null, actorUserId: adminId, payload: { requestId: id, userId: target.id, mailSent: true } });
  return { mailSent: true };
}
