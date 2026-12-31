import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTimeline, group, items, turnEntryIds, type Entry } from "../web/src/chat/model.ts";
import { holdingPeriod, referenceCurveName, referenceReading, sellTaxLabel } from "../web/src/ui/names.ts";

test("host build confirmations are notices with their original text, while authored user input remains editable user input", () => {
  const feedback = "Please revise the draft: preserve source citations and distinguish unverified assumptions.";
  const entries: Entry[] = [
    { id: 1, kind: "raqs.user", data: { text: "Build a read-only reviewer" }, model: [{ role: "user", content: "Build a read-only reviewer" }] },
    { id: 2, kind: "raqs.forge-event", data: { event: "changes" }, model: [{ role: "user", content: feedback }] },
    { id: 3, kind: "raqs.forge-event", data: { event: "publish" }, model: [{ role: "user", content: "Published the reviewer." }] },
    { id: 4, kind: "raqs.forge-event", data: { event: "future-event" }, model: [{ role: "user", content: "A later host confirmation." }] },
  ];
  const shown = items({ ...emptyTimeline, entries }).items;
  assert.deepEqual(shown.filter((item) => item.kind === "user").map((item) => item.id), [1]);
  assert.deepEqual(shown[1], { kind: "notice", id: 2, text: "Agent Builder · Changes requested", detail: feedback });
  assert.equal(shown[2]?.kind, "notice");
  assert.equal(shown[3]?.kind, "notice");
  assert.equal(shown[3]?.kind === "notice" && shown[3].detail, "A later host confirmation.");
  assert.deepEqual(entries[1]!.model, [{ role: "user", content: feedback }], "the display projection does not rewrite execution history");
});

test("sell tax labels keep date-based taxation distinct from zero and unknown fixed rates", () => {
  const dateBased = sellTaxLabel("a_share", 0);
  assert.match(dateBased, /trade date/);
  assert.doesNotMatch(dateBased, /no sell tax/i);
  assert.match(sellTaxLabel("flat", 5), /5 bps/);
  assert.equal(sellTaxLabel("flat", 0), "No sell tax");
  assert.match(sellTaxLabel(undefined, undefined), /not specified/);
  assert.match(sellTaxLabel("unknown-model", 0), /not specified/);
  assert.match(sellTaxLabel("flat", Number.NaN), /not specified/);
});

test("reference labels preserve the recorded distinction between a universe, a named benchmark and descriptive returns", () => {
  assert.equal(referenceReading("universe_benchmark").label, "Against universe");
  assert.equal(referenceReading("explicit_benchmark").label, "Against benchmark");
  const descriptive = referenceReading("reference_only");
  assert.equal(descriptive.label, "Against recorded reference");
  assert.match(descriptive.qualification, /not established/);
  assert.match(referenceReading("unavailable").qualification, /data is unavailable/);
  assert.match(referenceReading(undefined).qualification, /not recorded/);
  assert.doesNotMatch(referenceReading(undefined).qualification, /not established/, "missing metadata is not evidence that the original run lacked a basis");
  assert.equal(referenceCurveName("SIM0000", "reference_only"), "Recorded reference (SIM0000)");
  assert.equal(referenceCurveName(null), "Recorded reference");
  assert.equal(referenceCurveName(null, "universe_benchmark"), "Equal-weight universe");
  assert.equal(referenceCurveName("SH000016", "explicit_benchmark"), "Benchmark (SH000016)");
});

test("long holding durations remain numbers before period labels are applied", () => {
  assert.equal(holdingPeriod(1234.56, (value) => `${value} trading days`), "1234.6 trading days");
  assert.equal(holdingPeriod(0, (value) => `${value} bars`), "0 bars");
  assert.equal(holdingPeriod(null, String), "—");
  assert.equal(holdingPeriod(Infinity, String), "—");
});

test("Locate keeps late parallel receipts with their caller across a newer user turn", () => {
  const entries: Entry[] = [
    { id: 10, kind: "raqs.user", data: { text: "Review the existing evidence" } },
    { id: 14, kind: "pi.message", model: [{ role: "assistant", content: [{ type: "toolCall", id: "start-a", name: "work_start", arguments: {} }, { type: "toolCall", id: "start-b", name: "work_start", arguments: {} }] }] },
    { id: 40, kind: "pi.message", model: [{ role: "toolResult", toolCallId: "start-a", toolName: "work_start", content: [] }] },
    { id: 50, kind: "raqs.user", data: { text: "A separate question" } },
    { id: 54, kind: "pi.message", model: [{ role: "assistant", content: [{ type: "text", text: "Answering the new question" }] }] },
    { id: 60, kind: "pi.message", model: [{ role: "toolResult", toolCallId: "start-b", toolName: "work_start", content: [] }] },
  ];
  const before = structuredClone(entries);
  const shown = items({ ...emptyTimeline, entries });
  assert.deepEqual(turnEntryIds(group(shown.items), entries, shown.results), [[10, 14, 40, 60], [50, 54]]);
  assert.deepEqual(entries, before, "the visible location index never changes stored messages");
});

test("Locate excludes omitted tool receipts and uses the same replacement receipt as the visible process", () => {
  const entries: Entry[] = [
    { id: 1, kind: "raqs.user", data: { text: "Read the source" } },
    { id: 2, kind: "pi.message", model: [{ role: "assistant", content: [{ type: "toolCall", id: "read", name: "artifact_read", arguments: {} }] }] },
    { id: 3, kind: "pi.message", model: [{ role: "toolResult", toolCallId: "read", toolName: "artifact_read", content: [] }] },
    { id: 4, kind: "pi.message", model: [{ role: "toolResult", toolCallId: "read", toolName: "artifact_read", content: [] }] },
    { id: 5, kind: "pi.edit", edits: [{ target: 4, action: "omit" }] },
  ];
  const shown = items({ ...emptyTimeline, entries });
  assert.deepEqual(turnEntryIds(group(shown.items), entries, shown.results), [[1, 2, 3]]);
});

test("internal continuation reminders stay recorded without becoming user messages or visible notices", () => {
  const entries: Entry[] = [
    { id: 1, kind: "raqs.user", data: { text: "Compare the weightings" }, model: [{ role: "user", content: "Compare the weightings" }] },
    { id: 2, kind: "raqs.turn-guard", data: { root: "1/a" }, model: [{ role: "user", content: "[The platform's turn guard, not the user or the coordinating agent: you said what you would do next…] Do it now." }] },
    { id: 3, kind: "pi.assistant", model: [{ role: "assistant", content: [{type:"text",text:"The comparison is ready."}] }] },
  ];
  const shown = items({ ...emptyTimeline, entries }).items;
  assert.deepEqual(shown.map((item) => item.kind), ["user", "assistant"]);
  assert.equal(entries[1]!.kind,"raqs.turn-guard");
  assert.equal(entries[1]!.model?.[0]?.role,"user","the host's original execution input remains intact");
});
