import { afterEach, describe, expect, it, vi } from "vitest";

/** `sensitive` mails (initial passwords) without a mail transport: fail with `mail_not_configured`, log nothing. */
describe("sendEmail with sensitive content and no transport", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("throws mail_not_configured and logs neither address nor content", async () => {
    vi.stubEnv("SMTP_HOST", "");
    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("EMAIL_FROM", "MyVerein <noreply@example.com>");
    vi.resetModules();
    const { sendEmail, mailTransportConfigured } = await import("./email.js");
    const { logger } = await import("./logger.js");
    const lines: string[] = [];
    const spies = (["trace", "debug", "info", "warn", "error"] as const).map((level) => vi.spyOn(logger, level).mockImplementation(((...a: unknown[]) => { lines.push(JSON.stringify(a)); }) as never));
    expect(mailTransportConfigured()).toBe(false);
    await expect(sendEmail({ to: "someone@example.com", subject: "S", html: "<p>Secret123abcd</p>", text: "Secret123abcd", sensitive: true })).rejects.toThrow("mail_not_configured");
    expect(lines).toEqual([]);
    // A non-sensitive mail keeps the dev fallback (logged, not sent).
    await sendEmail({ to: "someone@example.com", subject: "S", html: "<p>hi</p>" });
    expect(lines.length).toBeGreaterThan(0);
    for (const spy of spies) spy.mockRestore();
  });
});
