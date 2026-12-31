import { test } from "node:test";
import assert from "node:assert/strict";
import {
  reportPresentedInReply,
  type Turn,
  type ModelMessage,
} from "../web/src/chat/model.ts";
import {
  learningCandidates,
  learningCandidateStatus,
  learningChangeType,
  type LearningCandidate,
} from "../web/src/ui/learningResult.ts";
const candidate = (
  id: string,
  values: Partial<LearningCandidate> = {},
): LearningCandidate => ({
  id,
  source: "study-original",
  standing: "adopted",
  candidate_version: "version-one",
  asset: { kind: "skill", name: "Comparison protocol" },
  ...values,
});

test("a report and a successful explicit presentation in its own reply have one result identity", () => {
  const turn: Turn = {
    lead: {
      kind: "report",
      id: 10,
      data: {
        unit: "u1",
        title: "Learning",
        status: "done",
        study: "study-original",
      },
      text: "",
    },
    assistants: [
      {
        kind: "assistant",
        id: 11,
        blocks: [
          { type: "text", text: "The original work record stays readable." },
          {
            type: "toolCall",
            id: "show",
            name: "present",
            arguments: { kind: "study", id: "study-original" },
          },
        ],
      },
    ],
  };
  const result: Extract<ModelMessage, { role: "toolResult" }> = {
    role: "toolResult",
    toolCallId: "show",
    toolName: "present",
    content: [],
    details: { deliverable: { kind: "study", id: "study-original" } },
  };
  const before = JSON.stringify(turn);
  assert.equal(reportPresentedInReply(turn, new Map([["show", result]])), true);
  assert.equal(
    JSON.stringify(turn),
    before,
    "original entries and response are not rewritten",
  );
  assert.equal(
    reportPresentedInReply(turn, new Map()),
    false,
    "a requested presentation without receipt cannot hide a result",
  );
  assert.equal(
    reportPresentedInReply(
      turn,
      new Map([["show", { ...result, isError: true }]]),
    ),
    false,
  );
  assert.equal(
    reportPresentedInReply(
      turn,
      new Map([
        [
          "show",
          {
            ...result,
            details: { deliverable: { kind: "study", id: "another-study" } },
          },
        ],
      ]),
    ),
    false,
    "a different result is not a duplicate",
  );
  assert.equal(
    reportPresentedInReply(
      { ...turn, lead: { kind: "user", id: 1, text: "Show it" } },
      new Map([["show", result]]),
    ),
    false,
    "a later user request keeps its own reading context",
  );
});

test("learning proposals bind to exact source and proposal identities, not a shared title or asset", () => {
  const rows = learningCandidates("study-original", [
    [candidate("one"), candidate("unrelated", { source: "study-newer" })],
    [candidate("one"), candidate("two", { candidate_version: "version-two" })],
  ]);
  assert.deepEqual(
    rows.map((x) => x.id),
    ["one", "two"],
  );
  assert.equal(rows[0]?.conflicted, false);
  assert.equal(learningChangeType(rows[0]?.asset?.kind), "Skill improvement");
  assert.equal(learningChangeType("skill"), "Skill improvement");
  assert.equal(learningChangeType("custom_method"), "Method improvement");
  assert.equal(learningChangeType("memory_entry"), "Memory improvement");
  assert.equal(learningChangeType("usercard"), "Preference update");
  assert.equal(learningCandidateStatus(rows[0]!), "Adopted");
  assert.deepEqual(
    learningCandidates("study-with-no-change", [[candidate("one")]]),
    [],
  );
});

test("conflicting bucket reads and malformed identities cannot fabricate a settled decision", () => {
  const rows = learningCandidates("study-original", [
    [candidate("one", { standing: "waiting" })],
    [candidate("one", { standing: "adopted" })],
  ]);
  assert.equal(rows[0]?.conflicted, true);
  assert.match(learningCandidateStatus(rows[0]!), /refresh/);
  assert.doesNotMatch(learningCandidateStatus(rows[0]!), /Adopted/);
  assert.throws(
    () => learningCandidates("study-original", [[candidate("")]]),
    /identify/,
  );
});

test("a take-back qualifies an old adopted record without changing the historical work", () => {
  const [row] = learningCandidates("study-original", [
    [
      candidate("one", {
        taken_back: { at: 100, reason: "Replaced after review" },
      }),
    ],
  ]);
  assert.equal(learningCandidateStatus(row!), "Taken back");
  assert.equal(row?.standing, "adopted");
  assert.equal(learningChangeType("unknown-kind"), "Proposed change");
});
