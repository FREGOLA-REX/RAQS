// A conversation's unsent draft, kept per viewer so a reload does not lose it. Plain text only, cleared when sent or
// emptied; the product works without storage.
const key = (conversation: string) => `raqs.draft.${conversation}`;
/** Longer than any message the server accepts would be pointless to keep. */
const LIMIT = 20_000;

export function storedDraft(conversation: string): string {
  try {
    return window.localStorage.getItem(key(conversation))?.slice(0, LIMIT) ?? "";
  } catch {
    return "";
  }
}

export function keepDraft(conversation: string, text: string): void {
  try {
    if (text.trim()) window.localStorage.setItem(key(conversation), text.slice(0, LIMIT));
    else window.localStorage.removeItem(key(conversation));
  } catch {
    // Storage may be unavailable; the draft still lives in this page's memory.
  }
}
