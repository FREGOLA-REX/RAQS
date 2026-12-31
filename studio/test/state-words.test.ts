// One word for each state (platform design §140): readers take generic states from ui/states.ts, and the retired
// spellings do not come back.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { collaborationStatus } from "../web/src/chat/collaboration.ts";
import { runReading, type ScheduleRun } from "../web/src/pages/scheduleReading.ts";
import { endedMark, MARK, NEEDS } from "../web/src/ui/states.ts";

const run = (outcome: ScheduleRun["outcome"]): ScheduleRun => ({ n: 1, due: "2026-10-29T09:00:00Z", outcome });

test("schedule runs, collaboration and ended work use the shared words", () => {
  assert.equal(runReading(run("running")).label, MARK.working.label);
  assert.equal(runReading(run("done")).label, MARK.done.label);
  assert.equal(runReading(run("waits")).label, NEEDS.answer);
  assert.equal(runReading(run("failed")).label, MARK.failed.label);
  for (const status of ["failed", "timed_out", "discarded", "stopped", "blocked"]) assert.equal(collaborationStatus(status), endedMark(status)!.label);
  assert.equal(collaborationStatus("running"), undefined);
});

test("done and stopped are quiet; only failures are bad", () => {
  assert.equal(MARK.done.tone, "quiet");
  assert.equal(MARK.stopped.tone, "quiet");
  assert.equal(endedMark("discarded")!.label, "Taken back");
  assert.equal(endedMark("failed")!.tone, "bad");
  assert.equal(endedMark("timed_out")!.tone, "bad");
});

/** Every source file of the web client. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

test("the retired spellings of a state do not return", () => {
  const retired = [
    /["'>`]Waiting for you["'<`]/,
    /["'>`]Waiting for your decision["'<`]/,
    /["'>`]Needs your input["'<`]/,
    /label: "In progress"/,
    /\["Running", /,
    /New version waiting for you|is waiting for you"|· waiting for your decision|; waiting for your decision/,
  ];
  const root = new URL("../web/src", import.meta.url).pathname;
  const found = sources(root).flatMap((path) => {
    const text = readFileSync(path, "utf8");
    return retired.filter((pattern) => pattern.test(text)).map((pattern) => `${path.slice(root.length + 1)}: ${pattern}`);
  });
  assert.deepEqual(found, []);
});

test("a settled question says who answered it", async () => {
  const { settledQuestion } = await import("../web/src/chat/collaboration.ts");
  const user = settledQuestion({ question: "Which universe?", choice: "CSI 300", by: "user", at: 1 });
  assert.deepEqual(user, { lead: "You answered", question: "Which universe?", choice: "CSI 300" });
  const platform = settledQuestion({ question: "Which universe?", choice: "CSI 300", by: "platform", at: 1, because: "waited", why: "the recommended default" });
  assert.equal(platform?.lead, "Decided for you after the question waited");
  assert.equal(platform?.note, " (the recommended default). Tell the assistant if you want otherwise.");
  assert.equal(settledQuestion({ question: "Gap", choice: "", by: "platform", at: 1, because: "background" }), undefined);
  assert.equal(settledQuestion(null), undefined);
});
