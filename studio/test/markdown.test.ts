import assert from "node:assert/strict";
import { test } from "node:test";
import { isEngineOwnedHandle, isOriginalEvidenceHandle, parseEngineEvidenceRef, parseRunId } from "../src/shared/references.ts";
import { extractHeadings, referenceTarget, renderMarkdown, workUpdateExcerpt } from "../web/src/chat/format.ts";

test("work overview excerpts preserve opening blocks and stop before clipped structured material", () => {
  const opening = "Evidence is exploratory. No market effect is established.\n\nCoverage: all original sections were read.";
  const table = "\n\n| Claim | Source |\n| --- | --- |\n| A partial claim | [Reference][A]";
  assert.equal(workUpdateExcerpt(opening + table), opening);
  assert.equal(workUpdateExcerpt("# Readiness\n\nA qualified finding.\n\nFurther details."), "# Readiness\n\nA qualified finding.");
  assert.equal(workUpdateExcerpt("```json\n{\"partial\":true"), "");
  assert.equal(workUpdateExcerpt("| Value |\n| --- |\n| Partial"), "");
  assert.equal(workUpdateExcerpt("Evidence handles:\n\n- One original\n- Another original\n\nMore details."), "Evidence handles:\n\n- One original\n- Another original");
});
import { parseResourceReference } from "../web/src/chat/resourceReference.ts";

test("evidence references preserve authored labels and exact row slices, without nested links", () => {
  const ref = "art-8fa3d63f6d5675561ed59310:/orders[8:16]";
  const target = `#evidence=${encodeURIComponent(ref)}`;
  const html = renderMarkdown(`[Earlier sells](${ref}); \`${ref}\`; [${ref}].`);
  assert.equal((html.match(/<a /g) ?? []).length, 3);
  assert.equal((html.match(new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length, 3);
  assert.ok(html.includes(`href="${target}">Earlier sells</a>`));
  assert.ok(html.includes("</a>]."), "citation punctuation survives");
  assert.ok(renderMarkdown("[Newer report](study-aa0356807fc561983c8b)").includes('href="/studies/study-aa0356807fc561983c8b">Newer report</a>'));
  const timing = "study-aa0356807fc561983c8b:/execution_record/attempts[0:2]";
  assert.ok(renderMarkdown(`[Timing](${timing})`).includes(`href="#evidence=${encodeURIComponent(timing)}">Timing</a>`));
  const manifest = "data-847faa311b2f7cd09346:sha256";
  assert.ok(renderMarkdown(`\`${manifest}\``).includes(`href="#evidence=${encodeURIComponent(manifest)}"`));
});

test("original source, code, fingerprints and untrusted HTML retain their boundaries", () => {
  const ref = "art-8fa3d63f6d5675561ed59310";
  const hash = "85cf67b18576d4da804b0d6fb8bec747606841c43a8eb4ebfc22dd32b6e85157";
  assert.ok(renderMarkdown(`input ${hash}`).includes(hash));
  assert.ok(!renderMarkdown(`\`read(${ref})\``).includes("<a "));
  assert.ok(!renderMarkdown(ref, true).includes("<a "));
  assert.ok(!renderMarkdown("<script>alert(1)</script> ![x](https://example.org/a.png)").includes("<script>"));
  assert.ok(!renderMarkdown("[x](javascript:alert(1))").includes('href="javascript:'));
});

test("an internal output-path wrapper around engine evidence keeps its exact reader and authored label", () => {
  const ref="art-c2affb7cb2c3415d31b6edaa";
  assert.equal(referenceTarget(`/artifacts/${ref}`),undefined,"a URL is not a bare evidence reference");
  assert.ok(renderMarkdown(`[Original comparison](/artifacts/${ref})`).includes(`href="#evidence=${ref}">Original comparison</a>`));
  const slice=`${ref}:/test/controls[1:2]`;
  assert.ok(renderMarkdown(`[Exact control](/artifacts/${encodeURIComponent(slice)})`).includes(`href="#evidence=${encodeURIComponent(slice)}">Exact control</a>`));
  assert.equal(referenceTarget(`/artifacts/${ref}-unrelated`),undefined);
  for(const href of[`https://example.org/artifacts/${ref}`,"/artifacts/output-recorded"])
    assert.ok(renderMarkdown(`[Original](${href})`).includes(`href="${href}"`));
  assert.ok(renderMarkdown(`\`/artifacts/${ref}\``).includes(`<code>/artifacts/${ref}</code>`));
  assert.ok(renderMarkdown(`[Original](/artifacts/${ref})`,true).includes(`href="/artifacts/${ref}"`));
});

test("records cited together are numbered in order of first citation, and a record cited again keeps its number", () => {
  const html = renderMarkdown("Sources: art-8fa3d63f6d5675561ed59310; art-1d709e55def52097363f965c:/daily[60:70]; art-8fa3d63f6d5675561ed59310 and study-aa0356807fc561983c8b.");
  assert.deepEqual([...html.matchAll(/>([^<]+)<\/a>/g)].map((match) => match[1]), ["evidence 1", "evidence 2", "evidence 1", "research report"]);
  assert.ok(renderMarkdown("Again: art-1d709e55def52097363f965c").includes(">evidence 1</a>"), "each text numbers from one");
});

test("document citations keep their immutable revision and every cited page span", () => {
  const id = "res-1234567890abcdef1234";
  const revision = "a".repeat(64);
  const reference = `${id}@${revision}:p3[10:32]+p4[0:8]`;
  const target = `#evidence=${encodeURIComponent(reference)}`;
  const html = renderMarkdown(`[Quoted passages](${reference}); \`${reference}\`.`);
  assert.equal((html.match(/<a /g) ?? []).length, 2);
  assert.ok(html.includes(`href="${target}">Quoted passages</a>`));
  assert.equal((html.match(new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length, 2);
  assert.ok(renderMarkdown(id).includes(`href="/resources/${id}"`));
  const original = renderMarkdown(reference, true);
  assert.ok(original.includes(reference));
  assert.ok(!original.includes("<a "), "source text is not rewritten into a different resource address");
});

test("document sections keep their identity, and invalid ranges cannot become a different link", () => {
  const id = "res-1234567890abcdef1234";
  const revision = "b".repeat(64);
  for (const section of ["n2", "f1", "p3"]) {
    const ref = `${id}@${revision}:${section}`;
    assert.ok(renderMarkdown(`\`${ref}\``).includes(`href="#evidence=${encodeURIComponent(ref)}"`));
  }
  assert.equal(parseResourceReference(`${id}@${revision}:n2`)?.section, "n2");
  for (const invalid of ["p0", "p2[20:20]", "p2[21:20]", "p2[0:9007199254740992]", "p2+p3", "n2[0:3]"]) {
    const ref = `${id}@${revision}:${invalid}`;
    assert.equal(parseResourceReference(ref), undefined);
    assert.ok(!renderMarkdown(ref).includes("<a "), `the malformed selection ${invalid} stays literal`);
  }
});

test("sentence periods stay outside bare evidence paths while explicit targets retain their literal path", () => {
  const ref = "art-4270975888cc1751f7540c8f:/metrics";
  const href = `#evidence=${encodeURIComponent(ref)}`;
  const prose = renderMarkdown(`Sources: ${ref}. Then ${ref}...`);
  assert.equal((prose.match(/<a /g) ?? []).length, 2);
  // A record cited again keeps its number.
  assert.ok(prose.includes(`href="${href}">evidence 1</a>.`));
  assert.ok(prose.includes(`href="${href}">evidence 1</a>...`));
  const dotted = `${ref}.json`;
  assert.ok(renderMarkdown(`${dotted}.`).includes(`href="#evidence=${encodeURIComponent(dotted)}">evidence 1</a>.`));
  for (const explicit of [`[Exact](${ref}.)`, `\`${ref}.\``]) assert.ok(renderMarkdown(explicit).includes(`href="#evidence=${encodeURIComponent(ref + ".")}"`));
  assert.ok(renderMarkdown(ref + ".", true).includes(ref + "."));
});

test("a web page's snapshot is cited as the web page it is", () => {
  const target = referenceTarget(`res-web-9b12f6f6e21e4a77@${"a".repeat(64)}:p1[5293:5320]`);
  assert.equal(target?.label, "web page");
  assert.match(target?.href ?? "", /^#evidence=/);
});

test("an authored retained workspace-output reference opens its Artifact rather than a sibling conversation", () => {
  const reference = "output-cb61f55420a57c4a";
  assert.equal(referenceTarget(reference)?.href, `/artifacts/${reference}`);
  assert.ok(renderMarkdown(`[Complete saved body](${reference})`).includes(`href="/artifacts/${reference}">Complete saved body</a>`));
  assert.ok(renderMarkdown(`[External](https://example.test/${reference})`).includes(`href="https://example.test/${reference}"`));
  assert.ok(renderMarkdown(`[Source](${reference})`, true).includes(`href="${reference}"`));
  assert.equal(referenceTarget(reference + "-another"), undefined);
  assert.equal(referenceTarget(reference + ":body"), undefined, "an unregistered selector must not silently lose its target");
});

test("authored skill-version citations open their exact saved snapshot and keep code and external sources literal", () => {
  for (const id of ["skill-desk-cost-convention", "method-hypothesis-extraction", "memory-report-limits", "quant-rule-comparison-protocol"]) {
    const reference = `${id}@${"a".repeat(64)}`;
    const href = `#evidence=${encodeURIComponent(reference)}`;
    assert.equal(referenceTarget(reference)?.href, href);
    for (const authored of [reference, encodeURIComponent(reference)]) assert.ok(renderMarkdown(`[Original instructions](${authored})`).includes(`href="${href}">Original instructions</a>`));
    assert.ok(renderMarkdown(`[External](https://example.test/${reference})`).includes(`href="https://example.test/${reference}"`));
    assert.ok(renderMarkdown(`\`${reference}\``).includes(`<code>${reference}</code>`));
    assert.ok(renderMarkdown(`[Source](${reference})`, true).includes(`href="${reference}"`));
    assert.equal(referenceTarget(`${reference}:SKILL.md`), undefined, "an unsupported file selector must not silently cite another part");
    assert.equal(referenceTarget(reference + "-other"), undefined, "do not match only a prefix of an identity");
    assert.equal(referenceTarget(id + "@" + "a".repeat(12)), undefined, "a shortened hash is not an exact recorded version");
  }
});

test("quant-safe math renders real LaTeX without corrupting Qlib fields or dollar amounts", () => {
  const qlib = renderMarkdown("Signal: -Std($close / Ref($close, 1) - 1, 20) / (Sum($close / $close, 21) == 21)");
  assert.ok(!qlib.includes("md-math-inline"), "Qlib $close fields must never be treated as LaTeX math");
  const currency = renderMarkdown("Fees range from $5 minimum to $100 cap per order.");
  assert.ok(!currency.includes("md-math-inline"), "Currency dollar ranges must stay plain text");
  const inline = renderMarkdown("Sharpe is $\\frac{R_p - R_f}{\\sigma_p}$ and variance is \\(\\sigma^2\\).");
  assert.ok(inline.includes('class="md-math-inline"'), "LaTeX inline math emits semantic math placeholder");
  const block = renderMarkdown("$$\nS = \\frac{\\mu}{\\sigma}\n$$");
  assert.ok(block.includes('class="md-math-block"'), "Display math emits semantic block placeholder");
  const rawSource = renderMarkdown("$$x^2$$", true);
  assert.ok(!rawSource.includes("md-math-block"), "source=true mode keeps math literal");
});

test("fenced mermaid, code blocks, and deterministic heading anchors work cleanly", () => {
  const md = "# Overview\n\n## Method\n\n```python\nprint(1)\n```\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n### Risks\n";
  const html = renderMarkdown(md);
  assert.ok(html.includes('class="md-code-block" data-lang="python"'));
  assert.ok(html.includes('class="md-diagram"'));
  assert.ok(html.includes('id="md-overview"') && html.includes('id="md-method"') && html.includes('id="md-risks"'));
  const headings = extractHeadings(md);
  assert.deepEqual(
    headings.map((h) => [h.level, h.id, h.text]),
    [
      [1, "md-overview", "Overview"],
      [2, "md-method", "Method"],
      [3, "md-risks", "Risks"],
    ],
  );
});

test("canonical citation grammar links runs, work originals/files, outputs, factors, strategies and avoids English hyphen false positives", () => {
  const md = [
    "Sharpe 1.123 ([backtest results](art-e1bab7caf9146c52d438980e:metrics); [filled-order confirmation](art-accc102d4925a1e44bba6124:execution_summary)).",
    "Signal diagnostic run-5a641dc78a2991cd87d19c56; costed backtest `run-081603cf015c369999db0e66`; sliced `run-081603cf015c369999db0e66:metrics`.",
    "[Final](work:3/u2@785); [Contract](work:3/u1@320#file=1); bare work:3/u2@785; study `study-cfede451d12e159524c8`.",
    "Objects: output-07321c442118a578, factor-1b53f4784b0ef7ec, strategy-1234567890ab, project-1234567890ab, agent-eaf1d80634, agent-builder.",
    "Plain English compounds stay literal: study-schema inspection, agent-level policy, agent-authored summary.",
  ].join("\n\n");
  const html = renderMarkdown(md);
  assert.ok(html.includes(`href="#evidence=${encodeURIComponent("art-e1bab7caf9146c52d438980e:metrics")}">backtest results</a>`));
  assert.ok(html.includes(`href="#evidence=${encodeURIComponent("art-accc102d4925a1e44bba6124:execution_summary")}">filled-order confirmation</a>`));
  assert.ok(html.includes('href="/runs/run-5a641dc78a2991cd87d19c56">measured run</a>'));
  assert.ok(html.includes('href="/runs/run-081603cf015c369999db0e66">measured run</a>'));
  assert.ok(html.includes(`href="#evidence=${encodeURIComponent("run-081603cf015c369999db0e66:metrics")}">recorded evidence 1</a>`));
  assert.ok(html.includes(`href="#evidence=${encodeURIComponent("work:3/u2@785")}">Final</a>`));
  assert.ok(html.includes(`href="#evidence=${encodeURIComponent("work:3/u1@320#file=1")}">Contract</a>`));
  assert.ok(html.includes(`href="#evidence=${encodeURIComponent("work:3/u2@785")}">work result`));
  assert.ok(html.includes('href="/studies/study-cfede451d12e159524c8">research report</a>'));
  assert.ok(html.includes('href="/artifacts/output-07321c442118a578">Artifact</a>'));
  assert.ok(html.includes('href="/factors/factor-1b53f4784b0ef7ec">factor</a>'));
  assert.ok(html.includes('href="/strategies/strategy-1234567890ab">strategy</a>'));
  assert.ok(html.includes('href="/projects/project-1234567890ab">project</a>'));
  assert.ok(html.includes('href="/agents/agent-eaf1d80634">agent</a>'));
  assert.ok(html.includes('href="/agents/agent-builder">agent</a>'));
  // Plain English compounds MUST NEVER be hijacked into dead object links!
  assert.ok(!html.includes("/studies/study-schema"), "study-schema must stay plain text");
  assert.ok(!html.includes("/agents/agent-level"), "agent-level must stay plain text");
  assert.ok(!html.includes("/agents/agent-authored"), "agent-authored must stay plain text");
  assert.ok(html.includes("study-schema inspection"));
  assert.ok(html.includes("agent-level policy"));
  assert.ok(html.includes("agent-authored summary"));
  // Explicit Markdown links to plugin agents without digits still work, as do versioned agent@sha mentions.
  const pluginLink = renderMarkdown(`[Desk Reviewer](agent-quant-desk-reviewer) and agent-quant-desk-reviewer@${"a".repeat(64)}`);
  assert.ok(pluginLink.includes('href="/agents/agent-quant-desk-reviewer">Desk Reviewer</a>'));
  assert.ok(pluginLink.includes('href="/agents/agent-quant-desk-reviewer">agent</a>'));
  // Shared reference parsers align with Markdown and gateway contracts.
  assert.equal(parseRunId("run-081603cf015c369999db0e66"), "run-081603cf015c369999db0e66");
  assert.equal(parseRunId("run-short"), undefined);
  assert.deepEqual(parseEngineEvidenceRef("run-081603cf015c369999db0e66:metrics[0:10]"), {
    head: "run-081603cf015c369999db0e66",
    kind: "run",
    section: "metrics",
    start: 0,
    end: 10,
  });
  assert.equal(parseEngineEvidenceRef("study-schema:fields"), undefined);
  assert.equal(isEngineOwnedHandle("run-081603cf015c369999db0e66:metrics"), true);
  assert.equal(isEngineOwnedHandle("factor-1b53f4784b0ef7ec"), true);
  assert.equal(isEngineOwnedHandle("study-schema"), false);
  assert.equal(isOriginalEvidenceHandle("work:3/u1@320#file=1"), true);
  assert.equal(isOriginalEvidenceHandle("run-081603cf015c369999db0e66:metrics"), true);
  assert.equal(isOriginalEvidenceHandle("study-cfede451d12e159524c8"), false);
});
