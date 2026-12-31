// A reading projection, never a rewrite of the visible original or research data.
import { referenceTarget, renderMarkdown } from "../chat/format.ts";
import { csvRows } from "../assets/csv.ts";
import type { Format } from "../../../src/shared/formats.ts";

export type SpeechText = { text: string; language: "en" | "zh" };

/** Bounded speech requests retain every character and prefer complete sentences, words and numbers. */
export function speechChunks(text: string, language: SpeechText["language"]): string[] {
  if (text.length <= 2000) return text ? [text] : [];
  const ends = (granularity: "word" | "sentence") => Array.from(new Intl.Segmenter(language, { granularity }).segment(text), (part) => part.index + part.segment.length);
  const words = ends("word"), sentences = ends("sentence");
  const chunks: string[] = [];
  let start = 0, word = 0, sentence = 0;
  while (start < text.length) {
    const bound = Math.min(start + 2000, text.length);
    if (bound === text.length) { chunks.push(text.slice(start)); break; }
    while (word < words.length && words[word]! <= bound) word += 1;
    while (sentence < sentences.length && sentences[sentence]! <= bound) sentence += 1;
    let end = (sentences[sentence - 1] ?? 0) >= start + 1000 ? sentences[sentence - 1]! : words[word - 1] ?? start;
    if (end <= start) end = bound; // An unusually long unbroken token still needs a bounded request.
    const tail = /[+−-]?\d[\d.,]*\s*$/u.exec(text.slice(start, end));
    if (tail && /^\s*(?:\p{L}|[%‰])/u.test(text.slice(end)) && end - tail[0].length > start) end -= tail[0].length;
    const prefix = /[+−\p{Sc}-]\s*$/u.exec(text.slice(start, end));
    if (prefix && /^\d/u.test(text.slice(end)) && end - prefix[0].length > start) end -= prefix[0].length;
    if (/[\uD800-\uDBFF]/u.test(text[end - 1]!) && /[\uDC00-\uDFFF]/u.test(text[end]!)) end -= 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/** Choose the primary language within the two voices this host contract offers. */
export function speechLanguage(text: string): SpeechText["language"] {
  const visible = text.replace(/https?:\/\/\S+/gu, "");
  const han = visible.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = visible.match(/\p{Script=Latin}+(?:['’\-]\p{Script=Latin}+)*/gu)?.length ?? 0;
  return han > 0 && han >= words * 2 ? "zh" : "en";
}

function tableSpeech(headings: readonly string[], rows: readonly (readonly string[])[], language: SpeechText["language"]): string {
  return rows.map((cells, row) => {
    const fields = cells.map((cell, index) => {
      const label = headings[index]?.trim().replace(/_/g, " ") || (language === "zh" ? `第${index + 1}列` : `Column ${index + 1}`);
      const literal = cell.replace(/\s+/gu, " ").trim();
      const value = literal ? referenceTarget(literal)?.label ?? literal : language === "zh" ? "空白" : "blank";
      return `${label}: ${value}`;
    }).join("; ");
    return `${language === "zh" ? `第${row + 1}行。` : `Row ${row + 1}. `}${fields}.`;
  }).join("\n");
}

export function prepareSpeech(markdown: string, format: Format = "markdown"): SpeechText {
  if (format === "csv") {
    const [header = [], ...rows] = csvRows(markdown);
    const language = speechLanguage([header, ...rows].map((row) => row.join(" ")).join("\n"));
    return { text: rows.length ? tableSpeech(header, rows, language) : header.join("; "), language };
  }
  if (format !== "markdown") return { text: format === "text" ? markdown.trim() : "", language: speechLanguage(markdown) };
  const document = new DOMParser().parseFromString(renderMarkdown(markdown), "text/html");
  document.querySelectorAll("pre").forEach((node) => node.remove());
  const language = speechLanguage(document.body.textContent ?? "");
  const clean = (node: Element) => (node.textContent ?? "").replace(/[ \t]+/gu, " ").trim();
  for (const table of Array.from(document.querySelectorAll("table"))) {
    const header = table.querySelector("thead tr");
    const headings = Array.from(header?.children ?? []).map(clean);
    const rows = Array.from(table.querySelectorAll("tr")).filter((row) => row !== header);
    const spoken = tableSpeech(headings, rows.map((row) => Array.from(row.children).map(clean)), language);
    table.replaceWith(document.createTextNode(`\n${spoken || headings.join("; ")}\n`));
  }
  document.querySelectorAll("p,li,h1,h2,h3,h4,h5,h6,blockquote").forEach((node) => node.append("\n"));
  const text = (document.body.textContent ?? "")
    .replace(/\brun-[0-9a-f]{24}\b/gu, "run record")
    .replace(/\bproposal-[0-9a-f]{20}\b/gu, "candidate record")
    .replace(/\b[0-9a-f]{64}\b/gu, "fingerprint shown in the text")
    .replace(/[ \t]+/gu, " ").replace(/\n\s*\n/gu, "\n").trim();
  return { text, language };
}
