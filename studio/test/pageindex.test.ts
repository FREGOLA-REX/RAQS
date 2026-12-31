import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { auditNavigationPlan, matchRefToNode, navigateResourceTrees, renderTreesForReasoning } from "../src/agent/pageindex.ts";
import { conversationId } from "../src/agent/documents.ts";
import type { NavigationTreeDocument } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("auditNavigationPlan drops hallucinated/unauthorized IDs, resolves cross-reference followups, and warns on oversized nodes", () => {
  const doc: NavigationTreeDocument = {
    resource_id: "res-msft",
    revision: "a".repeat(64),
    ref: `res-msft@${"a".repeat(64)}`,
    title: "msft-10q",
    doc_label: "MICROSOFT CORPORATION — FORM 10-Q",
    source_kind: "web",
    total_chars: 270_000,
    restricted: false,
    total_nodes: 5,
    truncated_nodes: false,
    figures: [],
    nodes: [
      { id: "n2", title: "PART I. FINANCIAL INFORMATION", level: 1, parent: null, pages: [1, 1], chars: 175_000, children_count: 1, summary: null, summary_coverage: null },
      { id: "n3", title: "ITEM 1. FINANCIAL STATEMENTS", level: 2, parent: "n2", pages: [1, 1], chars: 116_900, children_count: 2, summary: null, summary_coverage: null },
      {
        id: "n11",
        title: "NOTE 4 — INVESTMENTS",
        level: 3,
        parent: "n3",
        pages: [1, 1],
        chars: 23_263,
        refs: ["Note 14", "Item 1"],
        summary: "Investment portfolio overview.",
        summary_coverage: { offset: 0, provided_chars: 6000, total_chars: 23263, truncated: true, basis: "section_introduction_and_headings" },
      },
      { id: "n21", title: "NOTE 14 — STOCKHOLDERS’ EQUITY", level: 3, parent: "n3", pages: [1, 1], chars: 2_935, summary: "Share repurchases and dividends.", summary_coverage: null },
      { id: "n35", title: "Share Repurchases", level: 3, parent: "n24", pages: [1, 1], chars: 491, refs: ["Note 14"], summary: null, summary_coverage: null },
    ],
  };

  assert.equal(matchRefToNode("Note 14", doc.nodes)?.id, "n21");
  assert.equal(matchRefToNode("Note 99", doc.nodes), undefined);
  assert.ok(renderTreesForReasoning([doc]).includes("[refs: Note 14]"));

  const plan = auditNavigationPlan("Reconcile share repurchases and investments", [doc], {
    reasoning: "Check investments and share repurchases.",
    absent: false,
    selected: [
      { resource_id: "res-msft", section_id: "n35", why: "MD&A share repurchases", priority: "primary" },
      { resource_id: "res-msft", section_id: "n11", why: "Investments schedule", priority: "supporting" },
      { resource_id: "res-msft", section_id: "n999", why: "Hallucinated", priority: "primary" },
      { resource_id: "res-secret", section_id: "n1", why: "Unauthorized doc", priority: "primary" },
      { resource_id: "res-msft", section_id: "n35", why: "Duplicate", priority: "supporting" },
    ],
  });

  assert.equal(plan.absent, false);
  assert.deepEqual(
    plan.selected.map((s) => `${s.resource_id}:${s.section}`),
    ["res-msft:n35", "res-msft:n11"],
  );
  assert.deepEqual(
    plan.followups.map((f) => `${f.resource_id}:${f.section}:${f.ref_label}`),
    ["res-msft:n21:Note 14"],
  );
  const n11 = plan.selected.find((s) => s.section === "n11")!;
  assert.equal(n11.summary_truncated, true);
  assert.equal(n11.read_windows?.length, 3);
  assert(plan.coverage_warnings.some((w) => w.includes("23,263 chars")));
  assert(plan.coverage_warnings.some((w) => w.includes("first 6,000 of 23,263")));
});

test("document_tree_navigation defaults to on (runs resource_navigate + Coverage Auditor) and has 0 tool footprint when explicitly off", async () => {
  const dir = await mkdtemp(join(tmpdir(), "raqs-pageindex-test-"));
  const filingPath = join(dir, "acme-10q.txt");
  const pad = "Detailed footnote schedule and accounting disclosure narrative. ".repeat(45);
  await writeFile(
    filingPath,
    [
      "UNITED STATES",
      "SECURITIES AND EXCHANGE COMMISSION",
      "FORM 10-Q",
      "For the quarterly period ended September 30, 2026",
      "ACME QUANT CORPORATION",
      "(Exact name of registrant as specified in its charter)",
      "",
      "PART I. FINANCIAL INFORMATION",
      "ITEM 1. FINANCIAL STATEMENTS",
      "INCOME STATEMENTS",
      pad,
      "NOTE 1 — ACCOUNTING POLICIES",
      pad,
      "NOTE 2 — STOCKHOLDERS' EQUITY",
      "Repurchased $6,500 million of common stock in Q1 FY27.",
      pad,
      "ITEM 2. MANAGEMENT'S DISCUSSION AND ANALYSIS OF FINANCIAL CONDITION AND RESULTS OF OPERATIONS",
      "OVERVIEW",
      pad,
      pad,
      "Share Repurchases",
      "See Note 2 of Part I, Item 1 for repurchase totals.",
      pad,
    ].join("\n"),
    "utf-8",
  );

  // 1. Explicit switch = "off": resource_navigate has ZERO presence in tools or deferred catalog!
  let offSeenToolNames: string[] = [];
  const offModels = scriptedModels((req) => {
    offSeenToolNames = req.tools;
    return say("No navigation tool mounted.");
  });
  const offStudio = await openStudio(fixture, offModels, "pageindex-off", {
    switches: { document_tree_navigation: "off" },
  });
  try {
    assert.equal(offStudio.runtime.value("document_tree_navigation"), "off");
    const { id } = await offStudio.conversations.create("PageIndex Off Check");
    await offStudio.conversations.send(id, "Hello");
    await offStudio.harness.waitForIdle(BG);
    assert(!offSeenToolNames.includes("resource_navigate"), `Expected 0 resource_navigate when off; got: ${offSeenToolNames.join(",")}`);
    const conv = (await offStudio.harness.conversation(conversationId(id)!, BG))!;
    const view = await conv.context(BG);
    assert(!JSON.stringify(view.messages).includes("resource_navigate"), "Deferred catalog must not list resource_navigate when off");
  } finally {
    await offStudio.close();
  }

  // 2. Upload 10-Q and verify default switch ("on") runs resource_navigate -> POST /v1/resources/tree -> Coverage Auditor!
  const uploaded = JSON.parse(
    execFileSync("curl", ["-fsS", "--unix-socket", fixture.engine.client.socketPath, "-F", `file=@${filingPath}`, "http://localhost/v1/resources"], {
      encoding: "utf8",
    }),
  ) as { id: string };
  const resId = uploaded.id;
  const tree = await fixture.engine.client.resourceTree({ resourceIds: [resId] });
  assert.equal(tree.total_documents, 1);
  const repNode = tree.documents[0]!.nodes.find((n) => n.title === "Share Repurchases")!;
  const note2Node = tree.documents[0]!.nodes.find((n) => n.title.startsWith("NOTE 2"))!;
  assert.ok(repNode && note2Node, "Deep L3 tree must contain Share Repurchases and NOTE 2");

  let mainCalled = false;
  const onModels = scriptedModels((req) => {
    if (req.tools.includes("select_sections")) {
      return call("select_sections", {
        reasoning: "MD&A Share Repurchases directly covers repurchases.",
        absent: false,
        selected: [
          { resource_id: resId, section_id: repNode.id, why: "MD&A share repurchase disclosure", priority: "primary" },
          { resource_id: resId, section_id: "n9999", why: "Bogus hallucinated section", priority: "supporting" },
        ],
      });
    }
    if (!mainCalled) {
      mainCalled = true;
      return call("resource_navigate", { question: "Where are ACME share repurchases disclosed?" });
    }
    return say("Navigation plan received.");
  });
  const onStudio = await openStudio(fixture, onModels, "pageindex-on");
  try {
    assert.equal(onStudio.runtime.value("document_tree_navigation"), "on");
    const { id } = await onStudio.conversations.create("PageIndex On Check");
    await onStudio.conversations.send(id, "Find ACME share repurchase sections.");
    await onStudio.harness.waitForIdle(BG);

    const conv = (await onStudio.harness.conversation(conversationId(id)!, BG))!;
    const view = await conv.context(BG);
    const navResult = view.messages.find((m) => m.role === "toolResult" && m.toolName === "resource_navigate");
    assert.ok(navResult && navResult.role === "toolResult", "Turn must have executed resource_navigate");
    const navText = navResult.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    const plan = JSON.parse(navText) as Awaited<ReturnType<typeof navigateResourceTrees>>;
    assert.deepEqual(
      plan.selected.map((s) => s.section),
      [repNode.id],
      "Bogus section n9999 must be dropped while authorized Share Repurchases survives",
    );
    assert.deepEqual(
      plan.followups.map((f) => f.section),
      [note2Node.id],
      "Coverage Auditor must automatically surface cross-referenced NOTE 2 as a followup",
    );
  } finally {
    await onStudio.close();
    await rm(dir, { recursive: true, force: true });
  }
});
