// What of a reply still being written can be shown as Markdown (review §16.4 "paragraph gate", platform design §160).
// Plain words show as they arrive; a structure that is not finished yet waits, so the reader never sees raw Markdown
// flash and then snap into shape: an open code fence, a table whose rows are still coming, an unpaired ** or backtick,
// a link without its address. The settled reply is rendered whole and never passes through here.

const fence = /^\s{0,3}(```|~~~)/;

export function streamGate(text: string): string {
  const lines = text.split("\n");
  // An open code fence: hold from the fence that opened it.
  let open = -1;
  lines.forEach((line, index) => { if (fence.test(line)) open = open === -1 ? index : -1; });
  let shown = open === -1 ? text : lines.slice(0, open).join("\n");
  // A table still being written: its rows show once a blank line closes it.
  const blocks = shown.split(/\n\s*\n/);
  const last = blocks.at(-1) ?? "";
  if (last.trim() && last.split("\n").filter((line) => line.trim()).every((line) => line.trimStart().startsWith("|"))) blocks.pop();
  shown = blocks.join("\n\n");
  // The paragraph being written: no half link, and emphasis and code marks only in pairs.
  const tail = shown.lastIndexOf("\n\n") + 1;
  let paragraph = shown.slice(tail);
  const link = /\[[^\]\n]*(\]\([^)\s]*)?$/.exec(paragraph);
  if (link) paragraph = paragraph.slice(0, link.index);
  for (const mark of ["**", "`"]) {
    if (paragraph.split(mark).length % 2 === 0) {
      const at = paragraph.lastIndexOf(mark);
      paragraph = paragraph.slice(0, at) + paragraph.slice(at + mark.length);
    }
  }
  return (shown.slice(0, tail) + paragraph).trimEnd();
}
