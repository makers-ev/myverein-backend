import { escapeHtml, SITE_URL } from "./emailTemplate.js";

/**
 * Mails of the beta access flow (Wave 21). Design and wording come from the former manual template (vault "Beta-User Setup
 * Workflow"); this file is the source now. The credentials mail carries the initial password, so it is sent DIRECTLY with
 * `sendEmail` (never through the notification queue, which stores rendered content) and nothing of it is persisted.
 * The name comes from a public form: it is HTML-escaped. Links derive from `WEB_ORIGIN` (first entry).
 */

export const CREDENTIALS_SUBJECT = "MyVerein - Beta-User Zugangsdaten";
export const DECLINE_SUBJECT = "MyVerein - Deine Beta-Anfrage";

/** Added to every beta mail: somebody else may have used the address in the public form. */
const NOT_REQUESTED = "Falls du keinen Zugang angefragt hast, antworte einfach auf diese Mail oder ignoriere sie.";

export interface BetaMail {
  subject: string;
  html: string;
  text: string;
}

/** Collapses whitespace/newlines of a name for the plain-text mail (no header or layout tricks). */
const plainName = (name: string): string => name.replace(/\s+/g, " ").trim();

function shell(contentHtml: string, buttonHtml: string): string {
  return `<!doctype html>
<html lang="de">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <style>
      @media screen and (max-width: 480px) {
        .btn-stack {
          display: block !important;
          width: 100% !important;
          box-sizing: border-box !important;
          text-align: center !important;
          margin-left: 0 !important;
          margin-bottom: 12px !important;
        }
      }
    </style>
  </head>
  <body style="margin:0; padding:0; background-color:#f4f6fa; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f6fa; padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px; background-color:#ffffff; border:1px solid #c9d3e3; border-radius:16px; overflow:hidden;">
            <tr>
              <td style="padding:28px 32px; border-bottom:1px solid #c9d3e3;">
                <a href="${SITE_URL}" style="text-decoration:none;">
                  <table role="presentation" cellpadding="0" cellspacing="0">
                    <tr>
                      <td style="padding-right:10px;">
                        <img src="${SITE_URL}/icon" width="36" height="36" alt="MyVerein" style="display:block; border-radius:9px;" />
                      </td>
                      <td style="font-size:19px; font-weight:700; color:#1a1a2e;">MyVerein</td>
                    </tr>
                  </table>
                </a>
              </td>
            </tr>
            <tr>
              <td style="padding:32px;">
${contentHtml}
${buttonHtml}
              </td>
            </tr>
            <tr>
              <td style="padding:16px 32px; background-color:#f4f6fa; border-top:1px solid #c9d3e3;">
                <p style="margin:0; font-size:12px; color:#757575;"><a href="${SITE_URL}" style="color:#2c4870; text-decoration:none;">MyVerein</a> &middot; <a href="${SITE_URL}/imprint" style="color:#2c4870; text-decoration:none;">Impressum</a> &middot; <a href="${SITE_URL}/contact" style="color:#2c4870; text-decoration:none;">Kontakt</a></p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

const loginButton = () => `                <div>
                  <a href="${SITE_URL}/login-signup" class="btn-stack" style="display:inline-block; background-color:#2c4870; color:#ffffff; font-size:14px; font-weight:600; text-decoration:none; padding:12px 24px; border-radius:10px; border:1px solid #2c4870;">Web-Login</a>
                </div>`;

/** Initial password for a new beta account (also used for "send again": then a NEW password). */
export function buildCredentialsMail(input: { name: string; password: string }): BetaMail {
  const name = escapeHtml(plainName(input.name));
  const password = escapeHtml(input.password);
  const content = `                <p style="margin:0 0 16px; font-size:16px; font-weight:600; color:#1a1a2e;">Hallo ${name},</p>
                <p style="margin:0 0 24px; font-size:15px; line-height:1.6; color:#1a1a2e;">vielen Dank für deine Anfrage als Betatester! Hier ist dein Initialpasswort:<br /><br /><span style="display:inline-block; font-family:'Courier New',Courier,monospace; font-size:18px; font-weight:700; letter-spacing:1px; color:#1a1a2e; background-color:#f4f6fa; border:1px solid #c9d3e3; border-radius:8px; padding:10px 16px;">${password}</span><br /><br />Sobald du dich eingeloggt hast, ändere bitte dein Passwort.<br /><br />Beste Grüße<br />Luca</p>
                <p style="margin:24px 0 0; font-size:13px; line-height:1.5; color:#757575;">${NOT_REQUESTED}</p>`;
  const text = `Hallo ${plainName(input.name)},

vielen Dank für deine Anfrage als Betatester! Hier ist dein Initialpasswort:

${input.password}

Sobald du dich eingeloggt hast, ändere bitte dein Passwort.

Web-Login: ${SITE_URL}/login-signup

Beste Grüße
Luca

${NOT_REQUESTED}`;
  return { subject: CREDENTIALS_SUBJECT, html: shell(content, loginButton()), text };
}

/** Friendly decline without reasons and without promises. */
export function buildDeclineMail(input: { name: string }): BetaMail {
  const name = escapeHtml(plainName(input.name));
  const content = `                <p style="margin:0 0 16px; font-size:16px; font-weight:600; color:#1a1a2e;">Hallo ${name},</p>
                <p style="margin:0 0 24px; font-size:15px; line-height:1.6; color:#1a1a2e;">vielen Dank für dein Interesse an MyVerein und deine Anfrage als Betatester. Leider können wir dir im Moment keinen Beta-Zugang einrichten.<br /><br />Wir wünschen dir alles Gute.<br /><br />Beste Grüße<br />Luca</p>
                <p style="margin:24px 0 0; font-size:13px; line-height:1.5; color:#757575;">${NOT_REQUESTED}</p>`;
  const text = `Hallo ${plainName(input.name)},

vielen Dank für dein Interesse an MyVerein und deine Anfrage als Betatester. Leider können wir dir im Moment keinen Beta-Zugang einrichten.

Wir wünschen dir alles Gute.

Beste Grüße
Luca

${NOT_REQUESTED}`;
  return { subject: DECLINE_SUBJECT, html: shell(content, ""), text };
}
