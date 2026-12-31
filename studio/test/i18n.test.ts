// The workbench in two languages (platform design §239): how the language is chosen, every Chinese catalog entry against
// its English one, and no English words left written into the pages already moved to catalogs.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { chooseLocale, locale } from "../web/src/i18n/locale.ts";
import { catalogs, type Words } from "../web/src/i18n/words.ts";
import { scan } from "./i18n-scan.ts";

const I18N = join(import.meta.dirname, "../web/src/i18n");
const CJK = /[㐀-鿿　-〿＀-￯]/;
/** Kept as written in Chinese too: codes and names (glossary, "How Chinese reads"). */
const SAME_IN_BOTH = /^(IC|Rank IC|ICIR|RAQS|API|CSV|JSON|PDF|MCP|token|English|简体中文|BaoStock|AKShare|Tushare|OpenRouter|ChatGPT|Claude|Codex|Markdown|Excel|Python|[\W\d]*)$/;

test("the viewer's saved language wins; otherwise the browser's first language, Chinese of any region reading zh", () => {
  assert.equal(chooseLocale("zh", ["en-US"]), "zh");
  assert.equal(chooseLocale("en", ["zh-CN"]), "en");
  assert.equal(chooseLocale(null, ["zh-TW", "en"]), "zh");
  assert.equal(chooseLocale(null, ["zh"]), "zh");
  assert.equal(chooseLocale(null, ["en-GB", "zh-CN"]), "en");
  assert.equal(chooseLocale(null, ["ja-JP"]), "en");
  assert.equal(chooseLocale(null, []), "en");
  // A stored value of another shape is ignored, never trusted.
  assert.equal(chooseLocale("fr", ["zh-CN"]), "zh");
  assert.equal(chooseLocale("", ["en"]), "en");
  // Outside a browser the workbench's shared code reads English, so tests and the server see one language.
  assert.equal(locale, "en");
});

async function loadCatalogs() {
  for (const file of readdirSync(I18N).filter((name) => name.endsWith(".ts") && name !== "locale.ts" && name !== "words.ts")) await import(join(I18N, file));
  return catalogs;
}

type Leaf = { path: string; en: unknown; zh: unknown };
function leaves(en: Words, zh: Words, path = ""): Leaf[] {
  const keys = new Set([...Object.keys(en), ...Object.keys(zh)]);
  return [...keys].flatMap((key) => {
    const a = en[key], b = zh[key], at = path ? `${path}.${key}` : key;
    return a && b && typeof a === "object" && typeof b === "object" ? leaves(a as Words, b as Words, at) : [{ path: at, en: a, zh: b }];
  });
}

test("every Chinese entry has its English key, is written in Chinese, and keeps every value the English one shows", async () => {
  const all = await loadCatalogs();
  assert.ok(all.length >= 6, `catalogs loaded: ${all.length}`);
  const problems: string[] = [];
  let checked = 0;
  for (const catalog of all) {
    for (const leaf of leaves(catalog.en, catalog.zh)) {
      checked += 1;
      if (typeof leaf.en !== typeof leaf.zh) { problems.push(`${leaf.path}: ${typeof leaf.en} in English, ${typeof leaf.zh} in Chinese`); continue; }
      // A function's parameters may be numbers or strings: call it with numbers, and with the same digits as strings when
      // numbers do not fit. Both forms show as "7", "8", … so the value check below reads either.
      const sample = (text: unknown): string => {
        if (typeof text !== "function") return text as string;
        const call = (form: (index: number) => unknown) => (text as (...values: unknown[]) => string)(...Array.from({ length: text.length }, (_, index) => form(index)));
        try {
          return call((index) => 7 + index);
        } catch {
          return call((index) => String(7 + index));
        }
      };
      let en: string, zh: string;
      try {
        en = sample(leaf.en);
        zh = sample(leaf.zh);
      } catch (error) {
        problems.push(`${leaf.path}: cannot be called with numbers or strings: ${(error as Error).message}`);
        continue;
      }
      // An entry empty in English (a joiner that some sentences leave out) may be empty in Chinese too.
      if (typeof zh !== "string" || (!zh.trim() && en.trim())) problems.push(`${leaf.path}: empty`);
      else if (!zh.trim()) continue;
      else if (!CJK.test(zh) && !SAME_IN_BOTH.test(zh)) problems.push(`${leaf.path}: not Chinese: ${zh}`);
      if (typeof leaf.en === "function") {
        for (const value of Array.from({ length: (leaf.en as () => string).length }, (_, index) => String(7 + index))) {
          if (en.includes(value) !== zh.includes(value)) problems.push(`${leaf.path}: value ${value} shown in one language only: "${en}" / "${zh}"`);
        }
      }
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(checked > 200, `entries checked: ${checked}`);
});

/** Pages moved to catalogs so far; when every page is moved this becomes the whole web/src. */
/** What the scanner reads as English but is not shown as words: keys, codes, a file name, metric names kept in both
 * languages (glossary) and Intl options. By file and text, so moving a line does not matter. */
const NOT_WORDS = new Set([
  "agents/ForgeCard.tsx references/", // a file path in a package
  "agents/Learning.tsx host", // an OWNER key
  "agents/Organization.tsx build", // an ORIGINS key
  "assets/SkillView.tsx SKILL.md", // a file name
  "chat/Conversation.tsx answer-", // a React key prefix
  "chat/OutputCard.tsx learning", // an openKind key
  "pages/DataSources.tsx sh600000 sz000001", // instrument codes as an example
  "pages/Report.tsx Rank IC", // a metric name, the same in both languages
  "pages/ReportAudit.tsx short",
  "pages/ReportAudit.tsx numeric",
  "pages/ReportAudit.tsx 2-digit", // Intl.DateTimeFormat options
  "strategies/Improvement.tsx problem", // an `in` key
  "strategies/Improvement.tsx draft", // a DECISION key
  "viewer/JsonTree.tsx null", // the JSON literal
]);

test("no page has English words written into it: every visible word comes from a catalog", () => {
  const left = scan(join(import.meta.dirname, "../web/src")).filter((finding) => !NOT_WORDS.has(`${finding.file} ${finding.text}`));
  assert.deepEqual(left.map((finding) => `${finding.file}:${finding.line} ${finding.text}`), []);
});

/** The shared code's text producers, English for the server's records; the pages use ui/sharedText.ts instead. */
const SHARED_TEXT = ["humanUnitStatus", "memoryQualificationText", "indexName", "sellTaxLabel", "slippageText", "costFacts", "datasetName", "FORMAT_NAMES"];

test("pages take the shared code's words in the viewer's language, never its English originals", () => {
  const web = join(import.meta.dirname, "../web/src");
  const allowed = new Set(["ui/sharedText.ts", "i18n/shared.ts"]);
  const imports = /(?:import|export) \{([^}]*)\} from "(?:\.\.\/)+src\/shared\/[\w-]+\.ts"/g;
  const found: string[] = [];
  for (const file of readdirSync(web, { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name))) {
    if (allowed.has(file)) continue;
    for (const match of readFileSync(join(web, file), "utf8").matchAll(imports)) {
      for (const name of match[1]!.split(",").map((part) => part.trim())) if (SHARED_TEXT.includes(name)) found.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(found, []);
});

test("the shared code's words keep the server's English: the English catalog tree is the shared code's own", async () => {
  const { shared } = await import("../web/src/i18n/shared.ts");
  const { COST_WORDS } = await import("../src/shared/costs.ts");
  const { humanUnitStatus } = await import("../web/src/ui/sharedText.ts");
  assert.equal(shared.costs, COST_WORDS);
  assert.equal(humanUnitStatus("done"), "Delivered");
  assert.equal(humanUnitStatus("some_new_state"), "some new state");
});
