import { describe, expect, it } from "vitest";

import { BETA_PASSWORD_ALPHABET, BETA_PASSWORD_LENGTH, generateBetaPassword } from "./beta-password.js";

describe("generateBetaPassword (Wave 21)", () => {
  const runs = Array.from({ length: 5000 }, () => generateBetaPassword());

  it("has 12 characters from A-Z a-z 0-9 without 0 O o 1 l I", () => {
    expect(BETA_PASSWORD_LENGTH).toBe(12);
    for (const p of runs) {
      expect(p).toHaveLength(12);
      expect(p).toMatch(/^[A-Za-z0-9]+$/);
      expect(p).not.toMatch(/[0OolI1]/);
    }
  });

  it("always contains an upper-case letter, a lower-case letter and a digit", () => {
    for (const p of runs) {
      expect(p).toMatch(/[A-Z]/);
      expect(p).toMatch(/[a-z]/);
      expect(p).toMatch(/[0-9]/);
    }
  });

  it("does not repeat and is not biased towards a character or a position", () => {
    expect(new Set(runs).size).toBe(runs.length);
    const counts = new Map<string, number>();
    for (const p of runs) for (const ch of p) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    // Every character of the alphabet occurs, and within a class the frequencies are close to each other.
    expect([...counts.keys()].sort().join("")).toBe([...BETA_PASSWORD_ALPHABET].sort().join(""));
    for (const cls of [/[A-Z]/, /[a-z]/, /[0-9]/]) {
      const values = [...counts].filter(([ch]) => cls.test(ch)).map(([, n]) => n);
      expect(Math.max(...values) / Math.min(...values)).toBeLessThan(1.25);
    }
    // The guaranteed characters are shuffled: every class shows up at the first position.
    for (const cls of [/[A-Z]/, /[a-z]/, /[0-9]/]) expect(runs.filter((p) => cls.test(p[0]!)).length).toBeGreaterThan(runs.length * 0.05);
  });

  it("draws from the CSPRNG, never Math.random", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./beta-password.ts", import.meta.url), "utf8");
    expect(source).toContain("randomInt");
    expect(source).not.toContain("Math.random");
  });
});
