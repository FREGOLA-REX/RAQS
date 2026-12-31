import assert from "node:assert/strict";
import { test } from "node:test";
import { selectByJudge, type TeamState } from "../src/team/team.ts";
import { call, calls, say, scriptedModels } from "./support.ts";

const choice = { provider: "faux", modelId: "faux-1", thinking: "off" } as const;
const candidates: Parameters<typeof selectByJudge>[3] = ["e1", "e2"].map((id, index) => ({ id, by: `u${index + 1}`, stage: 0, kind: "result", text: `Synthetic fixture ${index + 1}.`, refs: [], informed_by: [], status: "done" }));
const state: TeamState = { origin: "selection-fixture", topology: "diverge", kind: "work", question: "Exercise the selection receipt boundary", stages: [], board: candidates, next: 3, pool: { toolCalls: 200, deadline: Date.now() + 600000 }, round: 1, roundStart: 0, rounds: [] };

test("technical absence of an independent judge or verdict cannot become a no-winner selection", async () => {
  const models = scriptedModels(() => say("Synthetic reply without a verdict receipt."));
  await assert.rejects(selectByJudge(models, { ...choice, modelId: "not-installed" }, state, candidates), /no selection was recorded/);
  await assert.rejects(selectByJudge(models, choice, state, candidates), /no selection was recorded/);
});

test("an explicit recorded no-winner judgment remains a valid selection", async () => {
  const models = scriptedModels(() => call("record_ranking", { ranking: [], winner: null, reasons: "Explicit synthetic no-winner verdict." }));
  const selected = await selectByJudge(models, choice, state, candidates);
  assert.equal(selected.winner, undefined);
  assert.equal(selected.entry, "");
  assert.match(selected.reasons, /Explicit synthetic no-winner verdict/);
});

test("independent selection honors selected effort and cancels its actual model request", async () => {
  const models = scriptedModels(() => say("Unused fixture."));
  const controller = new AbortController();
  let optionsSeen: { signal?: AbortSignal; reasoning?: string } | undefined;
  models.completeSimple = async (_model, _request, options) => {
    optionsSeen = options;
    return await new Promise((resolve, reject) => {
      if (options?.signal) options.signal.addEventListener("abort", () => reject(new Error("Synthetic selection request aborted")), { once: true });
      else resolve(call("record_ranking", { ranking: [], winner: null, reasons: "A missing signal left the fixture running." }));
    });
  };
  const selected = selectByJudge(models, { ...choice, thinking: "high" }, state, candidates, controller.signal);
  controller.abort();
  await assert.rejects(selected, error => error === controller.signal.reason);
  assert.equal(optionsSeen?.signal?.aborted, true);
  assert.equal(optionsSeen?.reasoning, "high");
});

test("long independent evidence has an exact private reader and never becomes a verdict from an unread preview", async () => {
  const long = { ...candidates[0]!, text: '# Opening\n' + 'Synthetic neutral source.\n'.repeat(7500) + '# Late evidence\nLATE-JUDGE-SOURCE\n' };
  const original = long.text;
  const models = scriptedModels(() => say("Unused fixture."));
  let round = 0;
  models.completeSimple = async (_model, request) => {
    round++;
    const verdict = () => call("record_ranking", { ranking: [{ entry: long.id, rank: 1, supported: "Recovered exact late source.", problems: "" }], winner: long.id, reasons: "Recorded after exact source recovery." });
    if (round === 1) {
      assert.ok(request.tools?.some(tool => tool.name === "record_disagreements"));
      assert.ok(!request.tools?.some(tool => tool.name === "record_ranking"));
      assert.ok(JSON.stringify(request.messages).length < 40000, "the index remains bounded");
      return call("record_disagreements", { points: [{ question: "What does the late evidence establish?", entries: [long.id, candidates[1]!.id], sources: [long.id] }] });
    }
    const last = request.messages.at(-1)!;
    assert.equal(last.role, "toolResult");
    if (round === 2) return verdict();
    if (round === 3) {
      assert.ok(last.role === "toolResult" && last.isError, "a verdict cannot precede the original reads");
      return call("read_team_evidence", { entry: "e-private", keyword: "PRIVATE-SOURCE" });
    }
    if (round === 4) {
      assert.ok(last.role === "toolResult" && last.isError, "a reader cannot cross the protected evidence set");
      return calls(["read_team_evidence", { entry: candidates[1]!.id }], ["read_team_evidence", { entry: long.id, keyword: "LATE-JUDGE-SOURCE", context: 0 }]);
    }
    assert.match(JSON.stringify(last), /LATE-JUDGE-SOURCE/);
    return verdict();
  };
  const selected = await selectByJudge(models, choice, { ...state, board: [long, candidates[1]!] }, [long, candidates[1]!]);
  assert.equal(round, 5);
  assert.equal(selected.entry, long.id);
  assert.equal(selected.disagreements?.[0]?.question, "What does the late evidence establish?");
  assert.deepEqual(selected.reads?.map(read => read.source), [candidates[1]!.id, long.id]);
  assert.equal(long.text, original);
});

test("a recorded inconclusive inquiry preserves its limitation and has no winner", async () => {
  const models = scriptedModels(() => call("record_inconclusive", { reason: "Synthetic evidence is insufficient for a grounded ranking." }), { reviewsTeams: true });
  const selected = await selectByJudge(models, choice, state, candidates);
  assert.equal(selected.outcome, "inconclusive");
  assert.equal(selected.winner, undefined);
  assert.match(selected.reasons, /insufficient/);
});

test("the full valid structured selection reasons survive the existing owner without a hidden 6000-character cut", async () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ ...candidates[0]!, id: `e${i + 1}`, by: `u${i + 1}`, text: `Synthetic fixture ${i + 1}.` }));
  const ranking = many.map((item, i) => ({ entry: item.id, rank: i + 1, supported: 'S'.repeat(790), problems: 'P'.repeat(790) }));
  const reasons = 'R'.repeat(1950);
  const models = scriptedModels(() => call("record_ranking", { ranking, winner: many[0]!.id, reasons }));
  const selected = await selectByJudge(models, choice, { ...state, board: many }, many);
  assert.equal(selected.reasons, `${reasons}\nRanking: ${JSON.stringify(ranking)}`);
});

test("the private judge receives host stage facts beside unchanged exploration and later review originals", async () => {
  const first = { ...candidates[0]!, text: "Synthetic exploration original: peers were not available at this stage." };
  const review = { ...candidates[1]!, id: "e3", stage: 1, kind: "review" as const, text: "Synthetic later review original.", informed_by: [first.id] };
  const staged: TeamState = { ...state, board: [first, candidates[1]!, review], stages: [
    { name: "explore", mode: "work", specs: [], members: ["u1", "u2"], grants: {}, sent: [], budget: 50, settled: true },
    { name: "review", mode: "review", specs: [], members: ["u1", "u2"], grants: { u2: [first.id] }, sent: ["u2"], budget: 0, settled: true },
  ] };
  const models = scriptedModels(() => say("Unused fixture."));
  models.completeSimple = async (_model, request) => {
    const text = JSON.stringify(request.messages);
    assert.match(text, /Host stage facts/);
    assert.match(text, /stage_name[^\n]*explore/);
    assert.match(text, /stage_name[^\n]*review/);
    assert.ok(text.includes(first.text) && text.includes(review.text));
    return call("record_inconclusive", { reason: "This fixture verifies source-role transport only, not a professional verdict." });
  };
  const selected = await selectByJudge(models, choice, staged, [first, candidates[1]!]);
  assert.equal(selected.outcome, "inconclusive");
  assert.match(selected.reasons, /source-role transport/);
});
