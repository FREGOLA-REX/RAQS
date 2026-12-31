import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { workResultRef } from "../src/shared/work-result.ts";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { EntryId } from "@earendil-works/pi-durable";
import type { JsonObject } from "../src/engine/client.ts";
import { BindingDoc, conversationId, TurnDoc } from "../src/agent/documents.ts";
import { evidenceOf } from "../src/agent/compaction.ts";
import { outputIdOf } from "../src/agent/outputs.ts";
import { startGateway } from "../src/http/server.ts";
import { call, calls, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const original = "# Source memo\n" + "Original observation with its recorded window and scope.\n".repeat(350) + "\nFinal qualification: no independent numerical validation.\n";

test("a parent selects actually read Work originals for its own file; independent readers recover the same publication", async () => {
  const fixture = await startEngine();
  let mode = "initial", reference = "", output = "", supplied = "", received = "", failure = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (JSON.stringify(messages).includes("You complete one piece of work handed to you")) return say(text.includes("New revision") ? "A later result, not the cited original." : original);
    if (last.role === "user") {
      if (text.includes("Create a source memo")) return call("work_start", { title: "Source memo", objective: "Return the source memo." });
      if (text.includes("[Work unit u1")) return mode === "initial" ? call("work_result", { unit: "u1", section: "answer", limit: 20000 }) : say("The later result is retained separately.");
      if (text === "Publish") { mode = "publish"; return call("work_result", { unit: reference, limit: 20000 }); }
      if (text === "Prior read only") { mode = "prior"; return call("output_submit", { title: "No stale attribution", file: "audit.md", evidence: [reference] }); }
      if (text === "Overview only") { mode = "overview"; return call("work_result", { unit: "u1" }); }
      if (text === "No hit") { mode = "overview"; return call("work_result", { unit: reference, keyword: "THIS_LITERAL_IS_ABSENT" }); }
      if (text === "Failed read") { mode = "failed"; return call("work_result", { unit: reference.replace(/@\d+$/, "@999999") }); }
      if (text === "Redo") { mode = "redo"; return call("work_send", { unit: "u1", message: "New revision" }); }
      if (text === "Read cited original") { mode = "consumer"; received = ""; return call("output_read", { id: output, section: "evidence", reference, limit: 20000 }); }
      if (text === "Read unrelated original") { mode = "unrelated"; return call("output_read", { id: output, section: "evidence", reference: reference.replace(/@\d+$/, "@999999") }); }
    }
    if (last.role === "toolResult" && last.toolName === "work_result") {
      if (mode === "overview" || mode === "failed") return call("output_submit", { title: "No unconsumed source", file: "audit.md", evidence: [mode === "failed" ? reference.replace(/@\d+$/, "@999999") : reference] });
      const page = JSON.parse(text);
      reference = page.evidence_ref;
      supplied += page.text;
      if (page.next_offset !== null) return call("work_result", { unit: reference, offset: page.next_offset, limit: 20000 });
      return mode === "publish" ? call("write", { path: "audit.md", content: "# Parent synthesis\n\nThe source retains its window, scope and validation qualification.\n" }) : say("Read the complete source.");
    }
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { title: "Parent source audit", file: "audit.md", evidence: [reference] });
    if (last.role === "toolResult" && last.toolName === "output_submit") { failure = last.isError ? text : ""; return say(last.isError ? "Submission refused; the existing artifact is unchanged." : "Submitted."); }
    if (last.role === "toolResult" && last.toolName === "output_read") {
      if (last.isError) { failure = text; return say("The unrelated original was refused."); }
      const page = JSON.parse(text); received += page.text;
      return page.next_offset !== null ? call("output_read", { id: output, section: "evidence", reference, offset: page.next_offset, limit: 20000 }) : say("Read the exact cited original including its final qualification.");
    }
    return say("Waiting for the source memo.");
  });
  const studio = await openStudio(fixture, models, "lineage");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const producer = await studio.conversations.create("Parent source audit");
    const id = conversationId(producer.id)!;
    const send = async (text: string) => { await studio.conversations.send(producer.id, text); await studio.harness.waitForIdle(BG); await studio.extensions.outputs.flush(id); };
    await send("Create a source memo");
    for (let i = 0; i < 200 && supplied !== original; i++) await new Promise(resolve => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);
    assert.equal(supplied, original, "the parent actually receives every original character through normal paging");
    const initial = await (await studio.conversations.conversation(producer.id)).context(BG);
    assert.ok(evidenceOf(initial.messages).some(([ref]) => ref === reference), "the canonical evidence ledger keeps the immutable Work reference actually read");
    supplied = "";
    await send("Publish");
    assert.equal(failure, "");
    const path = `conversations/${producer.id}/audit.md`;
    output = outputIdOf(producer.id, `file:${path}`);
    const artifact = await studio.engine.output(output);
    assert.deepEqual(artifact.evidence, [reference]);
    assert.equal(artifact.source.request, (await studio.harness.snapshot(TurnDoc, id, BG))?.root);
    assert.equal(artifact.source.unit, undefined, "a parent-authored file is not relabelled as its source unit's output");
    const body = studio.files.read(path);
    for (const request of ["Prior read only", "Overview only", "No hit", "Failed read"]) {
      failure = ""; await send(request);
      assert.match(failure, /successfully read.*request/i, request);
      assert.deepEqual((await studio.engine.output(output)).evidence, [reference]);
      assert.equal(studio.files.read(path), body);
    }
    await send("Redo");
    await studio.harness.waitForIdle(BG);
    const consumer = await studio.conversations.create("Independent artifact consumer");
    await studio.conversations.send(consumer.id, "Read cited original");
    await studio.harness.waitForIdle(BG);
    assert.equal(received, original, "Artifact access reads the stored publication, never the later mutable result");
    await studio.conversations.send(consumer.id, "Read unrelated original");
    await studio.harness.waitForIdle(BG);
    assert.match(failure, /not.*recorded.*evidence/i);
    await studio.harness.commit(async tx => { (await tx.doc(BindingDoc, conversationId(consumer.id)!)).kind = "study"; }, BG);
    failure = "";
    await studio.conversations.send(consumer.id, "Read cited original");
    await studio.harness.waitForIdle(BG);
    assert.match(failure, /frozen source grants/i, "an Artifact reference cannot bypass a study's admitted evidence boundary");
    let all = "", offset = 0;
    do {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/api/outputs/${output}/evidence?reference=${encodeURIComponent(reference)}&offset=${offset}&limit=20000`);
      assert.equal(response.status, 200);
      const page = await response.json() as { text: string; next_offset: number | null; evidence_ref: string };
      assert.equal(page.evidence_ref, reference); all += page.text;
      if (page.next_offset === null) break;
      offset = page.next_offset;
    } while (true);
    assert.equal(all, original, "the user-facing reader receives the same exact original via the same owner");
  } finally { await gateway.close(); await studio.close(); await fixture.close(); }
});

test("the first Work started from the product can supply evidence to the coordinator's publication", async () => {
  const fixture = await startEngine();
  let reference = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (JSON.stringify(messages).includes("You complete one piece of work handed to you")) return say("The recorded account covers 727 sessions.");
    if (last.role === "user" && text.includes("[Work unit u1")) return call("work_result", { unit: "u1", section: "answer" });
    if (last.role === "toolResult" && last.toolName === "work_result" && !last.isError) {
      reference = JSON.parse(text).evidence_ref;
      return call("output_submit", { title: "Account scope", unit: "u1", evidence: [reference] });
    }
    return say("The account scope was returned.");
  });
  const studio = await openStudio(fixture, models, "first-work-publication");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const conversation = await studio.conversations.create();
    const response = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${conversation.id}/work`, {
      method: "POST",
      headers: { "x-raqs-token": gateway.token, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "account-scope", title: "Account scope", objective: "Return the account's scope." }),
    });
    assert.equal(response.status, 200);
    for (let i = 0; i < 200 && !reference; i++) await new Promise(resolve => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);
    assert.match(reference, new RegExp(`^work:${conversation.id}/u1@\\d+$`));
    const published = await studio.engine.output(outputIdOf(conversation.id, "unit:u1"));
    assert.equal(published.source.request, `${conversation.id}/start`);
    assert.deepEqual(published.evidence, [reference]);
  } finally { await gateway.close(); await studio.close(); await fixture.close(); }
});

test("project folders share one Work publication check and withdrawn titles stay out of planning and recommendations", async () => {
  const fixture = await startEngine();
  const hidden = "RETIRED_MOMENTUM_OUTPUT";
  const clean = "INDEPENDENT_MOMENTUM_OUTPUT";
  let catalog = "", brief = "", recommendations = "", body = "";
  const counts = { reads: 0, batches: 0, queries: 0 };
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user" && text.includes("The goal, in the user's words:")) {
      brief = text;
      return call("plan_propose", { goal: "Momentum review", steps: [{ id: "read", title: "Read the source", assignee: { kind: "self" } }] });
    }
    if (last.role === "user") {
      const lines = messages.flatMap(message => message.role === "system" && typeof message.content === "string" ? [message.content] : []);
      catalog = lines.find(line => line.startsWith('[Project "')) ?? "";
      recommendations = lines.find(line => line.startsWith("[Earlier work that may bear")) ?? "";
      if (text === "Plan a momentum review") return call("plan_make", { goal: "Momentum review", request: "Plan a review of the momentum evidence." });
      if (text === "Read the withdrawn output") return call("output_read", { id: output });
    }
    if (last.role === "toolResult" && last.toolName === "output_read") body = text;
    return say("Done.");
  });
  let output = "";
  const studio = await openStudio(fixture, models, "work-catalog-visibility", {
    switches: { turn_end_reading: "off" },
  });
  const originalCommit = studio.harness.commit.bind(studio.harness);
  const originalWithdrawn = studio.engine.withdrawnMemories.bind(studio.engine);
  try {
    const project = await studio.engine.createProject({ name: "Momentum research" });
    const producer = await studio.conversations.create("Producer", { project: project.id });
    const consumer = await studio.conversations.create("Consumer", { project: project.id });
    const memory = await studio.engine.saveMemory({ scope: "project", owner: project.id, kind: "decision", text: "Use a turnover cap of 25%.", source: { conversation: "fixture" } });
    const publish = (unit: string, memoryRefs: JsonObject[]) => originalCommit(tx => tx.appendEntry(conversationId(producer.id)!, {
      kind: "raqs.work-result",
      data: { unit, conversation: producer.id, status: "done", text: "Recorded momentum finding.", memory_refs: memoryRefs },
    }), BG);
    const dependent = await publish("u1", [memory]);
    const independent = await publish("u2", []);
    const spec = (unit: string, entry: number, title: string) => {
      const ref = workResultRef(producer.id, unit, entry);
      return { key: "unit:" + unit, title, summary: "A momentum risk study.", body: null, body_digest: null,
        attachments: [], source: { work: ref }, evidence: [ref], at: Date.now() / 1000 };
    };
    const seed = await studio.engine.syncOutputs(producer.id, project.id, [
      spec("u1", Number(dependent.id), hidden),
      { ...spec("u1", Number(dependent.id), "DUPLICATE_REF"), key: "second-reference" },
      spec("u2", Number(independent.id), clean),
    ], true);
    output = seed.outputs[0]!;
    await studio.engine.projectFolder(project.id, { action: "create", path: "Research" });
    await studio.engine.placeInProject(project.id, "output", output, "Research");
    const publicationIds = new Set([Number(dependent.id), Number(independent.id)]);
    studio.harness.commit = (change, context) => originalCommit(async tx => {
      let sawOriginal = false;
      return await change(new Proxy(tx, {
        get(target, key) {
          if (key === "entry") return async (id: EntryId) => {
            if (publicationIds.has(Number(id))) {
              if (!sawOriginal) counts.batches++;
              sawOriginal = true;
              counts.reads++;
            }
            return await target.entry(id);
          };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }));
    }, context);
    studio.engine.withdrawnMemories = (...args) => {
      if (new Error().stack?.includes("readValidity")) counts.queries++;
      return originalWithdrawn(...args);
    };
    const send = async (text: string) => {
      await studio.conversations.send(consumer.id, text);
      await studio.harness.waitForIdle(BG);
    };
    await send("Show the project shelf");
    assert.match(catalog, new RegExp(hidden));
    assert.match(catalog, new RegExp(clean));
    assert.deepEqual(counts, { reads: 2, batches: 1, queries: 1 });
    await studio.engine.forgetMemory(String(memory.id), [["project", project.id]]);
    studio.runtime.set({ material_recommendations: "on" }, { actor: "test", reason: "examine the model's material context", expected: studio.runtime.store.read().revision });
    await send("Plan a momentum review");
    for (const view of [catalog, brief, recommendations]) {
      assert.doesNotMatch(view, new RegExp(hidden));
      assert.match(view, new RegExp(clean));
    }
    await send("Read the withdrawn output");
    assert.match(body, /memory source.*no longer valid/);
  } finally {
    studio.harness.commit = originalCommit;
    studio.engine.withdrawnMemories = originalWithdrawn;
    await studio.close();
    await fixture.close();
  }
});

test("workspace read, edit and discovery enforce the exact Output body lineage, including older publications", async () => {
  const fixture = await startEngine();
  const dependentText = "# Turnover memo\nWITHDRAWN_BODY_MARKER: use Friday on Wednesday closures.\n";
  const cleanText = "# Turnover memo\nCLEAN_BODY_MARKER: Wednesday closes mean no rebalance.\n";
  const ordinaryText = "# Turnover memo\nORDINARY_NOTE_MARKER: local checklist.\n";
  let dependent = "", clean = "", ordinary = "", alias = "", output = "", publication = "";
  const replies = new Map<string, { text: string; error: boolean }[]>();
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user") {
      if (text === "Remember original read") return call("read", { path: dependent });
      if (text === "Read old artifact") return call("output_read", { id: output, publication });
      if (text === "Read current artifact") return call("output_read", { id: output });
      if (text === "Try resubmission") return call("output_submit", { title: "Turnover republished", file: dependent });
      if (text === "Try edit") return call("edit", { path: dependent, edits: [{ oldText: "# Turnover memo", newText: "# Updated memo" }] });
      if (text === "Discover") return call("files_find", { query: "turnover" });
      if (text === "Find by content") return call("files_find", { query: "WITHDRAWN_BODY_MARKER" });
      if (text === "Read path controls") return calls(["read", { path: dependent }], ["read", { path: alias }], ["read", { path: clean }], ["read", { path: ordinary }]);
    }
    if (last.role === "toolResult") {
      const seen = replies.get(last.toolName) ?? [];
      replies.set(last.toolName, [...seen, { text, error: last.isError }]);
    }
    return say("Finished reading.");
  });
  const studio = await openStudio(fixture, models, "published-file-lineage", { switches: { turn_end_reading: "off" } });
  try {
    // The shared test Engine normally runs at a different root. Use the real file index over this Studio's workspace.
    await symlink(studio.files.root, join(fixture.root, "workspace"), "dir");
    const project = await studio.engine.createProject({ name: "Turnover checks" });
    const owner = await studio.conversations.create("Producer", { project: project.id });
    const reader = await studio.conversations.create("Reader", { project: project.id });
    const memory = await studio.engine.saveMemory({ scope: "project", owner: project.id, kind: "decision", text: "Switch to Friday when Wednesday is closed.", source: { conversation: "fixture" } });
    const entry = await studio.harness.commit(tx => tx.appendEntry(conversationId(owner.id)!, {
      kind: "raqs.work-result",
      data: { unit: "u1", conversation: owner.id, status: "done", text: dependentText, memory_refs: [memory] },
    }), BG);
    const work = workResultRef(owner.id, "u1", Number(entry.id));
    const path = (name: string) => `conversations/${owner.id}/${name}`;
    // read accepts absolute workspace paths too; use those to exercise an otherwise unfamiliar working folder.
    const absolute = (at: string) => join(studio.files.root, at);
    const dependentPath = path("turnover-dependent.md");
    const cleanPath = `outputs/${owner.id}/${outputIdOf(owner.id, "clean")}.md`;
    const ordinaryPath = path("turnover-checklist.md");
    dependent = absolute(dependentPath); clean = absolute(cleanPath); ordinary = absolute(ordinaryPath); alias = absolute(path("alias.md"));
    const dependentSha = studio.files.store(dependentText), cleanSha = studio.files.store(cleanText);
    studio.files.put(dependentPath, dependentSha);
    studio.files.put(cleanPath, cleanSha);
    studio.files.put(ordinaryPath, studio.files.store(ordinaryText));
    await symlink(dependent, alias);
    const spec = { key: "dependent", title: "Turnover dependent", summary: "", body: dependentPath, body_digest: dependentSha, attachments: [], file_versions: {}, source: { work }, evidence: [work], at: Date.now() / 1000 };
    const frozen = await studio.engine.publishOutput(owner.id, project.id, "first-release", spec);
    output = frozen.id; publication = frozen.publication;
    await studio.engine.publishOutput(owner.id, project.id, "independent-release", { ...spec, key: "clean", title: "Independent turnover", body: cleanPath, body_digest: cleanSha, source: {}, evidence: [] });
    const send = async (text: string) => {
      replies.clear();
      await studio.conversations.send(reader.id, text);
      await studio.harness.waitForIdle(BG);
    };
    await send("Remember original read");
    assert.match(replies.get("read")?.at(-1)?.text ?? "", /WITHDRAWN_BODY_MARKER/);
    await studio.engine.forgetMemory(String(memory.id), [["project", project.id]]);
    await send("Try edit");
    assert.match(replies.get("edit")?.at(-1)?.text ?? "", /Work source.*no longer valid/);
    await send("Try resubmission");
    assert.match(replies.get("output_submit")?.at(-1)?.text ?? "", /memory source.*no longer valid/);
    await send("Discover");
    const discovered = replies.get("files_find")?.at(-1)?.text ?? "";
    assert.doesNotMatch(discovered, /turnover-dependent|WITHDRAWN_BODY_MARKER/);
    assert.match(discovered, /turnover-checklist/);
    await send("Find by content");
    assert.doesNotMatch(replies.get("files_find")?.at(-1)?.text ?? "", /WITHDRAWN_BODY_MARKER|turnover-dependent/);
    await send("Read path controls");
    const handle = await studio.conversations.conversation(reader.id);
    const reads = (await handle.context(BG)).messages.filter(message => message.role === "toolResult" && message.toolName === "read").slice(-4);
    assert.equal(reads.filter(message => message.role === "toolResult" && message.isError).length, 2);
    const lines = JSON.stringify(reads);
    assert.doesNotMatch(lines, /WITHDRAWN_BODY_MARKER/);
    assert.match(lines, /CLEAN_BODY_MARKER/);
    assert.match(lines, /ORDINARY_NOTE_MARKER/);
    // A new publication removes the old lineage from the current row. A captured copy of the old version still refuses.
    await studio.engine.publishOutput(owner.id, project.id, "second-release", { ...spec, body_digest: cleanSha, source: {}, evidence: [] });
    await send("Read old artifact");
    assert.match(replies.get("output_read")?.at(-1)?.text ?? "", /memory source.*no longer valid/);
    await send("Read current artifact");
    assert.match(replies.get("output_read")?.at(-1)?.text ?? "", /memory source.*no longer valid/);
    await send("Remember original read");
    assert.match(replies.get("read")?.at(-1)?.text ?? "", /Work source.*no longer valid/);
    const indexed = await studio.engine.searchFiles("WITHDRAWN_BODY_MARKER");
    assert.ok(indexed.matches.some(hit => hit.path === dependentPath && hit.sha256 === dependentSha));
    studio.files.put(dependentPath, cleanSha);
    await send("Remember original read");
    assert.match(replies.get("read")?.at(-1)?.text ?? "", /CLEAN_BODY_MARKER/);
    const searchFiles = studio.engine.searchFiles;
    try {
      studio.engine.searchFiles = async () => indexed;
      await send("Find by content");
      assert.doesNotMatch(replies.get("files_find")?.at(-1)?.text ?? "", /WITHDRAWN_BODY_MARKER|turnover-dependent/);
    } finally {
      studio.engine.searchFiles = searchFiles;
    }
    assert.equal(studio.files.stored(dependentSha), dependentText, "audit retains the exact withdrawn original");
  } finally {
    await studio.close();
    await fixture.close();
  }
});
