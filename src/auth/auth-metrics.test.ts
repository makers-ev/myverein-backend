import { APIError } from "better-auth/api";
import { describe, expect, it } from "vitest";

import { registry } from "../lib/metrics.js";
import { countFailedLogin } from "./auth-metrics.js";

const failures = async (): Promise<number> => {
  const m = (await registry.getMetricsAsJSON()).find((x) => x.name === "app_logins_total");
  return m?.values.find((v) => v.labels.result === "failure")?.value ?? 0;
};

describe("countFailedLogin", () => {
  it("counts an APIError on /sign-in/email as failure", async () => {
    const before = await failures();
    const r = countFailedLogin({ path: "/sign-in/email", context: { returned: new APIError("UNAUTHORIZED", { message: "bad" }) } });
    expect(r).toBeUndefined();
    expect(await failures()).toBe(before + 1);
  });

  it("does not count a success, a non-error value or other paths", async () => {
    const before = await failures();
    countFailedLogin({ path: "/sign-in/email", context: { returned: { token: "x" } } });
    countFailedLogin({ path: "/sign-in/email", context: {} });
    countFailedLogin({ path: "/sign-up/email", context: { returned: new APIError("BAD_REQUEST") } });
    expect(await failures()).toBe(before);
  });

  it("never throws, even with a throwing ctx", () => {
    const ctx = {
      path: "/sign-in/email",
      get context(): never {
        throw new Error("boom");
      },
    };
    expect(() => countFailedLogin(ctx)).not.toThrow();
  });
});
