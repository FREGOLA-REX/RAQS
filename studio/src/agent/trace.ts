// What an independent judge reads of a run: the task, every call, each result at a size that keeps the whole run
// within the judge's budget, and the final answer in full. A result shortened for the judge says so, so the judge never
// mistakes its own shortened view for what the agent saw; a result shortened for the agent already says so in its text.

import type { Message } from "@earendil-works/pi-ai";
import type { JsonValue } from "../engine/client.ts";
import { fitResult } from "./budget.ts";
import { isTurnGuard, sourceOf } from "../shared/speakers.ts";

/** Characters of the whole trace, and the per-result sizes tried from generous to strict until it fits. */
const TRACE_BUDGET = 200_000;
const RESULT_SIZES = [8_000, 4_000, 2_000, 800, 300] as const;
const ANSWER_LIMIT = 80_000;

const textOf = (content: Message["content"]): string =>
  typeof content === "string"
    ? content
    : content.map((block) => (block.type === "text" ? block.text : block.type === "toolCall" ? "" : `[${block.type}]`)).join("");

function result(text: string, size: number): string {
  if (text.length <= size) return text;
  let value: JsonValue = text;
  try {
    value = JSON.parse(text) as JsonValue;
  } catch {
    // Plain text keeps its opening.
  }
  const shown = value !== null && typeof value === "object" ? fitResult(value, size, { note: false }).text : `${text.slice(0, size)}…`;
  return `[shortened for this review from ${text.length} characters; the agent received the full result] ${shown}`;
}

/** Who a user-role message came from: the user, or the platform, whose reminders and work reports arrive as inputs
 * too and must never read as the user's behaviour (findings 84, 96). */
function speaker(text: string): string {
  if (isTurnGuard(text)) return "PLATFORM REMINDER";
  if (text.startsWith("[Work unit ")) return "WORK REPORT";
  // A unit's input says whose words it is.
  const from = sourceOf(text);
  return from === "parent" ? "COORDINATING AGENT" : from === "platform" ? "PLATFORM NOTICE" : "USER";
}

function render(messages: readonly Message[], answered: ReadonlySet<number>, size: number, shown: boolean, exact = false): string {
  const lines: string[] = [];
  const agent = shown ? "AGENT (shown to the user)" : "AGENT";
  messages.forEach((message, index) => {
    if (answered.has(index)) return;
    // What the platform told the agent mid-conversation, such as the user stopping a unit on the page (§224); an empty
    // system entry carries nothing.
    if (message.role === "system") {
      const text = textOf(message.content);
      if (text.trim()) lines.push(`PLATFORM NOTICE: ${exact ? text : text.slice(0, 6000)}`);
      return;
    }
    if (message.role === "user") lines.push(`${speaker(textOf(message.content))}: ${exact ? textOf(message.content) : textOf(message.content).slice(0, 6000)}`);
    else if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "text" && block.text.trim()) lines.push(`${agent}: ${exact ? block.text : block.text.slice(0, 4000)}`);
        if (block.type === "toolCall") lines.push(`TOOL CALL ${block.name} ${exact ? JSON.stringify(block.arguments) : JSON.stringify(block.arguments).slice(0, 1500)}`);
      }
    } else if (message.role === "toolResult") {
      lines.push(`TOOL RESULT ${message.toolName}${message.isError ? " (error)" : ""}: ${result(textOf(message.content), size)}`);
    }
  });
  return lines.join("\n");
}

function selectedAnswer(messages: readonly Message[], shown = false) {
  const final = messages.findLastIndex((message) => message.role === "assistant" && textOf(message.content).trim().length > 0);
  // A run's answer is its final text: what a unit hands back. In a conversation the user reads (`shown`), every text
  // the agent wrote since the last message to it reached the user, so that whole reply is the answer.
  const after = messages.findLastIndex((message) => message.role === "user");
  const answered = new Set(
    shown
      ? messages.flatMap((message, index) => (index > after && message.role === "assistant" && textOf(message.content).trim() ? [index] : []))
      : final >= 0
        ? [final]
        : [],
  );
  const full = [...answered].map((index) => textOf(messages[index]!.content).trim()).join("\n\n");
  return { answered, full };
}

/** Factual lengths of the retained final text, before the judge's display limit; not counts of the process trace. */
export function answerMetrics(messages: readonly Message[]): { whitespace_words: number; unicode_code_points: number } {
  const { full } = selectedAnswer(messages);
  return { whitespace_words: full.match(/\S+/gu)?.length ?? 0, unicode_code_points: [...full].length };
}

/** The run as one text: its process within budget, then its final answer. */
export function judgeTrace(messages: readonly Message[], options: { shown?: boolean; exact?: boolean } = {}): { process: string; answer: string } {
  const { answered, full } = selectedAnswer(messages, options.shown);
  if (options.exact) return { process: render(messages, answered, Number.POSITIVE_INFINITY, options.shown ?? false, true), answer: full || "(the agent gave no final answer)" };
  const answer =
    full.length <= ANSWER_LIMIT
      ? full
      : `${full.slice(0, ANSWER_LIMIT / 2)}\n…[${full.length - ANSWER_LIMIT} characters of the answer omitted for this review]…\n${full.slice(-ANSWER_LIMIT / 2)}`;
  let process = "";
  for (const size of RESULT_SIZES) {
    process = render(messages, answered, size, options.shown ?? false);
    if (process.length + answer.length <= TRACE_BUDGET) break;
  }
  // Still too long at the strictest size: the latest part of the process matters most for the answer.
  const room = TRACE_BUDGET - answer.length;
  if (process.length > room) {
    const kept = room - 100;
    process = `…[the opening ${process.length - kept} characters of the process omitted for this review]…\n${process.slice(-kept)}`;
  }
  return { process, answer: answer || "(the agent gave no final answer)" };
}

/** How the judge should read a trace built here. */
export const TRACE_NOTE =
  "Results marked 'shortened for this review' were complete for the agent: do not treat a detail that could lie in the omitted part as invented. A result whose own text says it was shortened was shortened for the agent as well.";
