import { and, count, desc, asc, eq, inArray, sql } from "drizzle-orm";

import { auth } from "../auth/auth.js";
import { user } from "../auth/auth-schema.js";
import { db } from "../db/client.js";
import { betaRequests, type BetaRequestRow } from "../db/schema/beta-requests.js";
import { generateBetaPassword } from "./beta-password.js";
import { buildCredentialsMail, buildDeclineMail, type BetaMail } from "./beta-mail.js";
import { sendEmail } from "./email.js";
import { ConflictError, InternalError, NotFoundError } from "./errors.js";
import { writeAudit } from "./audit.js";
import { logger } from "./logger.js";
import { isUuid } from "./club-registrations.js";

/**
 * Beta access (Wave 21). Accepting creates a VERIFIED account, generates the initial password and mails it straight away
 * (`sendEmail`, not the notification queue: nothing rendered is stored). The password and the address are never logged, audited
 * or returned; failures are reported as short codes only.
 */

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

const accountExists = async (email: string): Promise<boolean> => {
  const [row] = await db.select({ id: user.id }).from(user).where(sql`lower(${user.email}) = ${email}`).limit(1);
  return !!row;
};

/** Puts a claimed request back to `pending` (no remains of a failed attempt). */
async function release(id: string): Promise<void> {
  await db.update(betaRequests).set({ status: "pending", decidedAt: null, decidedBy: null }).where(and(eq(betaRequests.id, id), eq(betaRequests.status, "accepting")));
}

export async function acceptBetaRequest(rawId: string, adminId: string): Promise<{ status: "accepted"; mailSent: boolean; userId: string }> {
  const id = betaRequestId(rawId);
  // 1. Atomic claim: a double click or a second admin gets 409.
  const [claimed] = await db.update(betaRequests).set({ status: "accepting", decidedBy: adminId }).where(and(eq(betaRequests.id, id), eq(betaRequests.status, "pending"))).returning();
  if (!claimed) {
    await findRequest(id); // 404 for an unknown id
    throw notPending();
  }
  // 2. An existing account is never overwritten: the admin decides.
  if (await accountExists(claimed.email)) {
    await release(id);
    await writeAudit(db, { eventType: "beta_request.account_exists", subjectId: id, clubId: null, actorUserId: adminId, payload: { requestId: id, status: "pending" } });
    throw new ConflictError("An account with this address already exists", { details: { code: "account_exists" } });
  }
  // 3. Account (verified) with a fresh password.
  const password = generateBetaPassword();
  let userId: string | null = null;
  try {
    const created = await auth.api.createUser({ body: { email: claimed.email, password, name: claimed.name, role: "user" } });
    userId = created.user.id;
    // `createUser` leaves `emailVerified` false, which `requireEmailVerification` would turn into a locked-out account.
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
    await db.update(betaRequests).set({ userId }).where(eq(betaRequests.id, id));
  } catch (err) {
    if (userId) await (await auth.$context).internalAdapter.deleteUser(userId).catch(() => undefined);
    await release(id);
    // Lost a race against another account creation with this address.
    if (await accountExists(claimed.email)) throw new ConflictError("An account with this address already exists", { details: { code: "account_exists" } });
    logger.error({ requestId: id, errName: (err as Error)?.name }, "[beta-request] could not create the account");
    throw new InternalError("The account could not be created");
  }
  // 4. Mail directly; the password stays in memory.
  const sent = await deliver(id, claimed.email, buildCredentialsMail({ name: claimed.name, password }), true);
  const now = new Date();
  await db
    .update(betaRequests)
    .set({ status: "accepted", decidedAt: now, decidedBy: adminId, credentialsSentAt: sent.sent ? now : null, mailError: sent.sent ? null : sent.code })
    .where(eq(betaRequests.id, id));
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
  let mailSent = false;
  if (sendMail) {
    const sent = await deliver(id, declined.email, buildDeclineMail({ name: declined.name }), false);
    mailSent = sent.sent;
    await db.update(betaRequests).set({ declineMailSent: sent.sent, mailError: sent.sent ? null : sent.code }).where(eq(betaRequests.id, id));
  }
  await writeAudit(db, { eventType: "beta_request.declined", subjectId: id, clubId: null, actorUserId: adminId, payload: { requestId: id, status: "declined", mailSent } });
  return { status: "declined", mailSent };
}

/** New password for an accepted request: the old one stops working, every session of the account ends, the new one is mailed. */
export async function resendBetaCredentials(rawId: string, adminId: string): Promise<{ mailSent: boolean }> {
  const id = betaRequestId(rawId);
  // The row lock serialises parallel clicks: each click sets AND mails its own password, never two mails with a stale one.
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(betaRequests).where(eq(betaRequests.id, id)).for("update");
    if (!row) throw new NotFoundError("Beta request not found");
    if (row.status !== "accepted" || !row.userId) throw notAccepted();
    const [account] = await tx.select({ id: user.id, name: user.name, email: user.email }).from(user).where(eq(user.id, row.userId));
    if (!account) throw notAccepted();
    const password = generateBetaPassword();
    const ctx = await auth.$context;
    await ctx.internalAdapter.updatePassword(account.id, await ctx.password.hash(password));
    await ctx.internalAdapter.deleteUserSessions(account.id);
    const sent = await deliver(id, account.email, buildCredentialsMail({ name: row.name || account.name, password }), true);
    await tx
      .update(betaRequests)
      .set(sent.sent ? { credentialsSentAt: new Date(), mailError: null } : { mailError: sent.code })
      .where(eq(betaRequests.id, id));
    await writeAudit(tx, { eventType: "beta_request.credentials_resent", subjectId: id, clubId: null, actorUserId: adminId, payload: { requestId: id, userId: account.id, mailSent: sent.sent } });
    return { mailSent: sent.sent };
  });
}
