import { describe, expect, it } from "vitest";

import { buildCredentialsMail, buildDeclineMail, CREDENTIALS_SUBJECT } from "./beta-mail.js";
import { SITE_URL } from "./emailTemplate.js";

describe("beta mails (Wave 21)", () => {
  it("fills the credentials mail with name and password; subject, button and text version", () => {
    const mail = buildCredentialsMail({ name: "Erika Muster", password: "Abcdef23456k" });
    expect(mail.subject).toBe("MyVerein - Beta-User Zugangsdaten");
    expect(mail.subject).toBe(CREDENTIALS_SUBJECT);
    expect(mail.html).toContain("Hallo Erika Muster,");
    expect(mail.html).toContain("Abcdef23456k");
    expect(mail.html).toContain(">Web-Login</a>");
    expect(mail.html).not.toContain("{{");
    expect(mail.text).toContain("Hallo Erika Muster,");
    expect(mail.text).toContain("Abcdef23456k");
    expect(mail.text).toContain(`${SITE_URL}/login-signup`);
  });

  it("derives the links from WEB_ORIGIN, never from a hard-wired host", () => {
    const mail = buildCredentialsMail({ name: "A", password: "Abcdef23456k" });
    expect(mail.html).toContain(`href="${SITE_URL}/login-signup"`);
    expect(mail.html).toContain(`src="${SITE_URL}/icon"`);
    expect(mail.html).not.toContain("192.168.");
  });

  it("escapes the name of the public form (no markup injection)", () => {
    const name = `<script>alert("x")</script> & <img src=x onerror=1>`;
    for (const mail of [buildCredentialsMail({ name, password: "Abcdef23456k" }), buildDeclineMail({ name })]) {
      expect(mail.html).not.toContain("<script>");
      expect(mail.html).not.toContain("<img src=x");
      expect(mail.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;img src=x onerror=1&gt;");
    }
  });

  it("keeps a name with line breaks on one line in the text version", () => {
    expect(buildCredentialsMail({ name: "A\r\nBcc: x@example.com", password: "Abcdef23456k" }).text.split("\n")[0]).toBe("Hallo A Bcc: x@example.com,");
  });

  it("declines friendly, without reasons, promises or a password", () => {
    const mail = buildDeclineMail({ name: "Erika" });
    expect(mail.html).toContain("Hallo Erika,");
    expect(mail.text).toContain("Leider");
    expect(mail.html).not.toContain("Web-Login");
    expect(mail.text).not.toMatch(/Passwort|später|melden wir uns/i);
  });
});
