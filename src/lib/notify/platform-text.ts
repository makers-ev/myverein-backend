/** Expo rejects a payload above 4 KB, and a lock screen shows a few lines anyway; the full text is in the app. */
const TITLE_MAX = 100;
const BODY_MAX = 240;

const shorten = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  const chars = [...line];
  return chars.length <= max ? line : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
};

/** Push text of a platform notification in the language of the device; without a translation for it: German, then whatever exists. */
export function platformPushText(translations: Record<string, { title: string; body: string }>, language: string | null): { title: string; body: string } {
  const text = (language && Object.hasOwn(translations, language) ? translations[language] : undefined) ?? translations.de ?? Object.values(translations)[0];
  return { title: shorten(text?.title ?? "MyVerein", TITLE_MAX), body: shorten(text?.body ?? "", BODY_MAX) };
}
