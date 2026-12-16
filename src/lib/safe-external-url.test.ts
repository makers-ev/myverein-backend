import { describe, expect, it } from "vitest";

import { externalUrlSchema, normalizeExternalUrl } from "./safe-external-url.js";

describe("normalizeExternalUrl", () => {
  it.each([
    ["https://cloud.meinverein.de/s/abc", "https://cloud.meinverein.de/s/abc"],
    ["  https://Example.DE/Pfad?x=1  ", "https://example.de/Pfad?x=1"],
    ["verein.de/cloud", "https://verein.de/cloud"],
    ["https://verein.de./", "https://verein.de/"],
    ["https://münchen.example/", "https://xn--mnchen-3ya.example/"],
    ["mailto:vorstand@verein.de", "mailto:vorstand@verein.de"],
    ["MAILTO:vorstand@verein.de?subject=Hallo%20Welt", "mailto:vorstand@verein.de?subject=Hallo%20Welt"],
    ["tel:+49 (0) 611 123-456", "tel:+490611123456"],
    ["tel:+49611123456", "tel:+49611123456"],
    ["tel:0611/123-456", "tel:0611123456"],
  ])("accepts %s", (input, expected) => {
    expect(normalizeExternalUrl(input)).toBe(expected);
  });

  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "java\tscript:alert(1)",
    " javascript:alert(1)",
    "data:text/html,hi",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "ftp://example.com/x",
    "http://example.com",
    "https://user:pw@example.com/",
    "https://localhost/x",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://intranet/x",
    "localhost:3000/x",
    "not-a-url",
    "",
    "   ",
    "https://exa mple.de",
    "https://example.de/\u202etxt.exe",
    `https://example.de/${"a".repeat(2000)}`,
    "mailto:a@b.de,c@d.de",
    "mailto:a@b.de?bcc=x@y.de",
    "mailto:keine-adresse",
    "mailto:a%3Fbcc%3Dleak@evil.de",
    "mailto:x%26bcc%3Dv@evil.de",
    "mailto:a%23b@evil.de",
    "mailto:a@b.de#frag",
    "mailto:a/b@evil.de",
    "https://.com",
    "https://a..b/",
    `https://ex.de/${"ä".repeat(1500)}`,
    "tel:",
    "tel:12",
    "tel:abc123",
    "tel:+49;ext=1",
  ])("rejects %j", (input) => {
    expect(normalizeExternalUrl(input)).toBeNull();
  });
});

describe("externalUrlSchema", () => {
  it("returns the normalised address", () => {
    expect(externalUrlSchema.parse("verein.de/cloud")).toBe("https://verein.de/cloud");
  });

  it("fails validation for a script scheme", () => {
    expect(externalUrlSchema.safeParse("javascript:alert(1)").success).toBe(false);
  });
});
