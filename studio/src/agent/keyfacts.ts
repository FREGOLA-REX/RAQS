// Key facts of a conversation, kept word for word across compactions (platform design §76). A study's conclusion
// becomes a fact as the study recorded it, written by the platform when the study's unit reports back; what the user
// settled for later work becomes a fact in their words, recorded by the assistant with the message it came from. Every
// request reads the current facts afresh, so no compaction rewrites them; a take-back retracts the facts its request
// made, and a newer fact on the same thing supersedes the older.

import type { Context } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { type ConversationId, defineDoc, defineExtension, defineTool, type DocumentReader, section, type Tx } from "@earendil-works/pi-durable";
import { RequestError } from "../shared/errors.ts";
import { TurnDoc } from "./documents.ts";
import { UnitInfoDoc } from "./work.ts";

export type KeyFact = {
  id: string;
  kind: "result" | "decision";
  text: string;
  /** A result's study id, or the entry of the user's message a decision quotes. */
  source: string;
  /** The request it was made in: a take-back of that request retracts it. */
  root?: string;
  at: number;
  status: "current" | "superseded" | "reverted";
  /** What it supersedes: a result's question title, or the decision it replaces. */
  about?: string;
  /** Facts this one replaced; kept so a take-back restores the surviving lineage. */
  supersedes?: string[];
  /** Exact versioned memory refs consumed by the child study unit that produced this KeyFact (AQR-DEEP-R-M03). */
  memoryRefs?: { id: string; version?: string | null; content_digest?: string; originScopes?: [string, string][] }[];
};

export const KeyFactsDoc = defineDoc<{ facts: KeyFact[]; next: number }>({
  kind: "raqs.key-facts",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ facts: [], next: 1 }),
});

const KEPT = 200;
const SHOWN = 40;
const SHOWN_CHARS = 4000;

/**
 * C4-TDD-MEM-08: Separate active `current` user decisions from historical results so 200+ study results
 * NEVER evict an active user decision (`k1`), while bounding non-active / result history to `KEPT`.
 */
export function retainKeyFacts(facts: readonly KeyFact[]): KeyFact[] {
  const activeDecisions = facts.filter((item) => item.kind === "decision" && item.status === "current");
  const others = facts.filter((item) => !(item.kind === "decision" && item.status === "current"));
  const keptOthers = others.slice(-KEPT);
  const keptSet = new Set([...activeDecisions, ...keptOthers]);
  return facts.filter((item) => keptSet.has(item));
}

/** Records a finished study's conclusion as the study recorded it; a newer study of the same question supersedes it. */
export async function recordResult(tx: Tx, conversation: ConversationId, fact: { title: string; study: string; conclusion: string; root?: string; revises?: string; memoryRefs?: { id: string; version?: string | null; content_digest?: string; originScopes?: [string, string][] }[] }): Promise<void> {
  const doc = await tx.doc(KeyFactsDoc, conversation);
  if (doc.facts.some((item) => item.kind === "result" && item.source === fact.study && item.status === "current")) return;
  const supersedes: string[] = [];
  for (const item of doc.facts) {
    if (item.kind === "result" && item.status === "current" && (item.about === fact.title || (fact.revises && item.source === fact.revises))) {
      supersedes.push(item.id);
      item.status = "superseded";
    }
  }
  doc.facts = retainKeyFacts([
    ...doc.facts,
    { id: `k${doc.next++}`, kind: "result" as const, text: `${fact.title} (study ${fact.study}): ${fact.conclusion}`, source: fact.study, ...(fact.root ? { root: fact.root } : {}), at: Date.now(), status: "current" as const, about: fact.title, ...(supersedes.length ? { supersedes } : {}), ...(fact.memoryRefs?.length ? { memoryRefs: fact.memoryRefs } : {}) },
  ]);
}

/** Retracts the facts a taken-back request made. */
export async function retractRequest(tx: Tx, conversation: ConversationId, root: string): Promise<void> {
  const doc = await tx.doc(KeyFactsDoc, conversation);
  for (const item of doc.facts) if (item.root === root) item.status = "reverted";
  const byId = new Map(doc.facts.map((item) => [item.id, item]));
  const superseded = new Set<string>();
  const pending = doc.facts.filter((item) => item.status !== "reverted").flatMap((item) => item.supersedes ?? []);
  while (pending.length) {
    const id = pending.pop()!;
    if (superseded.has(id)) continue;
    superseded.add(id);
    pending.push(...(byId.get(id)?.supersedes ?? []));
  }
  for (const item of doc.facts) if (item.status !== "reverted") item.status = superseded.has(item.id) ? "superseded" : "current";
}

export function keyFactsExtension(
  filterFacts?: (
    read: DocumentReader,
    conversationId: ConversationId,
    facts: readonly KeyFact[],
    context: Context,
  ) => Promise<readonly KeyFact[]>,
) {
  const save = defineTool({
    name: "key_fact_save",
    description:
      "Keep a decision the user settled for the rest of this conversation's work (costs, universe, windows, what to leave out, how they want results), " +
      "in their words, so it is in front of you word for word in every later request, whatever the conversation's length. " +
      "Quote the user and name what it is about. When it changes a decision kept earlier, name that one's id in replaces. " +
      "Study conclusions are kept by the platform; do not save them.",
    parameters: Type.Object({
      text: Type.String({ minLength: 1, maxLength: 400, description: "The decision, quoting the user's words" }),
      about: Type.String({ minLength: 1, maxLength: 80, description: "What it is about, in a few words, such as costs or universe" }),
      replaces: Type.Optional(Type.String({ description: "The id of an earlier decision it changes" })),
    }),
    execute: async (args, api, context) => {
      if ((await api.snapshot(UnitInfoDoc, api.conversationId, context))?.name) throw new RequestError("Decisions are kept by the user's conversation; say it in your answer instead");
      const root = (await api.snapshot(TurnDoc, api.conversationId, context))?.root;
      const kept = await api.commit(async (tx) => {
        const doc = await tx.doc(KeyFactsDoc, api.conversationId);
        if (args.replaces) {
          const earlier = doc.facts.find((item) => item.id === args.replaces && item.kind === "decision");
          if (!earlier) throw new RequestError(`No kept decision ${args.replaces}`);
          earlier.status = "superseded";
        }
        const id = `k${doc.next++}`;
        doc.facts = retainKeyFacts([...doc.facts, { id, kind: "decision" as const, text: args.text, source: root ?? "", ...(root ? { root } : {}), at: Date.now(), status: "current" as const, about: args.about, ...(args.replaces ? { supersedes: [args.replaces] } : {}) }]);
        return id;
      }, context);
      return { output: [{ type: "text", text: `Kept as ${kept}.` }] };
    },
  });

  return defineExtension({
    name: "key-facts",
    tools: [save],
    sections: [
      section(
        "key_facts",
        async (input, context) => {
          if ((await input.read.snapshot(UnitInfoDoc, input.conversationId, context))?.name) return undefined;
          const rawCurrent = ((await input.read.snapshot(KeyFactsDoc, input.conversationId, context))?.facts ?? []).filter((item) => item.status === "current").reverse();
          if (!rawCurrent.length) return undefined;
          const current = filterFacts ? await filterFacts(input.read, input.conversationId, rawCurrent, context) : rawCurrent;
          if (!current.length) return undefined;
          return formatKeyFactsSection(current);
        },
        { tag: false },
      ),
    ],
  });
}

/** Format the `key_facts` section prioritizing active `current` user decisions and surfacing an explicit overflow indicator (C4-TDD-MEM-08). */
export function formatKeyFactsSection(current: readonly KeyFact[]): string {
  const activeDecisions = current.filter((item) => item.kind === "decision");
  const activeResults = current.filter((item) => item.kind !== "decision");
  const ordered = [...activeDecisions, ...activeResults];
  const lines: string[] = [];
  let size = 0;
  let omitted = 0;
  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i]!;
    if (lines.length >= SHOWN) {
      omitted += ordered.length - i;
      break;
    }
    let line = `- ${item.id} ${item.kind === "result" ? "result" : `decision on ${item.about}`}: ${item.text}`;
    if (item.kind === "result" && size + line.length > SHOWN_CHARS) line = `- ${item.id} result: The full conclusion is kept verbatim; read study ${item.source} before using its conclusion.`;
    if (size + line.length + 1 > SHOWN_CHARS) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    size += line.length + 1;
  }
  const overflowNote = omitted > 0 ? `\n[Overflow: ${omitted} additional active key fact(s) omitted to stay within context budget; inspect the relevant studies or history.]` : "";
  return `Key facts of this conversation, word for word (active user decisions first, then newest results as their studies recorded them). They hold unless the user changes them; when the user settles something new that later work must keep, keep it with key_fact_save.\n${lines.join("\n")}${overflowNote}`;
}
