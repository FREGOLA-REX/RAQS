import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { parseWorkFileRef } from "../src/shared/work-result.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const summary = "# Cost check\n\nCommission and slippage are charged per fill; the sample is 2023-01 to 2024-06.\n";
const table = "date,fills,charge\n2024-01-02,12,31.40\n2024-01-03,9,22.05\n";
const UNIT = "You complete one piece of work handed to you";

test("a work returns two files it read back; the parent reads and delivers those exact versions (§203.1)", async () => {
  const fixture = await startEngine();
  const unitSteps: string[] = [];
  const parentSeen: Record<string, string> = {};
  let refs: string[] = [], failure = "", outside = "", unread = "", privateRead = "", unreadAdopt = "";
  const paths: Record<string, string> = {};
  const located = (text: string) => /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (JSON.stringify(messages).includes(UNIT)) {
      if (last.role === "user") { unitSteps.push("write-outside"); return call("write", { path: "../../conversations/elsewhere.md", content: "not mine" }); }
      if (last.role === "toolResult" && last.toolName === "write") {
        if (unitSteps.at(-1) === "write-outside") { outside = text; unitSteps.push("write-summary"); return call("write", { path: "summary.md", content: summary }); }
        if (unitSteps.at(-1) === "write-summary") { paths.summary = located(text); unitSteps.push("write-table"); return call("write", { path: "data/table.csv", content: table }); }
        paths.table = located(text); unitSteps.push("return-unread"); return call("work_return", { main: paths.summary!, attachments: [paths.table!] });
      }
      if (last.role === "toolResult" && last.toolName === "work_return") {
        if (unitSteps.at(-1) === "return-unread") { unread = text; unitSteps.push("read-summary"); return call("read", { path: paths.summary! }); }
        return say("The cost check and its fill table are attached.");
      }
      if (last.role === "toolResult" && last.toolName === "read") {
        if (unitSteps.at(-1) === "read-summary") { unitSteps.push("read-table"); return call("read", { path: paths.table! }); }
        unitSteps.push("return"); return call("work_return", { main: paths.summary!, attachments: [paths.table!] });
      }
      return say("Done.");
    }
    if (last.role === "user") {
      if (text.includes("Check the costs")) return call("work_start", { title: "Cost check", objective: "Write a cost check note and its fill table, and return both files." });
      if (text.includes("[Work unit u1")) {
        refs = [...text.matchAll(/(work:[0-9]+\/u1@[0-9]+#file=[0-9]+)/g)].map((match) => match[1]!);
        // The unit's private file by the workspace path its write returned.
        return call("read", { path: paths.summary! });
      }
      if (text === "Deliver unread") return call("output_submit", { title: "Unread delivery", file: refs[1]! });
    }
    if (last.role === "toolResult" && last.toolName === "read") { privateRead = text; return call("work_result", { unit: refs[0]!, limit: 20000 }); }
    if (last.role === "toolResult" && last.toolName === "work_result") {
      const page = JSON.parse(text);
      parentSeen[page.evidence_ref] = page.text;
      return Object.keys(parentSeen).length === 1 ? call("work_result", { unit: refs[1]!, limit: 20000 }) : call("output_submit", { title: "Cost check", file: refs[0]!, attach: [refs[1]!] });
    }
    if (last.role === "toolResult" && last.toolName === "output_submit") {
      if (last.isError) { unreadAdopt = text; return say("Refused."); }
      failure = ""; return say("Delivered.");
    }
    return say("Waiting for the cost check.");
  });
  const studio = await openStudio(fixture, models, "work-files");
  try {
    const parent = await studio.conversations.create("Cost check");
    const id = conversationId(parent.id)!;
    await studio.conversations.send(parent.id, "Check the costs");
    for (let i = 0; i < 400 && Object.keys(parentSeen).length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);
    await studio.extensions.outputs.flush(id);

    assert.match(outside, /own folder/i, "a unit cannot write outside its own working folder");
    assert.equal(studio.files.read("conversations/elsewhere.md"), null);
    assert.match(unread, /Read .* back/i, "a file not read back since its last change cannot be returned");
    assert.match(privateRead, /Another Work's files/i, "the parent's generic reader cannot open the unit's working folder");

    const record = (await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!;
    const publication = await studio.harness.commit((tx) => tx.entry(record.resultRef!.entry as never), BG);
    const files = (publication!.data as { files: { name: string; role: string; sha256: string; bytes: number; producer: { conversation: string; work: { parent: string; unit: string } } }[] }).files;
    assert.deepEqual(files.map((file) => [file.name, file.role, file.bytes]), [["summary.md", "main", Buffer.byteLength(summary)], ["table.csv", "attachment", Buffer.byteLength(table)]]);
    assert.deepEqual(files[0]!.producer.work, { parent: String(id), unit: "u1" });
    assert.equal(refs.length, 2, "the parent's report names both exact file references");
    assert.equal(parseWorkFileRef(refs[0]!)!.owner, String(id));
    assert.equal(parentSeen[refs[0]!], summary, "the parent reads the exact returned version");
    assert.equal(parentSeen[refs[1]!], table);

    // A later edit of the unit's working file changes neither the handed-back version nor what was delivered.
    const working = paths.summary!;
    const unitFolder = working.split("/").slice(0, 2).join("/");
    assert.equal(studio.files.writeObserved(working, "# Rewritten later\n", studio.files.capture(working), BG, unitFolder).ok, true);
    const delivered = (await studio.engine.outputs({ conversation: parent.id })).outputs.find((item) => item.title === "Cost check");
    assert.ok(delivered, "the delivered Output exists");
    const output = delivered.id;
    const artifact = await studio.engine.output(output);
    assert.equal(studio.files.read(artifact.body!), summary, "the Output body is the handed-back bytes");
    assert.ok(artifact.evidence.includes(refs[0]!) && artifact.evidence.includes(refs[1]!), "the delivered exact files are recorded as its originals");
    assert.equal(artifact.attachments.length, 1);

    // Another conversation that never read the file cannot deliver it.
    const other = await studio.conversations.create("Unrelated delivery");
    await studio.conversations.send(other.id, "Deliver unread");
    await studio.harness.waitForIdle(BG);
    assert.match(unreadAdopt, /Read .*work_result/i, "a coordinator reads a returned file before delivering it");
    assert.equal(failure, "");
  } finally {
    await studio.close();
    await fixture.close();
  }
});

test("files returned for an earlier delivery do not settle into a later revision's result (§203.1 binding)", async () => {
  const fixture = await startEngine();
  let path = "", reports: string[] = [];
  const located = (text: string) => /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (JSON.stringify(messages).includes(UNIT)) {
      if (last.role === "user" && text.includes("Shorten")) return say("Shortened in words only; no new file.");
      if (last.role === "user") return call("write", { path: "note.md", content: summary });
      if (last.role === "toolResult" && last.toolName === "write") { path = located(text); return call("read", { path }); }
      if (last.role === "toolResult" && last.toolName === "read") return call("work_return", { main: path });
      return say("The note is attached.");
    }
    if (last.role === "user" && text.includes("Write the note")) return call("work_start", { title: "Note", objective: "Write a cost note and return it as a file." });
    if (last.role === "user" && text.includes("[Work unit u1")) { reports.push(text); return reports.length === 1 ? call("work_send", { unit: "u1", message: "Shorten it." }) : say("Noted."); }
    return say("Waiting.");
  });
  const studio = await openStudio(fixture, models, "work-files-binding");
  try {
    const parent = await studio.conversations.create("Note");
    const id = conversationId(parent.id)!;
    await studio.conversations.send(parent.id, "Write the note");
    for (let i = 0; i < 400 && reports.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);
    const record = (await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!;
    assert.equal(record.publications?.length, 2, "both deliveries were published");
    const [first, second] = await Promise.all(record.publications!.map((entry) => studio.harness.commit((tx) => tx.entry(entry as never), BG)));
    assert.equal((first!.data as { files?: unknown[] }).files?.length, 1, "the first delivery settles the file returned for it");
    assert.equal((second!.data as { files?: unknown[] }).files, undefined, "the revision's result does not carry the earlier delivery's file");
    assert.match(reports[0]!, /#file=0 note\.md/);
    assert.doesNotMatch(reports[1]!, /#file=/);
  } finally {
    await studio.close();
    await fixture.close();
  }
});

test("work handed out to return files is not done on an answer alone (§203.1 contract)", async () => {
  const fixture = await startEngine();
  let report = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (JSON.stringify(messages).includes(UNIT)) return say("Here is the table in prose instead of a file.");
    if (last.role === "user" && text.includes("Make the table")) return call("work_start", { title: "Fill table", objective: "Make the fill table as a CSV file and return it.", returns: "files" });
    if (last.role === "user" && text.includes("[Work unit u1")) { report = text; return say("Noted."); }
    return say("Waiting.");
  });
  const studio = await openStudio(fixture, models, "work-files-contract");
  try {
    const parent = await studio.conversations.create("Fill table");
    const id = conversationId(parent.id)!;
    await studio.conversations.send(parent.id, "Make the table");
    for (let i = 0; i < 400 && !report; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);
    const record = (await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!;
    assert.equal(record.status, "blocked");
    const publication = await studio.harness.commit((tx) => tx.entry(record.resultRef!.entry as never), BG);
    assert.match(String((publication!.data as { files_error?: string }).files_error), /returned none/);
    assert.match(report, /Its files were not settled: This work was to return files/);
  } finally {
    await studio.close();
    await fixture.close();
  }
});

test("a returned file delivered as a Plan step's evidence reaches the dependent step's Work, and only that file (§203.1, §6.15.7 case 7)", async () => {
  const fixture = await startEngine();
  const note = "# Fill audit\n\nTwelve fills on 2024-01-02 were charged 31.40 in total.\n";
  let path = "", fileRef = "", consumerInput = "", consumerRead = "", bareRefused = "", undeclaredRefused = "", lateRead = "";
  const located = (text: string) => /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "";
  const textOf = (message: { content: unknown }) => typeof message.content === "string" ? message.content : (message.content as { type: string; text?: string }[]).flatMap((part) => part.type === "text" ? [part.text ?? ""] : []).join("\n");
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find((message) => message.role === "user");
    const initial = first ? textOf(first) : "";
    if (initial.startsWith("Work: Note writer")) {
      if (last.role === "user") return call("write", { path: "audit.md", content: note });
      if (last.role === "toolResult" && last.toolName === "write") { path = located(text); return call("read", { path }); }
      if (last.role === "toolResult" && last.toolName === "read") return call("work_return", { main: path });
      return say("The audit note is returned.");
    }
    if (initial.startsWith("Work: Note reader")) {
      if (last.role === "user") {
        consumerInput = initial;
        const ref = /work:[0-9]+\/u1@[0-9]+#file=0/.exec(initial)?.[0] ?? "";
        return call("work_result", { unit: ref, limit: 20000 });
      }
      if (last.role === "toolResult" && last.toolName === "work_result" && !consumerRead) {
        assert.ok(!last.isError, text);
        consumerRead = JSON.parse(text).text;
        // The grant names one file; the publication's answer around it is not granted with it.
        return call("work_result", { unit: fileRef.replace(/#file=0$/, ""), section: "answer" });
      }
      if (last.role === "toolResult" && last.toolName === "work_result") { bareRefused = last.isError ? text : `read: ${text}`; return say("Read the note."); }
      return say("Done.");
    }
    // A reference written in a message is no grant (§96: a replay's captured brief names historical work it must not
    // read); the refusal says how the unit gets what it needs (C02 on B07b).
    if (initial.startsWith("Work: Late reader")) {
      if (last.role === "user" && /#file=0/.test(text)) return call("work_result", { unit: /work:[0-9]+\/u1@[0-9]+#file=0/.exec(text)![0], limit: 20000 });
      if (last.role === "toolResult" && last.toolName === "work_result") { lateRead = last.isError ? `refused: ${text}` : JSON.parse(text).text; return say("Read the note."); }
      return say("Waiting for the note.");
    }
    if (initial.startsWith("Work: Undeclared reader")) {
      if (last.role === "user") return call("work_result", { unit: fileRef, limit: 20000 });
      if (last.role === "toolResult" && last.toolName === "work_result") { undeclaredRefused = last.isError ? text : `read: ${text}`; return say("Refused."); }
      return say("Done.");
    }
    if (last.role === "user" && text === "Plan the audit") return call("plan_set", { goal: "Audit the fills from a written note", steps: [{ id: "write", title: "Write the audit note", assignee: { kind: "general" }, deliverable: "An audit note file" }, { id: "consume", title: "Read the audit note", assignee: { kind: "general" }, depends_on: ["write"], deliverable: "What the note says" }] });
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("work_start", { plan: "p1", step: "write", title: "Note writer", objective: "Write the fill audit note as a file and return it.", returns: "files" });
    if (last.role === "user" && text.includes('[Work unit u1 "Note writer"')) {
      fileRef = /work:[0-9]+\/u1@[0-9]+#file=0/.exec(text)?.[0] ?? "";
      return call("plan_deliver", { plan: "p1", step: "write", status: "delivered", summary: "The audit note is written.", evidence: [fileRef] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_deliver") return call("work_start", { plan: "p1", step: "consume", title: "Note reader", objective: "Read the audit note you were given." });
    if (last.role === "user" && text === "Probe the note without a grant") return call("work_start", { title: "Undeclared reader", objective: "Read the audit note." });
    if (last.role === "user" && text === "Hand the note over later") return call("work_start", { title: "Late reader", objective: "Wait for the note I will send." });
    const waiting = /\[Work unit (u[0-9]+) "Late reader" done\]/.exec(text);
    if (last.role === "user" && waiting && !lateRead) return call("work_send", { unit: waiting[1]!, message: `The audit note is ${fileRef}; read it.` });
    return say("Recorded.");
  });
  const studio = await openStudio(fixture, models, "work-files-plan");
  try {
    const parent = await studio.conversations.create("Audit");
    const id = conversationId(parent.id)!;
    await studio.conversations.send(parent.id, "Plan the audit");
    for (let i = 0; i < 800 && !bareRefused; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);
    assert.ok(parseWorkFileRef(fileRef), "the writer's report names its exact file");
    const step = (await studio.harness.snapshot(PlanDoc, id, BG))!.plans.p1!.steps.find((item) => item.id === "write")!;
    assert.deepEqual(step.delivery?.evidence, [fileRef], "the step's delivery pins the exact file");
    assert.ok(consumerInput.includes(fileRef), "the dependent Work receives the file reference as its input");
    assert.equal(consumerRead, note, "and reads the exact returned version");
    assert.match(bareRefused, /not declared as an input/, "a file grant does not grant the publication's answer");
    await studio.conversations.send(parent.id, "Probe the note without a grant");
    for (let i = 0; i < 400 && !undeclaredRefused; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);
    assert.match(undeclaredRefused, /not declared as an input/, "a Work without the grant cannot read the file");
    await studio.conversations.send(parent.id, "Hand the note over later");
    for (let i = 0; i < 400 && !lateRead; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);
    assert.match(lateRead, /^refused: [\s\S]*not declared as an input to this work: a unit reads what its plan step's dependencies delivered[\s\S]*ask its starter to send what you need of it/, "a reference in a message is not a grant, and the refusal says what to do");
  } finally {
    await studio.close();
    await fixture.close();
  }
});

test("a Work cancelled mid-reply keeps the file it returned before the stop; the aborted reply's return never settles (§6.15.7 case 5)", async () => {
  const fixture = await startEngine();
  const first = "# Draft A\n\nThe first section, returned before the stop.\n";
  const second = "# Draft B\n\nThe second section, written but never returned.\n";
  const paths: Record<string, string> = {};
  const steps: string[] = [];
  let reached!: () => void, release!: () => void;
  const atGate = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let report = "";
  const located = (text: string) => /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "";
  const models = scriptedModels(async ({ messages, last, text, signal }) => {
    if (JSON.stringify(messages).includes(UNIT)) {
      if (last.role === "user") { steps.push("write-a"); return call("write", { path: "a.md", content: first }); }
      if (last.role === "toolResult" && last.toolName === "write") {
        const name = steps.at(-1) === "write-a" ? "a" : "b";
        paths[name] = located(text); steps.push(`read-${name}`);
        return call("read", { path: paths[name]! });
      }
      if (last.role === "toolResult" && last.toolName === "read") {
        if (steps.at(-1) === "read-a") { steps.push("return-a"); return call("work_return", { main: paths.a! }); }
        // The reply that would return both is still being written when the stop arrives, and comes in late after it.
        reached();
        await Promise.race([gate, new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }))]);
        steps.push(signal?.aborted ? "late-return-both" : "return-both");
        return call("work_return", { main: paths.b!, attachments: [paths.a!] });
      }
      if (last.role === "toolResult" && last.toolName === "work_return") { steps.push("write-b"); return call("write", { path: "b.md", content: second }); }
      return say("Both drafts are returned.");
    }
    if (last.role === "user" && text === "Draft it") return call("work_start", { title: "Drafts", objective: "Write two drafts and return them as files." });
    if (last.role === "user" && text.includes("[Work unit u1")) { report = text; return say("Noted."); }
    return say("Waiting for the drafts.");
  });
  const studio = await openStudio(fixture, models, "work-files-cancel");
  try {
    const made = await studio.conversations.create("Drafts");
    const id = conversationId(made.id)!;
    const parent = await studio.conversations.conversation(made.id);
    await studio.conversations.send(made.id, "Draft it");
    const bounded = (what: string, promise: Promise<unknown>) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} timed out; steps: ${steps.join(" > ")}`)), 20_000))]);
    await bounded("reaching the reply in progress", atGate);
    await bounded("the stop", studio.extensions.work.stop(studio.harness, parent, "u1", "cancel", BG));
    release();
    for (let i = 0; i < 400 && !report; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);

    const record = (await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!;
    assert.equal(record.status, "stopped");
    const unitMessages = (await (await studio.harness.conversation(conversationId(record.conversation)!, BG))!.context(BG)).messages;
    const returns = unitMessages.filter((message) => message.role === "toolResult" && message.toolName === "work_return" && !message.isError);
    assert.equal(steps.at(-1), "late-return-both", "the stop aborted the reply in progress, which still answered late");
    assert.equal(returns.length, 1, "the late reply's work_return never ran");
    const publication = await studio.harness.commit((tx) => tx.entry(record.resultRef!.entry as never), BG);
    const data = publication!.data as { status: string; files?: { name: string; role: string }[] };
    assert.equal(data.status, "stopped");
    assert.deepEqual(data.files?.map((file) => [file.name, file.role]), [["a.md", "main"]], "the file returned before the stop stays with the stopped work");
    assert.match(report, /#file=0 a\.md \(main/);
    assert.doesNotMatch(report, /b\.md/);
    assert.equal(studio.files.read(paths.b!), second, "the unreturned draft stays in the Work's folder, not delivered");
  } finally {
    release();
    await studio.close();
    await fixture.close();
  }
});

test("a restart after a Work returned its file but before its result settled loses nothing and reports once (§6.15.7 case 6)", { timeout: 60_000 }, async () => {
  const fixture = await startEngine();
  const draft = "# Draft\n\nReturned before the restart, settled after it.\n";
  let path = "", restarted = false;
  const reports: string[] = [];
  let reached!: () => void;
  const atGate = new Promise<void>((resolve) => { reached = resolve; });
  const located = (text: string) => /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "";
  const models = scriptedModels(async ({ messages, last, text, signal }) => {
    if (JSON.stringify(messages).includes(UNIT)) {
      if (last.role === "user" && !path) return call("write", { path: "draft.md", content: draft });
      if (last.role === "toolResult" && last.toolName === "write") { path = located(text); return call("read", { path }); }
      if (last.role === "toolResult" && last.toolName === "read") return call("work_return", { main: path });
      if (!restarted) {
        // The final answer is still being written when the Studio stops.
        reached();
        await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
        return say("Written before the stop, never received.");
      }
      return say("The draft is returned.");
    }
    if (last.role === "user" && text === "Draft it") return call("work_start", { title: "Draft", objective: "Write the draft and return it as a file.", returns: "files" });
    if (last.role === "user" && text.includes("[Work unit u1")) { reports.push(text); return say("Noted."); }
    return say("Waiting for the draft.");
  });
  let studio = await openStudio(fixture, models, "work-files-restart");
  try {
    const made = await studio.conversations.create("Draft");
    const id = conversationId(made.id)!;
    await studio.conversations.send(made.id, "Draft it");
    await Promise.race([atGate, new Promise((_, reject) => setTimeout(() => reject(new Error("the unit did not reach its final answer")), 20_000))]);
    await studio.close();
    restarted = true;
    studio = await openStudio(fixture, models, "work-files-restart");
    for (let i = 0; i < 800 && !reports.length; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);

    const record = (await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!;
    assert.equal(record.status, "done", `the restart resumes the work rather than ending it: ${JSON.stringify(record)}`);
    assert.equal(record.publications?.length, 1, "one settlement");
    const publication = await studio.harness.commit((tx) => tx.entry(record.resultRef!.entry as never), BG);
    const data = publication!.data as { text: string; files?: { name: string; role: string; sha256: string }[] };
    assert.deepEqual(data.files?.map((file) => [file.name, file.role]), [["draft.md", "main"]], "the file returned before the restart settles with the result after it");
    assert.equal(data.text, "The draft is returned.");
    assert.equal(reports.length, 1, "one report");
    assert.match(reports[0]!, /#file=0 draft\.md \(main/);
    const entries = (await (await studio.conversations.conversation(made.id)).context(BG)).entries.filter((entry) => entry.kind === "raqs.work-report");
    assert.equal(entries.length, 1, "the parent holds one receipt");
  } finally {
    await studio.close();
    await fixture.close();
  }
});
