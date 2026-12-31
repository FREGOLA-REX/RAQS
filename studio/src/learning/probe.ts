// A learning study's tools on the work it was given. Its probe (platform design §39.11, §40.2, the RSI design's M4 and its
// layer-2 replacement rerun): before proposing, the diagnosis may run the step it suspects once more, read-only, as it
// was and changed one way (a temporary Playbook line, memory entry or method added, or the same brief given to another
// member), to tell its hypotheses apart. The probe is evidence for the diagnosis, never acceptance: candidates are still
// reviewed and replayed by the platform. A study probes only the work it was given, a few times at most. And what the
// platform itself told an agent in that work (§218), for a cause in the platform's own text rather than an asset.

import { type Message, Type } from "@earendil-works/pi-ai";
import { defineDoc, defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { BindingDoc } from "../agent/documents.ts";
import type { EngineClient, JsonObject } from "../engine/client.ts";
import { RequestError } from "../shared/errors.ts";
import { probeStep, stepPrompt, type ReplayDependencies } from "./replay.ts";

/** Probes one learning study may run. */
export const PROBES = 2;
/** Characters of one prompt section a read returns at a time. */
const PAGE = 12_000;

/** Durable per-study probe counter surviving process restarts (C4-TDD-RSI-06). */
export const ProbeUsageDoc = defineDoc<{ counts: Record<string, number> }>({
  kind: "raqs.probe-usage",
  version: 1,
  scope: "session",
  initial: () => ({ counts: {} }),
});

/** The study a learning tool runs in, which may look only at the work it was given. */
async function givenWork(engine: EngineClient, api: ToolExecutionApi, ref: string, context: Context, refused: string): Promise<string> {
  const binding = await api.snapshot(BindingDoc, api.conversationId, context);
  if (binding?.kind !== "study" || !binding.studyId) throw new RequestError(refused);
  const request = ((await engine.brief(binding.studyId)) as { request?: { kind?: string; feedback_refs?: string[] } }).request;
  if (request?.kind !== "learning") throw new RequestError(refused);
  if (!request.feedback_refs?.includes(ref)) throw new RequestError("Name one of this study's feedback references: the work it was given");
  return binding.studyId;
}

/** `read` is a conversation's model messages as they stood at one of its entries, from its own record. */
export function probeExtension(engine: EngineClient, deps: (study: string) => ReplayDependencies, read: (conversation: string, at: number) => Promise<readonly Message[] | undefined>) {
  // Fallback map ONLY if a lightweight unit test invokes execute without a real commit/snapshot harness.
  const fallbackUsed = new Map<string, number>();
  return defineExtension({
    name: "learning-probe",
    tools: [
      defineTool({
        name: "learning_probe",
        description:
          "Before you propose, try a hypothesis: run the step of one piece of work you were given (a feedback reference) again, read-only, as it was and changed one way, and read both answers. Either add a temporary piece of content (kind says what it would be: a line of the agent's Playbook, a memory entry, or a method for this kind of task), or give the same brief to another member (by: its id), to tell whether the member lacked something or the work went to the wrong member. node is the agent whose step it is (its id). The result is kept as this study's evidence (evidence_ref): a finding may cite it and quote it, including to refute a hypothesis. Evidence for your diagnosis, not acceptance; at most two probes in a study.",
        parameters: Type.Object({
          feedback_ref: Type.String({ description: "A feedback reference of this study: the captured work" }),
          node: Type.String({ maxLength: 170 }),
          kind: Type.Optional(Type.Union([Type.Literal("playbook"), Type.Literal("memory"), Type.Literal("skill")])),
          content: Type.Optional(Type.String({ minLength: 10, maxLength: 4000 })),
          by: Type.Optional(Type.String({ maxLength: 120, description: "Another member to run the same brief, instead of adding content" })),
        }),
        execute: async (args, api, context) => {
          const study = await givenWork(engine, api, args.feedback_ref, context, "Only a learning study probes");
          if (!args.by && !(args.kind && args.content)) throw new RequestError("Say what to try: kind and content to add, or by, another member to run the same brief");
          // Atomically enforce durable probe cap across restarts via ProbeUsageDoc.
          if (typeof api.commit === "function") {
            await api.commit(async (tx) => {
              const doc = await tx.doc(ProbeUsageDoc);
              const count = doc.counts[study] ?? 0;
              if (count >= PROBES) throw new RequestError(`This study has run its ${PROBES} probes; decide from what they showed`);
              doc.counts[study] = count + 1;
            }, context);
          } else {
            const count = fallbackUsed.get(study) ?? 0;
            if (count >= PROBES) throw new RequestError(`This study has run its ${PROBES} probes; decide from what they showed`);
            fallbackUsed.set(study, count + 1);
          }
          const trial: { by: string } | { kind: "playbook" | "memory" | "skill"; content: string } = args.by ? { by: args.by } : { kind: args.kind!, content: args.content! };
          const result = await probeStep(deps(study), args.feedback_ref, args.node, trial);
          if ("reason" in result) return { output: [{ type: "text", text: JSON.stringify(result) }], details: { probed: false } };
          // Kept as the study's evidence, a finding may cite the probe and quote it (§184); a probe that ran but could
          // not be kept is still read, and says it cannot be cited.
          const evidence = await engine.keepProbe({ study, capture: args.feedback_ref, node: args.node, trial, ...result }).then((ref) => ({ evidence_ref: ref }), () => ({ evidence_ref: null, kept: "This probe could not be kept as evidence: read it, but do not cite it." }));
          return { output: [{ type: "text", text: JSON.stringify({ ...result, ...evidence }) }], details: { probed: true, ...(evidence.evidence_ref ? { evidence_ref: evidence.evidence_ref } : {}) } };
        },
      }),
      defineTool({
        name: "learning_prompt",
        description:
          "Read what the platform itself told an agent in one piece of work you were given (a feedback reference): the sections of its prompt as they stood when its step ended, from the conversation's own record. Without section: each section's name, size and opening. With keyword: every line of any section that contains it (case-insensitive), with its section, to find what the agent was told about one behavior. With section: that section's text, a page at a time from offset. instructions is the agent's own (its Playbook, or a plugin agent's instructions); every other section is the platform's: its role, its rules for working with units, evidence and writing, what it may read. node is the agent whose step it is (its id); unit names the unit when that agent did several parts of the work.",
        parameters: Type.Object({
          feedback_ref: Type.String({ description: "A feedback reference of this study: the captured work" }),
          node: Type.String({ maxLength: 170 }),
          unit: Type.Optional(Type.String({ maxLength: 40 })),
          section: Type.Optional(Type.String({ maxLength: 80 })),
          keyword: Type.Optional(Type.String({ minLength: 3, maxLength: 80 })),
          offset: Type.Optional(Type.Integer({ minimum: 0 })),
        }),
        execute: async (args, api, context) => {
          await givenWork(engine, api, args.feedback_ref, context, "Only a learning study reads an agent's prompt from its work");
          const captured = await engine.experience(args.feedback_ref).catch(() => undefined);
          if (!captured) throw new RequestError("The captured work could not be read");
          const step = stepPrompt(captured as { source?: JsonObject; transcript: JsonObject }, args.node, args.unit);
          if ("reason" in step) throw new RequestError(step.reason);
          const messages = await read(step.conversation, step.at);
          if (!messages) throw new RequestError("That conversation's record is no longer kept, so what the agent was told cannot be read");
          const sections = promptSections(messages);
          const reply = (body: JsonObject) => ({ output: [{ type: "text" as const, text: JSON.stringify(body) }], details: { node: args.node } });
          const whoseOf = (key: string) => (key === "instructions" ? "the agent's own" : key === "organization" ? "the user's organization" : "the platform's");
          if (args.keyword !== undefined) {
            const word = args.keyword.toLowerCase();
            const lines = [...sections].flatMap(([key, text]) => text.split("\n").filter((line) => line.toLowerCase().includes(word)).map((line) => ({ section: key, whose: whoseOf(key), line: line.slice(0, 1500) })));
            return reply({ node: args.node, keyword: args.keyword, found: lines.length, lines: lines.slice(0, 40) });
          }
          if (args.section === undefined) {
            return reply({ node: args.node, conversation: step.conversation, as_of_entry: step.at, sections: [...sections].map(([key, text]) => ({ section: key, whose: whoseOf(key), chars: text.length, opening: text.slice(0, 160) })), note: "The notes the platform adds to each request (per-turn relevant reports and workspace catalogs) are not kept in the record; what came back from units is in the work's process." });
          }
          const text = sections.get(args.section);
          if (text === undefined) throw new RequestError(`No section ${args.section}; read the list without section first`);
          const from = args.offset ?? 0;
          return reply({ node: args.node, section: args.section, offset: from, total: text.length, text: text.slice(from, from + PAGE), next_offset: from + PAGE < text.length ? from + PAGE : null });
        },
      }),
    ],
  });
}

/** An agent's prompt sections as its model messages leave them: each system message sets, replaces or removes sections
 * by name, in order (§218). */
export function promptSections(messages: readonly Message[]): Map<string, string> {
  const sections = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "system" || !message.sections) continue;
    for (const [key, value] of Object.entries(message.sections)) {
      if (value === null) sections.delete(key);
      else sections.set(key, value);
    }
  }
  return sections;
}
