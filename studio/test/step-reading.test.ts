// A step reads as what it did and what it was about, never ids or JSON (platform design §143). Arguments come from real
// recorded calls on the QA data.
import assert from "node:assert/strict";
import { test } from "node:test";
import { shortReading, stepAbout, stepFailure } from "../web/src/chat/stepReading.ts";

test("readable fields say what a step was about", () => {
  assert.equal(stepAbout({ title: "成交量突然放大后会不会涨，扣除手续费还赚钱吗？", objective: "用模拟数据检验", dataset: "data-847faa311b2f7cd09346" }), "“成交量突然放大后会不会涨，扣除手续费还赚钱吗？”");
  assert.equal(stepAbout({ state: "completed", limit: 20, query: "反转", kind: "research" }), "for “反转”");
  assert.equal(stepAbout({ candidate: { name: "2倍放量每日最多4只", expression: "$volume / Mean(Ref($volume,1),20)" }, candidate_ref: "art-a9e916f51358546c07d63251" }), "“2倍放量每日最多4只” ($volume / Mean(Ref($volume,1),20))");
  assert.equal(stepAbout({ url: "https://quote.eastmoney.com/sz000651.html", question: "Find Gree Electric's latest dated share price" }), "“Find Gree Electric's latest dated share price”");
  assert.equal(stepAbout({ path: "notes/rule2-blocked-attempts.md", content: "# x" }), "notes/rule2-blocked-attempts.md");
  assert.equal(stepAbout({ dataset: "data-7df086a0fb6a64a5d3c6", start: "2023-01-03", end: "2026-10-16" }), "2023-01-03 to 2026-10-16");
});

test("a call of ids alone says nothing rather than showing them", () => {
  assert.equal(stepAbout({ artifact_id: "art-0e8867ea0f399b1818dfed21", limit: 20, section: "/factors/summary" }), undefined);
  assert.equal(stepAbout({ unit: "u1", section: "answer" }), undefined);
  assert.equal(stepAbout({ study_id: "study-2c07b0b4b3fcbb55f25d" }), undefined);
  assert.equal(stepAbout(null), undefined);
});

test("a failure gives its reason, without the platform's markup", () => {
  assert.equal(stepFailure("\n  The dataset has no rows in that period.\nDetails: …"), "The dataset has no rows in that period.");
  assert.equal(stepFailure("<harness>\n[error] sealed_evidence: Final evaluation is not search feedback\n</harness>"), "Sealed evidence: Final evaluation is not search feedback");
  assert.equal(stepFailure("<harness>\n[error] asset_missing: quant-rule-comparison-protocol\n</harness>"), "Asset missing: quant-rule-comparison-protocol");
  assert.equal(stepFailure(""), undefined);
});

test("ids an agent wrote into its text read as the kind of thing they name", () => {
  assert.equal(stepAbout({ unit: "u7", message: "请先读取 proposal-8e41aa834d03f74456a0 的实际独立评审意见" }), "“请先读取 ‹proposal› 的实际独立评审意见”");
  assert.equal(stepAbout({ title: "Check art-0e8867ea0f399b1818dfed21 against study-2c07b0b4b3fcbb55f25d" }), "“Check ‹record› against ‹study›”");
});

test("what a finished piece of work left short reads as one line and its steps, ids read as their kind", () => {
  assert.equal(shortReading([]), undefined);
  const one = shortReading([{ title: "Compare fills with art-0123456789ab", status: "partial", delivery: { summary: "Used  the\nprevious fills." } }])!;
  assert.equal(one.line, "One step of its plan was not finished");
  assert.deepEqual(one.items, [{ title: "Compare fills with ‹record›", state: "Partly done", said: "Used the previous fills." }]);
  const two = shortReading([{ title: "Audit", status: "partial", delivery: null }, { title: "Replay", status: "blocked" }])!;
  assert.equal(two.line, "2 steps of its plan were not finished");
  assert.deepEqual(two.items.map((item) => [item.state, item.said]), [["Partly done", undefined], ["Blocked", undefined]]);
});

test("a connected source's step says what it was asked and about what, never its ids", () => {
  assert.equal(stepAbout({ connector: "mcp-tonghuashun-financial-data-meta", tool: "get_meta_tickers_search", arguments: { q: "贵州茅台", asset_type: "a-share", limit: 1 } }), "meta tickers search · “贵州茅台”");
  assert.equal(stepAbout({ connector: "mcp-tonghuashun-financial-data-a-share", tool: "get_a_share_financials_income_statements", arguments: { thscode: "600519.SH", periods: 4 } }), "a share financials income statements · “600519.SH”");
  assert.equal(stepAbout({ connector: "mcp-tonghuashun-financial-data-a-share" }), "tonghuashun financial data a share");
});
