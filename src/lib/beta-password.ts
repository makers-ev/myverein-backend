import { randomInt } from "node:crypto";

/** Visually ambiguous characters are left out (people type the password from a mail): `0 O o 1 l I`. */
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnpqrstuvwxyz";
const DIGITS = "23456789";
const ALL = UPPER + LOWER + DIGITS;

export const BETA_PASSWORD_LENGTH = 12;
export const BETA_PASSWORD_ALPHABET = ALL;

const pick = (chars: string): string => chars[randomInt(chars.length)]!;

/**
 * Initial password of a beta account (Wave 21): 12 characters of `A-Z a-z 0-9` without `0 O o 1 l I`, at least one upper-case
 * letter, one lower-case letter and one digit, from the CSPRNG (`crypto.randomInt`, no modulo bias), positions shuffled with an
 * unbiased Fisher-Yates. Held in memory only: never stored, logged or audited.
 */
export function generateBetaPassword(): string {
  const chars = [pick(UPPER), pick(LOWER), pick(DIGITS)];
  while (chars.length < BETA_PASSWORD_LENGTH) chars.push(pick(ALL));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
}
