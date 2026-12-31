// A source's original through the gateway (platform design §161): an upload comes back byte for byte as its own type,
// shown inline; an unknown source is a 404 with the engine's reason.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startGateway } from "../src/http/server.ts";
import { type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("an uploaded source's original is served as it was uploaded, and an unknown one is not found", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "resource-original");
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  try {
    const original = "# Broker note\n\nMargins widen in the second half of the year.\n";
    const form = new FormData();
    form.append("file", new Blob([original], { type: "text/markdown" }), "broker note.md");
    const uploaded = await fetch(`${base}/api/resources`, { method: "POST", headers: { "x-raqs-token": gateway.token }, body: form });
    assert.equal(uploaded.status, 200, await uploaded.clone().text());
    const resource = await uploaded.json() as { id: string; original: { format: string; kept: boolean } };
    assert.deepEqual(resource.original, { format: "markdown", kept: true });
    const served = await fetch(`${base}/api/resources/${resource.id}/original`);
    assert.equal(served.status, 200);
    assert.match(served.headers.get("content-type") ?? "", /^text\/markdown/);
    assert.match(served.headers.get("content-disposition") ?? "", /^inline/);
    assert.equal(await served.text(), original);
    const unknown = await fetch(`${base}/api/resources/res-nobody/original`);
    assert.equal(unknown.status, 404);
    assert.equal(((await unknown.json()) as { code: string }).code, "resource_unavailable");
  } finally {
    await gateway.close();
    await studio.close();
  }
});
