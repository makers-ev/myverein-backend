import { eq, like } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => {
  process.env.RESEND_API_KEY = "re_test_key_for_sdk_mock";
  process.env.SMTP_HOST = "";
  return { send: vi.fn() };
});
vi.mock("resend", () => ({ Resend: class { emails = { send: sdk.send }; } }));

import { auth } from "../auth/auth.js";
import { user } from "../auth/auth-schema.js";
import { closeDatabase, db } from "../db/client.js";
import { betaRequests } from "../db/schema/beta-requests.js";
import { adminBetaRequestRoutes } from "./admin-beta-requests.js";
import { installErrorHandler, requester, signUpAndVerify, type Account } from "./forms-test-support.js";

/** The Resend SDK does not throw, it answers `{ data: null, error }`: the beta flow must still see the failure. */
const app = new Hono();
app.route("/admin/beta-requests", adminBetaRequestRoutes);
installErrorHandler(app);
const call = requester(app);
const domain = `beta-sdk-${Date.now()}.example.com`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed response helper
const json = async (res: Response) => (await res.json()) as any;
const rejected = { data: null, error: { name: "validation_error", message: `invalid recipient x@${domain}` } };
const passwordIn = (callIndex: number): string => /\n\n([A-Za-z0-9]{12})\n\n/.exec(sdk.send.mock.calls[callIndex]![0].text)![1]!;

describe("beta mails through the Resend SDK error contract", () => {
  let admin: Account;

  beforeAll(async () => {
    admin = await signUpAndVerify(`admin@${domain}`, "Sdk Admin");
    await db.update(user).set({ role: "admin" }).where(eq(user.id, admin.userId));
  }, 60_000);

  afterAll(async () => {
    await db.delete(betaRequests).where(like(betaRequests.email, `%@${domain}`));
    for (const u of await db.select({ id: user.id }).from(user).where(like(user.email, `%@${domain}`))) await db.delete(user).where(eq(user.id, u.id));
    await closeDatabase();
  });

  it("accept with a rejected mail: accepted + mail_error; resend with a rejected mail keeps the old password valid", async () => {
    const [row] = await db.insert(betaRequests).values({ name: "Sdk", email: `sdk@${domain}` }).returning();
    sdk.send.mockResolvedValueOnce(rejected);
    const res = await call(admin, `/admin/beta-requests/${row!.id}/accept`, { method: "POST", body: {} });
    expect(res.status).toBe(200);
    const accepted = await json(res);
    expect(accepted.data).toMatchObject({ status: "accepted", mailSent: false });
    const [stored] = await db.select().from(betaRequests).where(eq(betaRequests.id, row!.id));
    expect(stored).toMatchObject({ status: "accepted", mailError: "send_failed", credentialsSentAt: null });
    expect(JSON.stringify(stored)).not.toContain("invalid recipient");
    const oldPassword = passwordIn(0);

    sdk.send.mockResolvedValueOnce(rejected);
    const resend = await call(admin, `/admin/beta-requests/${row!.id}/resend`, { method: "POST", body: {} });
    expect((await json(resend)).data).toEqual({ mailSent: false });
    expect((await auth.api.signInEmail({ body: { email: `sdk@${domain}`, password: oldPassword }, asResponse: true })).status).toBe(200);
    expect((await db.select().from(betaRequests).where(eq(betaRequests.id, row!.id)))[0]!.mailError).toBe("send_failed");

    // A mail the SDK accepted is a delivered one.
    await db.update(betaRequests).set({ decidedAt: new Date(Date.now() - 3_600_000) }).where(eq(betaRequests.id, row!.id));
    const { session } = await import("../auth/auth-schema.js");
    await db.delete(session).where(eq(session.userId, accepted.data.userId));
    sdk.send.mockResolvedValueOnce({ data: { id: "mail-1" }, error: null });
    const ok = await call(admin, `/admin/beta-requests/${row!.id}/resend`, { method: "POST", body: {} });
    expect((await json(ok)).data).toEqual({ mailSent: true });
    await expect(auth.api.signInEmail({ body: { email: `sdk@${domain}`, password: oldPassword } })).rejects.toThrow();
  });
});
