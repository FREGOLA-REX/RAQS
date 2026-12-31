// The language the workbench speaks to this viewer: English or Simplified Chinese (platform design §239).
// It is chosen once, when the page loads. Changing it reloads the page, so every module, constant and helper reads the
// same language, and nothing has to re-render on a change.

export const LOCALES = ["en", "zh"] as const;
export type Locale = (typeof LOCALES)[number];

/** Each language named in itself, as a language picker shows it. */
export const LOCALE_NAMES: Record<Locale, string> = { en: "English", zh: "简体中文" };

const KEY = "raqs.locale";

/** The viewer's own choice when there is one, otherwise the browser's first language: Chinese of any region reads
 * Simplified Chinese, every other language English. */
export function chooseLocale(saved: string | null | undefined, browser: readonly string[]): Locale {
  if (saved === "en" || saved === "zh") return saved;
  return browser[0]?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

function saved(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** Outside a browser (tests, the server reading shared code) the language is English. */
export const locale: Locale = typeof window === "undefined" ? "en" : chooseLocale(saved(), navigator.languages?.length ? navigator.languages : [navigator.language]);

/** The BCP 47 tag dates and numbers are formatted with, and the page's lang attribute. */
export const localeTag = locale === "zh" ? "zh-CN" : "en-US";

/** Keeps the choice in this browser and loads the page again in that language. */
export function setLocale(next: Locale) {
  if (next === locale) return;
  try {
    window.localStorage.setItem(KEY, next);
  } catch {
    // Storage may be unavailable; the reload then keeps the browser's language.
  }
  window.location.reload();
}
