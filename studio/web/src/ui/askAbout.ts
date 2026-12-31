// Asking the page's assistant about a passage the user selected (platform design §158). A reading surface hands over the
// passage and where it is from; the shell opens the page's assistant, whose composer takes it as a quote with a link to
// the page (a §134 reference) for the user to finish. Nothing is sent.
import { pageLinkText, type PageTarget } from "../../../src/shared/pages.ts";
import { ui } from "../i18n/ui.ts";

/** `about`: what was selected, "this passage" unless said ("this stretch of the record" for a chart). */
export type Passage = { quote: string; title: string; target: PageTarget; about?: string };

const LIMIT = 800;
let opener: (() => void) | undefined;
let pending: Passage | undefined;
const takers = new Set<() => void>();

/** The shell offers asking only where the page's assistant is: it registers how to open it, and unregisters. */
export function offerAsking(open: () => void): () => void {
  opener = open;
  return () => { if (opener === open) opener = undefined; };
}
export const canAsk = () => Boolean(opener);

/** Hand the passage over and open the page's assistant; its conversation takes it when it is ready. */
export function askAbout(passage: Passage): void {
  if (!opener) return;
  pending = passage;
  opener();
  for (const take of takers) take();
}

/** The page's assistant conversation: called now and whenever a passage is handed over. */
export function onPassage(take: () => void): () => void {
  takers.add(take);
  return () => { takers.delete(take); };
}
export function takePassage(): Passage | undefined {
  const passage = pending;
  pending = undefined;
  return passage;
}

/** The passage as composer text: where it is from, the quote, then room for the question. A draft already written stays
 * first. */
export function passageDraft(passage: Passage, draft = ""): string {
  const words = passage.quote.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  const cut = words.length > LIMIT ? `${words.slice(0, LIMIT - 1).trimEnd()}…` : words;
  const quoted = cut.split("\n").filter(Boolean).map((line) => `> ${line}`).join("\n");
  const text = `${ui.askAbout.aboutIn(passage.about ?? ui.askAbout.thisPassage, pageLinkText(passage.title, passage.target))}\n${quoted}\n\n`;
  return draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text;
}
