import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine, zipped } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

for (const action of ["upgrade", "uninstall"] as const) {
  test(`a running Work retains its Skill version while MCP ${action} obeys current grants and exact observed code`, async () => {
    let ready!: () => void, release!: () => void;
    const listed = new Promise<void>((resolve) => { ready = resolve; });
    const proceed = new Promise<void>((resolve) => { release = resolve; });
    let reader = "", listCount = 0, skillText = "", rejection = "", source = "", receipt = "", consumed = "";
    const connector = `mcp-work-${action}-source`, skill = `skill-work-${action}-method`;
    const models = scriptedModels(async ({ messages, last, text }) => {
      const system = getCurrentSystemPrompt(messages) ?? "";
      if (system.includes("You are work unit")) {
        if (last.role === "user") return call("connector_tools", { connector });
        if (last.role === "toolResult" && last.toolName === "connector_tools") {
          assert.ok(!last.isError, text);
          if (++listCount === 1) { ready(); await proceed; return call("skill_read", { skill }); }
          return call("connector_call", { connector, tool: "version", arguments: {} });
        }
        if (last.role === "toolResult" && last.toolName === "skill_read") {
          assert.ok(!last.isError, text); skillText = text;
          return call("connector_call", { connector, tool: "version", arguments: {} });
        }
        if (last.role === "toolResult" && last.toolName === "connector_call") {
          if (last.isError) {
            rejection = text;
            return action === "upgrade" ? call("connector_tools", { connector }) : say("METHOD_1 was retained. Source access was revoked; no source result is asserted.");
          }
          source = text;
          return say(`METHOD_1 was retained. Rediscovered source returned ${text}.`);
        }
      }
      if (last.role === "user" && text === "Delegate the version check") return call("work_start", { title: "Version check", objective: "Read the mounted method and the connector's actual result, preserving their sources.", agent: reader });
      if (last.role === "user" && text === "Read the returned original") return call("work_result", { unit: receipt, section: "answer", limit: 10000 });
      if (last.role === "toolResult" && last.toolName === "work_result") { consumed = text; return say("The exact returned source is retained with its stated limitations."); }
      return say("Waiting for the delegated check.");
    });
    const studio = await openStudio(fixture, models, `mcp-work-${action}`), gateway = await startGateway(studio, { port: 0 });
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json() as any; assert.equal(response.status, 200, JSON.stringify(result)); return result;
    };
    const trace = join(fixture.root, `work-${action}-calls`);
    const install = async (version: number) => {
      const name = `Work ${action}`, agent = `Work ${action} reader`, method = `Work ${action} method`;
      const manifest = { name, version: String(version), skills: ["skills/method"], agents: ["agents/reader.json"], mounts: { [agent]: [method] }, connectors: { [agent]: ["source"] }, mcpServers: { source: { command: "python3", args: ["${plugin_root}/server.py"] } } };
      const server = `import json,sys\nfor line in sys.stdin:\n m=json.loads(line)\n if 'id' not in m: continue\n if m['method']=='initialize': r={'protocolVersion':'2025-06-18','capabilities':{'tools':{}},'serverInfo':{'name':'versions','version':'${version}'}}\n elif m['method']=='tools/list': r={'tools':[{'name':'version','inputSchema':{'type':'object'}}]}\n elif m['method']=='tools/call':\n  with open(${JSON.stringify(trace)},'a') as f: f.write('v${version}\\n')\n  r={'content':[{'type':'text','text':'v${version}'}]}\n else: r={}\n print(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':r}),flush=True)\n`;
      const definition = { name: agent, role: { owns: ["Checking cited source versions"], notOwns: ["Trading"] }, instructions: "Read the granted method and connector results, distinguishing historical from current evidence.", capabilities: ["research"], card: { summary: "Checks source versions", tags: ["evidence"] }, samples: ["Check source versions", "Read the retained method"] };
      return await api("POST", "/api/packages/plugins", { filename: "work.zip", data: zipped({ "plugin.json": JSON.stringify(manifest), "agents/reader.json": JSON.stringify(definition), "skills/method/SKILL.md": `---\nname: ${method}\ndescription: When source versions are checked\n---\nRead and cite the actual source. METHOD_${version}\n`, "server.py": server }) });
    };
    try {
      const installed = await install(1); reader = installed.agents[0].id;
      const { id } = await studio.conversations.create("Delegated version consumer");
      const parent = await studio.conversations.conversation(id);
      await studio.conversations.send(id, "Delegate the version check");
      const timeout = setTimeout(() => release(), 15_000); timeout.unref();
      await Promise.race([listed, delay(15_000, undefined, { ref: false }).then(() => { throw new Error("Work did not reach its actual connector listing"); })]);
      if (action === "upgrade") await install(2);
      else await api("DELETE", `/api/packages/plugins/${installed.id}`);
      clearTimeout(timeout); release();
      for (let tries = 0; tries < 300; tries++) {
        if ((await studio.harness.snapshot(WorkDoc, parent.id, BG))?.units.u1?.status === "done") break;
        await delay(25);
      }
      await studio.harness.waitForIdle(BG);
      const unit = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units.u1!;
      assert.equal(unit.status, "done"); assert.ok(unit.resultRef?.entry);
      assert.match(skillText, /METHOD_1/); assert.doesNotMatch(skillText, /METHOD_2/);
      if (action === "upgrade") {
        assert.match(rejection, /version changed/); assert.equal(source, "v2");
        assert.equal(readFileSync(trace, "utf8"), "v2\n");
      } else {
        assert.match(rejection, /not mounted/); assert.equal(source, ""); assert.equal(existsSync(trace), false);
      }
      receipt = `work:${id}/u1@${unit.resultRef!.entry}`;
      await studio.conversations.send(id, "Read the returned original"); await studio.harness.waitForIdle(BG);
      assert.match(consumed, /METHOD_1/);
      assert.match(consumed, action === "upgrade" ? /v2/ : /access was revoked/);
      if (action === "upgrade") await api("DELETE", `/api/packages/plugins/${installed.id}`);
    } finally { release(); await gateway.close(); await studio.close(); }
  });
}
