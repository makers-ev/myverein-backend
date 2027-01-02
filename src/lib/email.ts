import { Resend } from "resend";
import nodemailer from "nodemailer";

import { logger } from "./logger.js";
import { recordMail } from "./metrics.js";

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

// SMTP takes priority over Resend when both are set -- anyone who explicitly
// configures SMTP_HOST has deliberately opted into their own mail server.
const smtpTransport = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT ?? 587),
      // 465 = implicit TLS from connection start, 587/25 = STARTTLS
      // (connection starts unencrypted, then upgrades) -- both are common in
      // practice, so this is explicit rather than guessed.
      secure: process.env.SMTP_SECURE === "true",
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
        : undefined,
    })
  : null;

export interface EmailAttachment {
  filename: string;
  /** Local filesystem path, relative to the process's cwd. Exactly one of `path` / `content`. */
  path?: string;
  /** Generated file (never written to disk). */
  content?: Buffer;
  contentType?: string;
  /** Reference this via `cid:<cid>` in an `<img src>` inside `html` to embed it inline; without it the file is a download. */
  cid?: string;
}

/**
 * `EMAIL_FROM` with a club display name: the ADDRESS always stays the configured one (SPF/DKIM), only the name changes.
 * CR/LF, quotes and angle brackets are stripped from the name (header injection / spoofing of the address part).
 */
export function formatFrom(emailFrom: string, displayName?: string | null): string {
  const name = displayName?.replace(/[\r\n"<>\\]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  if (!name || !emailFrom) return emailFrom;
  const address = /<([^<>]+)>/.exec(emailFrom)?.[1]?.trim() ?? emailFrom.trim();
  return `"${name}" <${address}>`;
}

/** True when a mail transport (SMTP or Resend) is configured; without one `sensitive` mails cannot be sent. */
export const mailTransportConfigured = (): boolean => smtpTransport !== null || resend !== null;

export async function sendEmail({
  to,
  subject,
  html,
  text,
  sensitive,
  attachments,
  fromName,
  replyTo,
  headers,
}: {
  to: string;
  subject: string;
  html: string;
  /** Plain-text alternative. */
  text?: string;
  /**
   * The mail carries a secret (e.g. an initial password): without a configured transport it is NOT logged (neither address nor
   * content) and sending fails instead of pretending to have sent.
   */
  sensitive?: boolean;
  attachments?: EmailAttachment[];
  /** Per-club display name; the sender address stays `EMAIL_FROM`. */
  fromName?: string | null;
  replyTo?: string | null;
  /** Extra headers, e.g. `List-Unsubscribe`. */
  headers?: Record<string, string>;
}): Promise<void> {
  const from = formatFrom(process.env.EMAIL_FROM!, fromName);
  const extras = {
    ...(replyTo ? { replyTo } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
  };
  if (smtpTransport) {
    try {
      await smtpTransport.sendMail({ from, to, subject, html, ...(text ? { text } : {}), attachments, ...extras });
    } catch (err) {
      recordMail("failed");
      throw err;
    }
    recordMail("sent");
    return;
  }
  if (resend) {
    // The Resend SDK does not throw: it answers `{ data, error }`.
    let result: Awaited<ReturnType<typeof resend.emails.send>>;
    try {
      result = await resend.emails.send({
        from,
        to,
        subject,
        html,
        ...(text ? { text } : {}),
        ...extras,
        attachments: attachments?.map(({ filename, path, content, contentType, cid }) => ({ filename, ...(content ? { content: content.toString("base64") } : { path }), ...(contentType ? { contentType } : {}), ...(cid ? { contentId: cid } : {}) })),
      });
    } catch (err) {
      recordMail("failed");
      throw err;
    }
    const error = result?.error;
    if (error) {
      recordMail("failed");
      // Name only: the message of a provider error may carry the recipient.
      if (sensitive) throw Object.assign(new Error("send_failed"), { code: "send_failed" });
      logger.warn({ subject, errName: (error as { name?: string }).name }, "[email] resend rejected the mail");
      return;
    }
    recordMail("sent");
    return;
  }
  if (sensitive) throw new Error("mail_not_configured");
  // Dev fallback: neither SMTP nor Resend configured -> log instead of
  // sending, so the template works out of the box with zero external accounts.
  recordMail("skipped");
  logger.info({ to, subject }, "[email:dev] sending skipped, no SMTP_HOST/RESEND_API_KEY -- logging instead");
  logger.info(html);
}
