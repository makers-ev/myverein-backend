import { z } from "zod";

/**
 * Link addresses a person types (location links today, club links next). `z.string().url()` accepts every scheme, including `javascript:` and
 * `data:`, which the website renders as `<a href>` and the app hands to `Linking.openURL`. This helper is the one place that decides what a
 * stored link may be: `https://` addresses, `mailto:` (one address, only `subject`/`body`) and `tel:` (digits and a leading `+`). Nothing is ever fetched.
 */

export const MAX_EXTERNAL_URL_LENGTH = 2000;

const EMAIL = /^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const BARE_HOST = /^[^\s:/?#]+\.[^\s]+$/;

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
}

/** Returns the normalised address, or `null` when it is not an allowed link. */
export function normalizeExternalUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw || raw.length > MAX_EXTERNAL_URL_LENGTH) return null;
  // A phone number is typed with spaces ("+49 611 123 456"); everything else must not contain any.
  if (raw.toLowerCase().startsWith("tel:")) return normalizeTel(raw.slice("tel:".length).trim());
  // Whitespace, control characters and bidi marks inside an address are never legitimate (and hide the real scheme: "java\tscript:").
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(raw)) return null;

  const lower = raw.toLowerCase();
  if (lower.startsWith("mailto:")) return capLength(normalizeMailto(raw.slice("mailto:".length)));

  // "verein.de/cloud" without a scheme: assume https. Anything else with a ":" before the first "/" is a scheme and is judged below.
  const candidate = !raw.includes("://") && !/^[a-z][a-z0-9+.-]*:/i.test(raw) && BARE_HOST.test(raw) ? `https://${raw}` : raw;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname.replace(/\.$/, "");
  if (!host || !host.includes(".") || host.split(".").some((label) => label === "") || host === "localhost" || host.endsWith(".localhost") || isIpLiteral(host)) return null;
  url.hostname = host;
  return capLength(url.href);
}

/** The stored address is the normalised one (Punycode, percent-encoding can make it longer than the input), so the limit applies to it too. */
function capLength(value: string | null): string | null {
  return value !== null && value.length <= MAX_EXTERNAL_URL_LENGTH ? value : null;
}

function normalizeMailto(rest: string): string | null {
  if (rest.includes("#")) return null;
  const q = rest.indexOf("?");
  const address = q === -1 ? rest : rest.slice(0, q);
  const query = q === -1 ? "" : rest.slice(q + 1);
  // The address is NOT percent-decoded: "a%3Fbcc%3Dx@evil.de" would otherwise turn into "a?bcc=x@evil.de" and add a recipient.
  if (!EMAIL.test(address)) return null;
  let suffix = "";
  if (query) {
    const kept = new URLSearchParams();
    for (const [key, value] of new URLSearchParams(query)) {
      // Only subject and body: `bcc`, `cc` and arbitrary headers would let a link prepare mail to other people.
      if (key !== "subject" && key !== "body") return null;
      kept.append(key, value);
    }
    const encoded = kept.toString().replace(/\+/g, "%20");
    if (encoded) suffix = `?${encoded}`;
  }
  return `mailto:${address}${suffix}`;
}

function normalizeTel(rest: string): string | null {
  if (!/^\+?[0-9 ()./-]{3,30}$/.test(rest)) return null;
  const digits = rest.replace(/[^0-9]/g, "");
  if (digits.length < 3 || digits.length > 20) return null;
  return `tel:${rest.startsWith("+") ? "+" : ""}${digits}`;
}

/** Zod field: input string in, normalised address out; anything else fails validation (422 through the route's validator hook). */
export const externalUrlSchema = z.string().transform((value, ctx) => {
  const normalised = normalizeExternalUrl(value);
  if (!normalised) {
    ctx.addIssue({ code: "custom", message: "Invalid link address (https://, mailto: or tel: only)" });
    return z.NEVER;
  }
  return normalised;
});
