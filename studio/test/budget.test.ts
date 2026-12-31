// Engine results within the context budget pass unchanged; larger ones keep their structure and handles.

import assert from "node:assert/strict";
import { test } from "node:test";
import { compactText, fitResult, readText } from "../src/agent/budget.ts";
import type { JsonValue } from "../src/engine/client.ts";
import { present } from "../src/agent/engine-tools.ts";

test("a result within budget is unchanged", () => {
  const value = { artifact_id: "art-1", metrics: { ic: 0.03 } };
  assert.deepEqual(fitResult(value), { text: JSON.stringify(value), trimmed: false, chars: JSON.stringify(value).length });
});

test("wide scalar maps and escaped names remain valid bounded JSON with their recovery identity", () => {
  for (const budget of [800, 2000, 8000]) {
    const fields = Object.fromEntries(Array.from({ length: 4000 }, (_, index) => [`field-${index}-\"\\\n`, index]));
    const value = { ...fields, artifact_id: "art-original", evidence_ref: "art-original" };
    const fitted = fitResult(value, budget);
    assert.ok(fitted.trimmed && fitted.text.length <= budget);
    const shown = JSON.parse(fitted.text);
    assert.equal(shown.artifact_id, "art-original");
    assert.equal(shown.evidence_ref, "art-original");
    assert.match(shown._shortened, /artifact_read/);
    assert.ok(Object.keys(shown).length < Object.keys(value).length);
  }
  const escaped = fitResult({ artifact_id: "art-escaped", text: '"\\\n'.repeat(12000) }, 800);
  assert.ok(escaped.text.length <= 800);
  assert.equal(JSON.parse(escaped.text).artifact_id, "art-escaped");
});

test("long original text is discoverable by headings and reconstructs exactly through bounded escaped pages", () => {
  const original = '# Opening\n' + 'quoted "\\\n'.repeat(9000) + '# Risk limits\nA decisive late passage.\n';
  const preview = compactText(original, 'owner_read id=source', 4000);
  assert.ok(preview.length <= 4000);
  assert.match(preview, /Risk limits/);
  assert.match(preview, /owner_read id=source/);
  assert.ok(!preview.includes('A decisive late passage.'));
  assert.equal(compactText('short', 'owner_read'), 'short');
  let offset = 0, rebuilt = '', pages = 0;
  for (;;) {
    const page = readText(original, { offset }, { source: 'unchanged' }, 800);
    assert.ok(JSON.stringify(page).length <= 800);
    rebuilt += String(page.text); pages++;
    if (page.next_offset === null) break;
    assert.ok(Number(page.next_offset) > offset);
    offset = Number(page.next_offset);
  }
  assert.ok(pages > 100);
  assert.equal(rebuilt, original);
  const found = readText(original, { keyword: 'decisive late' }, {}, 800);
  assert.equal(found.total_matches, 1);
  assert.ok(JSON.stringify(found).includes('A decisive late passage.'));
});

test("line ranges and keyword cursors retain decisive hits on wide lines and overlapping matches", () => {
  assert.equal(readText('one\ntwo\nthree\nfour', { from_line: 2, to_line: 3 }).text, 'two\nthree\n');
  const text = Array.from({ length: 20 }, (_, index) => `${'x'.repeat(3000)}needle-${index}${'y'.repeat(3000)}\n`).join('');
  let offset = 0, matched = 0;
  for (;;) {
    const found = readText(text, { keyword: 'needle', context: 2, offset }, {}, 800);
    assert.equal(found.total_matches, 20);
    assert.ok(JSON.stringify(found).length <= 800);
    for (const hit of found.hits as Record<string, unknown>[]) {
      assert.ok(String(hit.text).includes('needle'));
      assert.equal(hit.context_cropped, true);
      assert.equal(hit.text, text.slice(Number(hit.text_offset), Number(hit.end_offset)));
      matched += Number(hit.match_count);
    }
    if (found.next_offset === null) break;
    assert.ok(Number(found.next_offset) > offset);
    offset = Number(found.next_offset);
  }
  assert.equal(matched, 20);
  const overlap = readText('aaaa', { keyword: 'aa' });
  assert.equal(overlap.total_matches, 3);
  assert.equal((overlap.hits as Record<string, unknown>[])[0]!.match_count, 3);
  assert.equal(overlap.next_offset, null);
  assert.throws(() => readText(text, { keyword: 'needle', from_line: 2 }), /Choose/);
  assert.throws(() => readText(text, { from_line: 3, to_line: 2 }), /increasing/);
  assert.throws(() => readText(text, { limit: 20001 }), /between 1 and 20000/);
});

test("a large result keeps scalars, handles and counts, names how to read the rest, and fits the budget", () => {
  const rows = Array.from({ length: 2000 }, (_, index) => ({ date: `2022-01-${index}`, value: index * 1.5, note: "x".repeat(40) }));
  const value = { artifact_id: "art-123", evidence_ref: "art-123", metrics: { sharpe: 1.2, net_return: 0.05 }, rows, text: "y".repeat(30000) };
  const fitted = fitResult(value, 8000);
  assert.ok(fitted.trimmed && fitted.text.length <= 8000 && fitted.chars > 100_000);
  const shown = JSON.parse(fitted.text);
  assert.equal(shown.artifact_id, "art-123");
  assert.deepEqual(shown.metrics, { sharpe: 1.2, net_return: 0.05 });
  assert.match(shown._shortened, /artifact_read \(artifact_id art-123/);
  assert.ok(shown.rows.some((row: unknown) => typeof row === "string" && /items omitted/.test(row)));
  assert.equal(shown.rows[0].date, "2022-01-0");
  assert.match(shown.text, /…\[\+\d+ chars\]$/);
});

test("a result without handles points to the tool's own paging", () => {
  const fitted = fitResult({ items: Array.from({ length: 5000 }, (_, index) => index) }, 2000);
  assert.ok(fitted.text.length <= 2000);
  assert.match(JSON.parse(fitted.text)._shortened, /paging or section arguments/);
});

test("the largest parts give way first: short decisive fields stay whole beside bulk", () => {
  // As workspace_overview was: a study's findings next to price-adjustment factors for every stock.
  const adjustments = Object.fromEntries(Array.from({ length: 79 }, (_, index) => [`SH6000${String(index).padStart(2, "0")}`, Array.from({ length: 40 }, (_, day) => ({ date: `2024-01-${day}`, factor: 1 + day / 1000 }))]));
  const value = { studies: [{ id: "study-1", answer: { report: { findings: ["Reversal beat momentum after costs in 4 of 6 blocks."], limitations: ["Membership is sampled monthly."] } } }], datasets: [{ id: "data-1", source: { adjustment_factors: adjustments } }], features: [], options: {}, kept: [1, 2] };
  const fitted = fitResult(value as unknown as JsonValue, 8000);
  const shown = JSON.parse(fitted.text);
  assert.ok(fitted.trimmed && fitted.text.length <= 8000);
  assert.deepEqual(shown.studies, value.studies, "the findings and limitations are whole");
  assert.deepEqual([shown.features, shown.options, shown.kept], [[], {}, [1, 2]], "small fields, empty ones included, keep their value and type");
  const map = shown.datasets[0].source.adjustment_factors;
  assert.match(map["…"], /^\d+ more fields omitted \(SH6000\d+ … SH600078\)$/, "the map keyed by stock keeps its first keys and counts the rest");
  assert.ok(Object.keys(map).length > 2 && map.SH600000.some((day: { date?: string }) => day.date === "2024-01-0"), "each stock kept shows some of its own values");
  assert.match(shown._shortened, /largest parts are shortened first/);
});

test("a draft the user starts from its card keeps its whole result beside the model's shortened view", () => {
  const draft = { line: "line-1", request: { baseline: { candidate: { processing: [{ kind: "rank", features: [] }] } } }, notes: "n".repeat(30_000) };
  for (const capability of ["study.draft", "improvement.draft"]) {
    const details = present(capability, draft).details as Record<string, unknown>;
    assert.deepEqual(details.result, draft, capability);
    assert.ok(Number(details.shortened_from) > 30_000);
  }
  assert.equal((present("study.read", draft).details as Record<string, unknown>).result, undefined, "other results stay the model's view only");
});


test("a payload's shortening field cannot replace the host's actual projection notice", () => {
  const original = { artifact_id: "art-synthetic-metadata", _shortened: "Synthetic business data, not the host notice", rows: Array.from({ length: 3000 }, (_, index) => ({ index, text: "Synthetic original evidence ".repeat(10) })) };
  const before = JSON.stringify(original);
  const fitted = fitResult(original, 2000);
  const shown = JSON.parse(fitted.text);
  assert.equal(fitted.trimmed, true);
  assert.ok(fitted.text.length <= 2000);
  assert.match(shown._shortened, /^Shortened from/);
  assert.match(shown._shortened, /artifact_read/);
  assert.equal(shown.artifact_id, original.artifact_id);
  assert.equal(JSON.stringify(original), before, "the original payload remains unchanged under its owner");
});
