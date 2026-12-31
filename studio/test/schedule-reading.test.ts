import assert from "node:assert/strict";
import { test } from "node:test";
import { controlledSchedule, draftTiming, localDateTime, mergeSchedule, runReading, savedSchedule, scheduleDate, scheduleDraft, scheduleWrite, startDraft, timingText, type Schedule, type ScheduleRun, type Timing } from "../web/src/pages/scheduleReading.ts";
const schedule = (value: Partial<Schedule> = {}): Schedule => ({ id: "s-exact", generation: 1, name: "Review the supplied note", kind: "request", request: "Summarize the note and its missing evidence.", timing: { kind: "manual" }, state: "active", wallMinutes: 60, next: null, runs: [], ...value });
const run = (outcome: ScheduleRun["outcome"], n = 1): ScheduleRun => ({ n, due: "2026-10-26T08:30:00Z", outcome });

test("schedule dates use the named zone and the page's language (English here), not the browser's own locale", () => {
  const at = Date.UTC(2026, 9, 26, 8, 30);
  assert.match(scheduleDate(at, "Asia/Shanghai"), /Oct 26.*16:30/);
  assert.match(scheduleDate(at, "UTC"), /Oct 26.*08:30/);
  assert.match(scheduleDate(at, "UTC"), /2026/);
  assert.notEqual(scheduleDate(at, "UTC"), scheduleDate(Date.UTC(2025, 9, 26, 8, 30), "UTC"));
  assert.notEqual(scheduleDate(at, "UTC"), scheduleDate(at, "America/New_York"));
  assert.equal(scheduleDate("invalid", "UTC"), "Time unavailable");
  assert.equal(scheduleDate(at, "not/a-zone"), "Time zone unavailable");
  assert.equal(timingText({ kind: "cron", expr: "5 9 * * 1-5", zone: "America/New_York" }), "Weekdays at 09:05 (America/New_York)");
});

test("editing retains every supported timing, including exact one-time milliseconds and custom cron", () => {
  const timings: Timing[] = [ { kind: "manual" }, { kind: "once", at: 1793010000123 }, { kind: "every", minutes: 75 }, { kind: "cron", expr: "30 16 * * 1-5", zone: "Asia/Shanghai" }, { kind: "cron", expr: "15 9 * * *", zone: "America/New_York" }, { kind: "cron", expr: "0 9,15 * * 1,3,5", zone: "Europe/London" } ];
  for (const timing of timings) {
    const original = schedule({ timing, agent: "agent-exact", project: "project-exact", wallMinutes: 7.5 });
    const draft = scheduleDraft(original, "UTC"), saved = scheduleWrite(draft, original);
    assert.deepEqual(saved.timing, timing);
    assert.equal(saved.agent, original.agent); assert.equal(saved.project, original.project);
    assert.equal(saved.wall_minutes, 7.5); assert.equal(draft.baseGeneration, original.generation);
  }
});

test("invalid clock inputs fail without rewriting a draft or silently choosing another zone", () => {
  const base = scheduleDraft(undefined, "Asia/Shanghai"), before = structuredClone(base);
  assert.throws(() => draftTiming({ ...base, zone: "unknown-zone" }), /valid time zone/);
  assert.throws(() => draftTiming({ ...base, time: "25:70" }), /valid time/);
  for (const minutes of ["", "0", "4", "5.5", "44641", "NaN"]) assert.throws(() => draftTiming({ ...base, cadence: "every", minutes }), /interval/);
  assert.throws(() => draftTiming({ ...base, cadence: "once", once: "2026-02-31T10:00" }, undefined, 0), /valid future date/);
  assert.deepEqual(base, before);
  assert.equal(localDateTime(Number.NaN), "");
});

test("save acknowledgements bind to the exact schedule, timing, content, context and run limit", () => {
  const original = schedule(), input = scheduleWrite({ ...scheduleDraft(original, "UTC"), name: "Updated review", zone: "UTC", cadence: "daily", time: "09:30", wallMinutes: "5" }, original);
  const accepted = schedule({ ...input, wallMinutes: input.wall_minutes!, generation: 2, timing: { zone: "UTC", expr: "30 9 * * *", kind: "cron" } });
  assert.equal(savedSchedule(accepted, input, original.id).id, original.id);
  for (const changed of [{ id: "another" }, { wallMinutes: 60 }, { request: "Another request" }, { timing: { kind: "manual" } }, { runs: null }]) assert.throws(() => savedSchedule({ ...accepted, ...changed }, input, original.id));
  assert.throws(() => savedSchedule({ ok: true }, input));
});

test("run-now resumes a paused schedule but its receipt is never a completion record", () => {
  const before = schedule({ state: "paused" });
  const queued = schedule({ generation: 2, state: "active", next: "2026-10-26T08:30:00Z" });
  assert.equal(controlledSchedule(queued, before, "run").runs.length, 0);
  assert.throws(() => controlledSchedule({ ...queued, next: null }, before, "run"), /queued or new run/);
  assert.equal(controlledSchedule({ ...queued, next: null, runs: [run("done")] }, before, "run").runs.length, 1);
  assert.throws(() => controlledSchedule({ ...queued, id: "other" }, before, "run"));
  assert.throws(() => controlledSchedule({ ...queued, generation: 1 }, before, "resume"));
  assert.throws(() => controlledSchedule(queued, before, "pause"));
});

test("same/newer-generation reads keep their later run record and unrelated schedules", () => {
  const before = schedule({ generation: 3 }), fresh = schedule({ generation: 4, runs: [run("done")] }), receipt = schedule({ generation: 4, runs: [] }), other = schedule({ id: "s-other" });
  assert.deepEqual(mergeSchedule([fresh, other], receipt), [fresh, other]);
  assert.deepEqual(mergeSchedule([before, other], receipt), [receipt, other]);
  assert.deepEqual(mergeSchedule([other], receipt), [other, receipt]);
});

test("finished, waiting, skipped and limited runs retain different meanings without claiming validated success", () => {
  assert.equal(runReading(run("done")).label, "Done");
  assert.equal(runReading(run("done")).tone, "quiet");
  assert.notEqual(runReading(run("waits")).label, runReading(run("done")).label);
  assert.notEqual(runReading(run("stopped_wall")).label, runReading(run("failed")).label);
  for (const outcome of ["done", "failed", "waits", "skipped", "stopped_wall", "stopped_tokens"] as const) assert.notEqual(runReading(run(outcome)).tone, "good");
});

test("a weekly time reads as its weekday, and the two starts fill a form that saves as they say (§156)", () => {
  assert.equal(timingText({ kind: "cron", expr: "0 9 * * 1", zone: "Asia/Shanghai" }), "Mondays at 09:00 (Asia/Shanghai)");
  assert.equal(timingText({ kind: "cron", expr: "30 8 * * 0", zone: "UTC" }), "Sundays at 08:30 (UTC)");
  assert.equal(timingText({ kind: "cron", expr: "0 9 * * 1,3", zone: "UTC" }), "Custom timing · 0 9 * * 1,3 (UTC)");
  const refresh = scheduleWrite(startDraft("refresh", "Asia/Shanghai", "data-1"));
  assert.deepEqual([refresh.kind, refresh.dataset, refresh.timing], ["refresh", "data-1", { kind: "cron", expr: "30 16 * * 1-5", zone: "Asia/Shanghai" }]);
  const review = scheduleWrite(startDraft("review", "Asia/Shanghai"));
  assert.equal(review.kind, "request");
  assert.deepEqual(review.timing, { kind: "cron", expr: "0 9 * * 1", zone: "Asia/Shanghai" });
  assert.equal(review.wall_minutes, 30);
  assert.match(review.request!, /adopted strategies/);
});

test("an every-week schedule reads back into the form as the day and time it was saved with", () => {
  const draft = { ...scheduleDraft(undefined, "UTC"), name: "Weekly", request: "Check.", cadence: "weekly" as const, weekday: "5", time: "07:45" };
  const timing = draftTiming(draft);
  assert.deepEqual(timing, { kind: "cron", expr: "45 7 * * 5", zone: "UTC" });
  const saved = { id: "s", generation: 1, name: "Weekly", kind: "request", request: "Check.", timing, state: "active", wallMinutes: 30, next: null, runs: [] } satisfies Schedule;
  assert.deepEqual([scheduleDraft(saved, "UTC").cadence, scheduleDraft(saved, "UTC").weekday, scheduleDraft(saved, "UTC").time], ["weekly", "5", "07:45"]);
  assert.equal(scheduleDraft({ ...saved, timing: { kind: "cron", expr: "0 9 * * 7", zone: "UTC" } }, "UTC").weekday, "0");
  assert.throws(() => draftTiming({ ...draft, weekday: "9" }), /day of the week/);
});
