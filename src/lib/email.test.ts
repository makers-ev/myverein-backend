import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMailMock = vi.fn().mockResolvedValue(undefined);
const createTransportMock = vi.fn(() => ({ sendMail: sendMailMock }));
vi.mock("nodemailer", () => ({
  default: { createTransport: createTransportMock },
}));

const resendSendMock = vi.fn().mockResolvedValue(undefined);
const resendCtorMock = vi.fn().mockImplementation(function () {
  return { emails: { send: resendSendMock } };
});
vi.mock("resend", () => ({
  Resend: resendCtorMock,
}));

vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn() },
}));

const originalEnv = { ...process.env };

async function loadSendEmail() {
  vi.resetModules();
  const mod = await import("./email.js");
  return mod.sendEmail;
}

describe("sendEmail", () => {
  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SMTP_HOST;
    delete process.env.RESEND_API_KEY;
    sendMailMock.mockClear();
    resendSendMock.mockClear();
    createTransportMock.mockClear();
    resendCtorMock.mockClear();
  });

  it("uses SMTP when SMTP_HOST is set, even if RESEND_API_KEY is also set", async () => {
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM = "noreply@example.com";
    const sendEmail = await loadSendEmail();

    await sendEmail({ to: "a@b.com", subject: "s", html: "<p>hi</p>" });

    expect(sendMailMock).toHaveBeenCalledWith({
      from: "noreply@example.com",
      to: "a@b.com",
      subject: "s",
      html: "<p>hi</p>",
    });
    expect(resendSendMock).not.toHaveBeenCalled();
  });

  it("passes SMTP_PORT/SMTP_SECURE/SMTP_USER through to createTransport", async () => {
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.SMTP_PORT = "465";
    process.env.SMTP_SECURE = "true";
    process.env.SMTP_USER = "user";
    process.env.SMTP_PASSWORD = "pass";

    await loadSendEmail();

    expect(createTransportMock).toHaveBeenCalledWith({
      host: "smtp.example.com",
      port: 465,
      secure: true,
      auth: { user: "user", pass: "pass" },
    });
  });

  it("defaults SMTP_PORT to 587 and leaves auth undefined without SMTP_USER", async () => {
    process.env.SMTP_HOST = "smtp.example.com";

    await loadSendEmail();

    expect(createTransportMock).toHaveBeenCalledWith({
      host: "smtp.example.com",
      port: 587,
      secure: false,
      auth: undefined,
    });
  });

  it("uses Resend when only RESEND_API_KEY is set", async () => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM = "noreply@example.com";
    const sendEmail = await loadSendEmail();

    await sendEmail({ to: "a@b.com", subject: "s", html: "<p>hi</p>" });

    expect(resendSendMock).toHaveBeenCalledWith({
      from: "noreply@example.com",
      to: "a@b.com",
      subject: "s",
      html: "<p>hi</p>",
    });
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it("falls back to logging when neither SMTP_HOST nor RESEND_API_KEY is set", async () => {
    const sendEmail = await loadSendEmail();
    const { logger } = await import("./logger.js");

    await sendEmail({ to: "a@b.com", subject: "s", html: "<p>hi</p>" });

    expect(logger.info).toHaveBeenCalled();
    expect(sendMailMock).not.toHaveBeenCalled();
    expect(resendSendMock).not.toHaveBeenCalled();
  });

  it("passes club display name, reply-to and extra headers on both transports without changing the sender address", async () => {
    process.env.EMAIL_FROM = "MyVerein <noreply@example.com>";
    const headers = { "List-Unsubscribe": "<https://x.test/u>" };
    process.env.SMTP_HOST = "smtp.example.com";
    let sendEmail = await loadSendEmail();
    await sendEmail({ to: "a@b.com", subject: "s", html: "h", fromName: 'Vorstand "TV"\r\nBcc: x@y.de', replyTo: "vorstand@x.test", headers });
    expect(sendMailMock).toHaveBeenCalledWith({
      from: '"Vorstand TV Bcc: x@y.de" <noreply@example.com>',
      to: "a@b.com",
      subject: "s",
      html: "h",
      replyTo: "vorstand@x.test",
      headers,
    });

    delete process.env.SMTP_HOST;
    process.env.RESEND_API_KEY = "re_test";
    sendEmail = await loadSendEmail();
    await sendEmail({ to: "a@b.com", subject: "s", html: "h", fromName: "Verein", replyTo: "r@x.test", headers });
    expect(resendSendMock).toHaveBeenCalledWith(expect.objectContaining({ from: '"Verein" <noreply@example.com>', replyTo: "r@x.test", headers }));
  });
});

describe("sendEmail metrics", () => {
  it("counts sent and failed mails", async () => {
    process.env = { ...originalEnv };
    delete process.env.RESEND_API_KEY;
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.EMAIL_FROM = "noreply@example.com";
    sendMailMock.mockClear();
    vi.resetModules();
    const { sendEmail } = await import("./email.js");
    const { registry } = await import("./metrics.js");
    const count = async (result: string) => {
      const m = await registry.getSingleMetric("app_mail_sent_total")!.get();
      return m.values.find((v) => v.labels.result === result)?.value ?? 0;
    };
    await sendEmail({ to: "a@b.com", subject: "s", html: "<p>x</p>" });
    expect(await count("sent")).toBe(1);
    sendMailMock.mockRejectedValueOnce(new Error("boom"));
    await expect(sendEmail({ to: "a@b.com", subject: "s", html: "<p>x</p>" })).rejects.toThrow("boom");
    expect(await count("failed")).toBe(1);
    expect(await count("sent")).toBe(1);
  });

  it("counts a Resend {error} as failed and a sensitive one throws", async () => {
    process.env = { ...originalEnv };
    delete process.env.SMTP_HOST;
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM = "noreply@example.com";
    resendSendMock.mockResolvedValue({ data: null, error: { name: "validation_error", message: "x" } });
    vi.resetModules();
    const { sendEmail } = await import("./email.js");
    const { registry } = await import("./metrics.js");
    const count = async (result: string) => (await registry.getSingleMetric("app_mail_sent_total")!.get()).values.find((v) => v.labels.result === result)?.value ?? 0;
    await sendEmail({ to: "a@b.com", subject: "s", html: "h" });
    expect(await count("failed")).toBe(1);
    await expect(sendEmail({ to: "a@b.com", subject: "s", html: "h", sensitive: true })).rejects.toThrow("send_failed");
    expect(await count("failed")).toBe(2);
    expect(await count("sent")).toBe(0);
    resendSendMock.mockResolvedValue(undefined);
  });

  it("counts the dev fallback as skipped and an unconfigured sensitive mail as nothing", async () => {
    process.env = { ...originalEnv };
    delete process.env.SMTP_HOST;
    delete process.env.RESEND_API_KEY;
    process.env.EMAIL_FROM = "noreply@example.com";
    vi.resetModules();
    const { sendEmail } = await import("./email.js");
    const { registry } = await import("./metrics.js");
    const count = async (result: string) => (await registry.getSingleMetric("app_mail_sent_total")!.get()).values.find((v) => v.labels.result === result)?.value ?? 0;
    await sendEmail({ to: "a@b.com", subject: "s", html: "h" });
    expect(await count("skipped")).toBe(1);
    await expect(sendEmail({ to: "a@b.com", subject: "s", html: "h", sensitive: true })).rejects.toThrow("mail_not_configured");
    expect(await count("skipped")).toBe(1);
    expect(await count("failed")).toBe(0);
  });
});
