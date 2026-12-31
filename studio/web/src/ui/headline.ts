/** Sentence boundary: CJK terminal punctuation, or ASCII punctuation that is NOT part of an ellipsis/range (`..`)
 * or decimal (`1.5x`) and is followed by whitespace or end-of-string (SD-P1-OBS-03). */
const SENTENCE_SPLIT = /(?<=[。！？；])|(?<=(?<!\.)[.!?;])(?=\s|$)/u;

/** The first sentence of a long text, for titles and rows, cut at a word when it runs past `limit` (or at a character,
 * for text written without spaces); the full text belongs in the body or a tooltip. */
export const headline = (text: string | undefined, limit = 48): string => {
  const first = (text ?? "").split(SENTENCE_SPLIT)[0]!.trim();
  if (first.length <= limit) return first;
  const cut = first.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  let prefix = (space > limit / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:!?，。；：！？、(\[（【「『《]+$/u, "");
  for (const [open, close] of [["（", "）"], ["(", ")"], ["【", "】"], ["[", "]"]] as const) {
    const lastOpen = prefix.lastIndexOf(open);
    if (lastOpen >= Math.min(4, Math.floor(limit / 3)) && prefix.indexOf(close, lastOpen) === -1) {
      prefix = prefix.slice(0, lastOpen).replace(/[\s,.;:!?，。；：！？、]+$/u, "");
    }
  }
  return `${prefix || cut.trim()}…`;
};
