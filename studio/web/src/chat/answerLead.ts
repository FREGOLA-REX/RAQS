// What a folded result card shows of its answer (platform design §155): the first paragraph that says something, whole.
// A body the platform writes under headings ("## Conclusion", platform §175) opens on its conclusion's heading; the
// card's lead is the conclusion itself, so headings before it are left to the full text. A body of headings only leads
// with its first.

const heading = /^\s{0,3}#{1,6}\s/;

export function answerLead(text: string): string {
  const blocks = text.trim().split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split("\n");
    const start = lines.findIndex((line) => line.trim() && !heading.test(line));
    if (start !== -1) return lines.slice(start).join("\n").trim();
  }
  return blocks[0] ?? "";
}
