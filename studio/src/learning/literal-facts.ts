// Cheap native-frame observations for the loss reader (§100); no professional verdict or truth classification.
import type { Message } from "@earendil-works/pi-ai";

/** `skipped`: a user entry that skipped the agent's question, which says no words of the user's (X1). */
export type LiteralFramePart = { kind?: string; skipped?: boolean; messages: readonly Message[]; operations?: boolean };
type Origin = "user_input" | "context_input" | "work_return" | "tool_success" | "tool_failure" | "unmatched_tool_result";
const MAX_ITEMS = 8;
const REF = /\b(?:art-[0-9a-f]{24}|run-[0-9a-f]{8,64}|study-[0-9a-f]{8,64}|output-[0-9a-f]{8,64}(?:@[0-9a-f]{8,64})?|work:[1-9][0-9]*\/u[1-9][0-9]*@[1-9][0-9]*)\b/g;
const NUM = /(?<![\w])[-−+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?%?(?![\w])/g;
const textOf = (message: Message): string => typeof message.content === "string" ? message.content : message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
const numericText = (text: string) => text.replace(REF, " ").replace(/https?:\/\/\S+/g, " ").replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, " ");
const numberKey = (value: string) => value.replace(/,/g, "").replace(/−/g, "-").replace(/^\+/, "");
const excerpt = (text: string, index: number, length: number) => text.slice(Math.max(0, index - 35), Math.min(text.length, index + length + 35));

/** Absence from this finite frame is not absence from the world or from recoverable originals. */
export function literalFacts(parts: readonly LiteralFramePart[], answer: string, nativeBoundaries: boolean) {
  const numbers = new Map<string, Set<Origin>>(), refs = new Map<string, Set<Origin>>();
  const calls = new Map<string, { name: string; current: boolean }>();
  const operations = new Map<string, { tool: string; called: number; succeeded: number; failed: number }>();
  let sourceChars = 0;
  const observe = (text: string, origin: Origin) => {
    sourceChars += text.length;
    for (const match of numericText(text).matchAll(NUM)) {
      const key = numberKey(match[0]), seen = numbers.get(key) ?? new Set<Origin>(); seen.add(origin); numbers.set(key, seen);
    }
    for (const match of text.matchAll(REF)) {
      const seen = refs.get(match[0]) ?? new Set<Origin>(); seen.add(origin); refs.set(match[0], seen);
    }
  };
  for (const part of parts) for (const message of part.messages) {
    if (message.role === "assistant") {
      // An intermediate assertion cannot establish the same literal in the final answer.
      for (const block of message.content) if (block.type === "toolCall") {
        calls.set(block.id, { name: block.name, current: part.operations !== false });
        if (part.operations === false) continue;
        const item = operations.get(block.name) ?? { tool: block.name, called: 0, succeeded: 0, failed: 0 };
        item.called++; operations.set(block.name, item);
      }
    } else if (message.role === "user" || (message.role === "system" && part.kind === "raqs.work-notice")) {
      // A unit's result reaches its starter as a work report, or as a notice when the user stopped it on the page (§224).
      // A skipped question quotes the agent's own words, not the user's.
      observe(textOf(message), part.kind === "raqs.user" && !part.skipped ? "user_input" : part.kind === "raqs.work-report" || part.kind === "raqs.work-notice" ? "work_return" : "context_input");
    } else if (message.role === "toolResult") {
      const call = calls.get(message.toolCallId);
      observe(textOf(message), call ? message.isError ? "tool_failure" : "tool_success" : "unmatched_tool_result");
      if (call?.current && part.operations !== false) {
        const item = operations.get(call.name)!;
        if (message.isError) item.failed++; else item.succeeded++;
      }
    }
    // System prompts, tool schemas and assistant prose are not source evidence.
  }
  const plain = numericText(answer), numeric = [...plain.matchAll(NUM)];
  const unseen = new Map<string, { literal: string; context: string }>();
  for (const match of numeric) if (!numbers.has(numberKey(match[0])) && !unseen.has(numberKey(match[0]))) unseen.set(numberKey(match[0]), { literal: match[0], context: excerpt(plain, match.index!, match[0].length) });
  const mentioned = [...new Set([...answer.matchAll(REF)].map(match => match[0]))];
  const references = mentioned.slice(0, MAX_ITEMS).map(value => ({ value, observed_in: [...(refs.get(value) ?? [])] }));
  const unknownNumbers = [...unseen.values()];
  return {
    version: "literal-s0-v1",
    scope: "Literal observation only; not a semantic error, verified calculation, citation validity or evidence-strength judgment",
    native_boundaries: nativeBoundaries,
    operation_frame_known: nativeBoundaries && parts.some(part => part.operations !== false),
    source_exhaustive: false,
    source_chars: sourceChars,
    numbers: { mentioned: numeric.length, unobserved: unknownNumbers.slice(0, MAX_ITEMS), omitted: Math.max(0, unknownNumbers.length - MAX_ITEMS) },
    references: { mentioned: mentioned.length, items: references, omitted: Math.max(0, mentioned.length - MAX_ITEMS) },
    operations: { scope: "Current native part only; earlier-context operations do not establish a new action", items: [...operations.values()].slice(0, MAX_ITEMS), omitted: Math.max(0, operations.size - MAX_ITEMS) },
    limits: "A mentioned id need not be a citation. A literal seen in a failed result is not a successful read. Formatting, derived arithmetic, negation, examples and unobserved originals require interpretation; nothing here establishes a defect.",
  };
}
