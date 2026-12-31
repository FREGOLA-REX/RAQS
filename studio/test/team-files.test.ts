// Files through a team (§203.1): members return files with their results, a reviewer reads its peer's file under the
// review grant, the judge weighs the main files' text, and the lead forwards the selected file to the team's asker,
// who reads and delivers the exact version.

import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { parseWorkFileRef } from "../src/shared/work-result.ts";
import { TeamDoc } from "../src/team/team.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const NOTES: Record<string, string> = {
  momentum: "# Momentum reading\n\nMOMENTUM_FILE: 20-day returns persist in the report's table on p. 4 (res@r:p4).\n",
  reversal: "# Reversal reading\n\nREVERSAL_FILE: 5-day returns revert in the chart on p. 7 (res@r:p7).\n",
};
const SOURCE = "# Earlier report\n\nThe earlier report compares 20-day momentum and 5-day reversal.\n";
const fileRefs = (text: string) => [...new Set([...text.matchAll(/work:[0-9]+\/u[0-9]+@[0-9]+#file=[0-9]+/g)].map((match) => match[0]))];
const systemText = (messages: readonly Message[]) => messages.filter((message) => message.role === "system")
  .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values(message.sections ?? {})].join("\n")).join("\n");

test("a team's members return files, peers and the judge read them, and the lead forwards the selected file to the asker (§203.1)", async () => {
  const fixture = await startEngine();
  const paths: Record<string, string> = {};
  const peerReads: { unit: string; ref: string; text: string }[] = [];
  let judged = "", finishNote = "", forwarded = "", askerReport = "", askerRead = "", askerRefs: string[] = [];
  let sourceOutput: { id: string; publication: string } | undefined;
  let leadLookup = "", leadRead = "";
  let leadTools: string[] = [], leadScope: string[] = [];
  const models = scriptedModels(({ messages, last, text, tools, scope }) => {
    const system = systemText(messages);
    if (system.includes("You are the independent judge of a research team")) {
      judged = text;
      const blocks = text.split(/(?==== e\d+ by u\d+ \(result\) ===)/);
      const winner = blocks.find((block) => block.includes("MOMENTUM_FILE"))?.match(/=== (e\d+) by/)?.[1] ?? null;
      return call("record_ranking", { ranking: winner ? [{ entry: winner, rank: 1, supported: "its returned note cites the table", problems: "none" }] : [], winner, reasons: "The momentum note cites the table it relies on." });
    }
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:") && text.includes("Team question")) {
        leadTools = tools;
        leadScope = scope;
        return call("lookup", { query: "earlier research report", kinds: ["output"] });
      }
      if (last.role === "toolResult" && last.toolName === "lookup") {
        leadLookup = text;
        return call("output_read", sourceOutput!);
      }
      if (last.role === "toolResult" && last.toolName === "output_read") {
        if (!last.isError) {
          const page = JSON.parse(text);
          assert.equal(page.publication, sourceOutput?.publication);
          leadRead = page.text;
        }
        return call("team_stage", { members: [
          { title: "Momentum reading", brief: "Read the material as a momentum hypothesis; write your reading as a note file and return it." },
          { title: "Reversal reading", brief: "Read the material as a reversal hypothesis; write your reading as a note file and return it." },
        ] });
      }
      if (last.role === "user") return call("team_stage", {});
      if (last.role === "toolResult" && last.toolName === "team_stage") return text.includes("call team_select") ? call("team_select", {}) : say("Waiting for the members.");
      if (last.role === "toolResult" && last.toolName === "team_select") return call("team_finish", { summary: "The momentum reading is better supported by its cited table." });
      if (last.role === "toolResult" && last.toolName === "team_finish") {
        finishNote = text;
        const refs = fileRefs(text);
        return refs.length ? call("work_return", { forward: refs }) : say("Final: momentum, with no file to pass on.");
      }
      if (last.role === "toolResult" && last.toolName === "work_return") { forwarded = text; return say("Final: the momentum reading is better supported; its note is attached."); }
      return say("lead: unexpected");
    }
    if (system.includes("You complete one piece of work handed to you")) {
      const unit = /You are work unit (u\d+)/.exec(system)?.[1] ?? "?";
      const reading = system.includes('"Momentum reading"') ? "momentum" : "reversal";
      if (last.role === "user" && text.includes("Your brief")) return call("write", { path: "reading.md", content: NOTES[reading]! });
      if (last.role === "toolResult" && last.toolName === "write") { paths[unit] = /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? ""; return call("read", { path: paths[unit]! }); }
      if (last.role === "toolResult" && last.toolName === "read") return call("work_return", { main: paths[unit]! });
      if (last.role === "toolResult" && last.toolName === "work_return") return say(`${reading === "momentum" ? "Momentum" : "Reversal"} result: see the returned note.`);
      if (last.role === "user" && text.includes("Team review stage")) return call("board_read", { entries: [...text.matchAll(/e\d+/g)].map((match) => match[0]) });
      if (last.role === "toolResult" && last.toolName === "board_read") {
        const ref = fileRefs(text)[0];
        return ref ? call("work_result", { unit: ref, limit: 20000 }) : say("Review: no file was returned.");
      }
      if (last.role === "toolResult" && last.toolName === "work_result") {
        const page = JSON.parse(text);
        peerReads.push({ unit, ref: page.evidence_ref, text: page.text ?? "" });
        return say("Review: the note's citation supports its direction; the horizon is unstated.");
      }
      return say("member: unexpected");
    }
    // The asker.
    if (last.role === "user" && text === "Publish the earlier research report") {
      return call("write", { path: "notes/earlier-report.md", content: SOURCE });
    }
    if (last.role === "toolResult" && last.toolName === "write") {
      return call("output_submit", { title: "Earlier research report", file: "notes/earlier-report.md" });
    }
    if (last.role === "user" && text.startsWith("Compare two readings")) {
      return call("team_start", { title: "Two readings", question: "Which reading of the report does the evidence support better: momentum or reversal?", topology: "diverge", kind: "work" });
    }
    if (last.role === "user" && text.includes("[Work unit u1")) {
      askerReport = text;
      askerRefs = fileRefs(/^Returned files.*$/m.exec(text)?.[0] ?? "");
      return askerRefs.length ? call("work_result", { unit: askerRefs[0]!, limit: 20000 }) : say("No file came back.");
    }
    if (last.role === "toolResult" && last.toolName === "work_result") { askerRead = JSON.parse(text).text ?? ""; return call("output_submit", { title: "Momentum note", file: askerRefs[0]! }); }
    if (last.role === "toolResult" && last.toolName === "output_submit") return say(last.isError ? `Refused: ${text}` : "Delivered.");
    if (last.role === "toolResult" && last.toolName === "team_start") return say("Team started.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-files");
  try {
    const project = await studio.engine.createProject({ name: "Report readings" });
    const source = await studio.conversations.create("Earlier research", { project: project.id });
    await studio.conversations.send(source.id, "Publish the earlier research report");
    await studio.harness.waitForIdle(BG);
    await studio.extensions.outputs.flush(conversationId(source.id)!);
    const published = (await studio.engine.outputs({ conversation: source.id })).outputs.find(item => item.title === "Earlier research report");
    assert.ok(published?.publication);
    sourceOutput = { id: published.id, publication: published.publication };

    const asker = await studio.conversations.create("Two readings", { project: project.id });
    const id = conversationId(asker.id)!;
    await studio.conversations.send(asker.id, "Compare two readings of the report with a team");
    for (let i = 0; i < 2400 && !askerRead; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await studio.harness.waitForIdle(BG);
    await studio.extensions.outputs.flush(id);

    const unit = (await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!;
    const lead = conversationId(unit.conversation)!;
    const team = (await studio.harness.snapshot(TeamDoc, lead, BG))!;
    assert.ok(leadLookup.includes(sourceOutput.id), leadLookup);
    assert.equal(leadRead, SOURCE);
    assert.ok(leadTools.includes("work_exception"), "the lead can immediately report a defect in the input");
    assert.ok(leadTools.includes("ask_user"), "the lead can immediately request a required decision");
    for (const name of ["output_submit", "write", "work_send", "work_stop"]) assert.ok(!leadScope.includes(name), `the lead cannot use ${name}`);
    const results = team.board.filter((entry) => entry.kind === "result");
    assert.equal(results.length, 2);
    // B: each member's result carries the exact file it returned.
    for (const result of results) {
      const refs = result.refs.filter((ref) => parseWorkFileRef(ref));
      assert.equal(refs.length, 1, `${result.by}'s result names its returned file: ${JSON.stringify(result.refs)}`);
      assert.equal(parseWorkFileRef(refs[0]!)!.owner, String(lead), "a member's file is published to its lead");
    }
    const refOf = (by: string) => results.find((entry) => entry.by === by)!.refs.find((ref) => parseWorkFileRef(ref))!;
    // C: each reviewer read its peer's file, the exact returned version, under the review grant.
    assert.equal(peerReads.length, 2, JSON.stringify(peerReads));
    for (const read of peerReads) {
      const peer = results.find((entry) => entry.by !== read.unit)!;
      assert.equal(read.ref, refOf(peer.by), "a reviewer reads the file of the result it reviews");
      assert.ok(Object.values(NOTES).includes(read.text) && read.text.includes(peer.text.startsWith("Momentum") ? "MOMENTUM_FILE" : "REVERSAL_FILE"));
    }
    // D: the judge read both main files' text beside the members' short results, and selected on it.
    assert.match(judged, /MOMENTUM_FILE/); assert.match(judged, /REVERSAL_FILE/);
    assert.ok(results.every(entry => team.selection?.reads?.some(read => read.source === entry.refs.find(ref => parseWorkFileRef(ref)))));
    const momentum = results.find((entry) => entry.text.startsWith("Momentum"))!;
    assert.equal(team.selection?.winner, momentum.by);
    // The lead is told which files the selected result returned, and forwards exactly those.
    assert.deepEqual(fileRefs(finishNote), [refOf(momentum.by)]);
    assert.match(forwarded, /reading\.md \(main, \d+ bytes, forwarded\)/);
    // The asker receives the forwarded file as the team's own returned file, still credited to the member.
    const publication = await studio.harness.commit((tx) => tx.entry(unit.resultRef!.entry as never), BG);
    const files = (publication!.data as { files: { name: string; role: string; from?: string; producer: { work?: { parent: string; unit: string } } }[] }).files;
    assert.deepEqual(files.map((file) => [file.name, file.role, file.from]), [["reading.md", "main", refOf(momentum.by)]]);
    assert.deepEqual(files[0]!.producer.work, { parent: String(lead), unit: momentum.by }, "the forwarded file keeps its producer");
    assert.equal(askerRefs.length, 1, askerReport);
    assert.ok(results.every((entry) => askerReport.includes(refOf(entry.by))), "the team record shows each member's original file beside its result");
    assert.equal(parseWorkFileRef(askerRefs[0]!)!.owner, String(id), "the asker reads it through its own team's publication");
    assert.equal(askerRead, NOTES.momentum, "the asker reads the exact version the member returned");
    const delivered = (await studio.engine.outputs({ conversation: asker.id })).outputs.find((item) => item.title === "Momentum note");
    assert.ok(delivered, "the asker delivers it");
    assert.equal(studio.files.read((await studio.engine.output(delivered.id)).body!), NOTES.momentum);
  } finally {
    await studio.close();
    await fixture.close();
  }
});
