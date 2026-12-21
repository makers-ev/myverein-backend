import { describe, expect, it } from "vitest";

import { registry } from "../lib/metrics.js";

process.env.BACKEND_URL ??= "http://localhost:3000";
const { auth } = await import("./auth.js");

const read = async (result: string): Promise<number> => {
  const m = (await registry.getMetricsAsJSON()).find((x) => x.name === "app_logins_total");
  return m?.values.find((v) => v.labels.result === result)?.value ?? 0;
};

const signIn = (body: unknown) =>
  auth.handler(
    new Request("http://localhost:3000/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: process.env.WEB_ORIGIN ?? "http://localhost:3001" },
      body: JSON.stringify(body),
    }),
  );

describe("app_logins_total", () => {
  it("counts a wrong password as failure", async () => {
    const before = await read("failure");
    const res = await signIn({ email: "nobody-metrics@example.com", password: "wrong-password-123" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await read("failure")).toBe(before + 1);
  });

  it("counts a validation failure (junk body) as failure, not success", async () => {
    const [failBefore, okBefore] = [await read("failure"), await read("success")];
    const res = await signIn({ foo: 1 });
    expect(res.status).toBe(400);
    expect(await read("failure")).toBe(failBefore + 1);
    expect(await read("success")).toBe(okBefore);
  });
});
