// The quick-answer reader and explicit draft text share the producer's snapshot, never an invented current time.
import { conversation } from "../i18n/conversation.ts";
import { localeTag } from "../i18n/locale.ts";

export type QuickAnswer = {
  answer: string;
  snapshot: { observed_at: number; omitted_frames: number; omitted_chars: number; partial_cross_store?: boolean };
};

export function readQuickAnswer(value: unknown): QuickAnswer {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const snapshot = record?.snapshot && typeof record.snapshot === "object" && !Array.isArray(record.snapshot) ? record.snapshot as Record<string, unknown> : undefined;
  const answer = record?.answer, at = snapshot?.observed_at, frames = snapshot?.omitted_frames, chars = snapshot?.omitted_chars;
  const partialCrossStore = snapshot?.partial_cross_store === true || record?.partial_cross_store === true;
  if (typeof answer !== "string" || !answer.trim() || typeof at !== "number" || !Number.isFinite(new Date(at).getTime()) || typeof frames !== "number" || !Number.isInteger(frames) || frames < 0 || typeof chars !== "number" || !Number.isInteger(chars) || chars < 0)
    throw new Error(conversation.quick.unreadable);
  return { answer, snapshot: { observed_at: at, omitted_frames: frames, omitted_chars: chars, ...(partialCrossStore ? { partial_cross_store: true } : {}) } };
}

export function quickSnapshotTime(at: number): string {
  return new Intl.DateTimeFormat(localeTag, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).format(new Date(at));
}

/** This only prepares quoted context; the conversation's existing writer decides whether it is sent. */
export function quickQuestionDraft(question: string, reply: QuickAnswer): string {
  return conversation.quick.draft(question, quickSnapshotTime(reply.snapshot.observed_at), reply.answer);
}
