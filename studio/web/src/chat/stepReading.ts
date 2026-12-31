// What one step did, in words a reader can follow (platform design §143): the readable fields of its call (a title or
// question, what it searched for, the rule it tried, a file or page, a period), never internal ids, field names or JSON.
// The call's full arguments and result stay in the step's technical record; nothing here changes them.

import { localizePlanStepTitle } from "../ui/builtinAgents.ts";
import { common } from "../i18n/common.ts";
import { tasks as copy } from "../i18n/tasks.ts";

type Args = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
/** Ids the platform mints (art-…, study-…, res-…, data-…, run-…, proposal-…, u1, p2) say nothing to a reader. */
const internal = (value: string) => /^(art|study|res|data|run|proposal|output|factor|strategy|agent|memory|project|mcp|sim)-[\w-]+$/i.test(value) || /^[upe]\d+$/.test(value) || /^[0-9a-f]{24,}$/i.test(value);
/** Ids an agent wrote into its own text, each read as the kind of thing it names; the record keeps the id. */
const KIND: Record<string, string> = copy.reading.kinds;
const tidy = (value: string) => value.replace(/\b(art|res|data|output|run|study|proposal|factor|strategy|agent|memory)-[0-9a-f]{6,}\b/gi, (_, kind: string) => `‹${KIND[kind.toLowerCase()]}›`);
const shorten = (value: string, size = 140) => (value.length > size ? `${value.slice(0, size - 1).trimEnd()}…` : value);
const quoted = (value: string) => `“${shorten(value)}”`;

/** The first readable string among the named fields. */
function first(args: Args, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = text(args[name]);
    if (value && !internal(value)) return tidy(value);
  }
  return undefined;
}

/** A rule tried in a call: its name, and its expression when it has one. */
function rule(args: Args): string | undefined {
  for (const name of ["candidate", "overrides", "initial_candidate"]) {
    const value = args[name];
    if (value && typeof value === "object") {
      const named = text((value as Args).name), expression = text((value as Args).expression);
      if (named || expression) return [named ? quoted(named) : "", expression ? `(${shorten(expression, 80)})` : ""].filter(Boolean).join(" ");
    }
  }
  return undefined;
}

/** A web page as a reader checks it, its host and path; a file as written. */
function page(where: string): string {
  if (!/^https?:\/\//.test(where)) return shorten(where, 80);
  try {
    const url = new URL(where);
    return shorten(url.host + url.pathname.replace(/\/$/, ""), 80);
  } catch {
    return shorten(where, 80);
  }
}

/** A connected source's tool as words: "get_meta_tickers_search" → "meta tickers search". */
const toolWords = (name: string) => name.replace(/^(get|list|query|fetch)_/, "").replace(/_/g, " ");
/** A connector's id as its source: "mcp-tonghuashun-financial-data-meta" → "tonghuashun financial data meta". */
const sourceWords = (id: string) => id.replace(/^mcp-/, "").replace(/-/g, " ");

/** One line saying what the step was about, or nothing when its call holds nothing a reader can use. */
export function stepAbout(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const call = args as Args;
  // A connected source's call: what it was asked, and about what (a name, a code, a query), never its raw arguments.
  if (typeof call.connector === "string") {
    const inner = (call.arguments && typeof call.arguments === "object" ? call.arguments : {}) as Args;
    const about = first(inner, ["q", "query", "keyword", "name", "thscode", "thscodes", "code", "symbol"]);
    return typeof call.tool === "string" ? [toolWords(call.tool), about ? quoted(about) : ""].filter(Boolean).join(" · ") : sourceWords(call.connector);
  }
  const parts: string[] = [];
  const subject = first(call, ["title", "question", "goal", "objective"]);
  if (subject) parts.push(quoted(subject));
  const query = first(call, ["query"]);
  if (query && !subject) parts.push(copy.reading.searchedFor(quoted(query)));
  const tried = rule(call);
  if (tried && !subject) parts.push(tried);
  const where = first(call, ["path", "url"]);
  if (where && !subject) parts.push(page(where));
  const said = first(call, ["summary", "message", "reason", "rationale"]);
  if (said && !parts.length) parts.push(quoted(said));
  const start = text(call.start), end = text(call.end);
  if (start && end) parts.push(copy.reading.period(start, end));
  return parts.length ? parts.join(" · ") : undefined;
}

/** What a failed step reported, its first line without the platform's markup: "[error] sealed_evidence: Final evaluation
 * is not search feedback" reads "Sealed evidence: Final evaluation is not search feedback". */
export function stepFailure(result: string): string | undefined {
  const line = result.replace(/<\/?[a-z_-]+>/gi, "").split("\n").map((part) => part.trim()).find(Boolean);
  if (!line) return undefined;
  const coded = /^\[error\]\s*([a-z_]+):\s*(.*)$/i.exec(line);
  const plain = coded ? `${coded[1]!.replace(/_/g, " ").replace(/^./, (letter) => letter.toUpperCase())}${coded[2] ? `: ${coded[2]}` : ""}` : line.replace(/^\[error\]\s*/i, "");
  return shorten(tidy(plain), 200);
}

type ShortStep = { id?: string; title: string; status: string; delivery?: { summary?: string | null } | null };

/** What a finished piece of work left short of its plan (platform design §155): one line that qualifies its conclusion,
 * and each step with its state and what the work said about it, ids read as their kind. */
export function shortReading(steps: readonly ShortStep[]): { line: string; items: { title: string; state: string; said?: string }[] } | undefined {
  if (!steps.length) return undefined;
  return {
    line: copy.reading.unfinished(steps.length),
    items: steps.map((step) => {
      const said = text(step.delivery?.summary);
      return { title: tidy(text(localizePlanStepTitle(step))), state: step.status === "blocked" ? common.states.blocked : copy.reading.partlyDone, ...(said ? { said: shorten(tidy(said), 320) } : {}) };
    }),
  };
}
