import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchQuery, keep, patchQuery, peek, loadSession, request } from "../web/src/api.ts";

test("a late read shared by two views cannot restore the value from before a successful save", async () => {
  const response = Promise.withResolvers<{ instruction: string }>();
  let reads = 0;
  const query = { key: "acceptance:instruction-save-race", run: () => { reads += 1; return response.promise; } };
  keep(query, { instruction: "before" });
  const first = fetchQuery(query);
  const second = fetchQuery(query);
  keep(query, { instruction: "saved" });
  response.resolve({ instruction: "before" });
  assert.equal(reads, 1);
  assert.deepEqual(await first, { instruction: "saved" });
  assert.deepEqual(await second, { instruction: "saved" });
  assert.deepEqual(peek(query), { instruction: "saved" });
});

test("independent objects keep their own committed values while reads complete out of order", async () => {
  const a = Promise.withResolvers<string>();
  const b = Promise.withResolvers<string>();
  const queryA = { key: "acceptance:object-a", run: () => a.promise };
  const queryB = { key: "acceptance:object-b", run: () => b.promise };
  const readA = fetchQuery(queryA);
  const readB = fetchQuery(queryB);
  keep(queryA, "saved A");
  b.resolve("B");
  a.resolve("old A");
  assert.equal(await readB, "B");
  assert.equal(await readA, "saved A");
  assert.equal(peek(queryB), "B");
  assert.equal(peek(queryA), "saved A");
});

test("a failed refresh leaves its cached original available and allows a later retry", async () => {
  const failed = Promise.withResolvers<string>();
  const query = { key: "acceptance:retry", run: () => failed.promise };
  keep(query, "original");
  const read = fetchQuery(query);
  failed.reject(new Error("offline"));
  await assert.rejects(read, /offline/);
  assert.equal(peek(query), "original");
  assert.equal(await fetchQuery({ ...query, run: async () => "updated" }), "updated");
  assert.equal(peek(query), "updated");
});

test("a field patch preserves a saved value without discarding another row discovered by the shared read", async () => {
  type Row = { id: string; model: string };
  const response = Promise.withResolvers<{ rows: Row[] }>();
  const query = { key: "acceptance:partial-row-update", run: () => response.promise };
  keep(query, { rows: [{ id: "A", model: "old" }] });
  const first = fetchQuery(query), second = fetchQuery(query);
  patchQuery(query, (value) => ({ rows: value.rows.map((row) => row.id === "A" ? { ...row, model: "saved" } : row) }));
  response.resolve({ rows: [{ id: "A", model: "old" }, { id: "B", model: "newly discovered" }] });
  const expected = { rows: [{ id: "A", model: "saved" }, { id: "B", model: "newly discovered" }] };
  assert.deepEqual(await first, expected);
  assert.deepEqual(await second, expected);
  assert.deepEqual(peek(query), expected);
});

test("full replacement and partial updates preserve their actual commit order", async () => {
  const response = Promise.withResolvers<{ count: number }>();
  const query = { key: "acceptance:ordered-cache-updates", run: () => response.promise };
  const reading = fetchQuery(query);
  patchQuery(query, (value) => ({ count: value.count + 2 }));
  keep(query, { count: 10 });
  patchQuery(query, (value) => ({ count: value.count + 1 }));
  response.resolve({ count: 0 });
  assert.deepEqual(await reading, { count: 11 });
});

test("a failing update or a synchronous reader failure cannot poison future reads", async () => {
  const response = Promise.withResolvers<string>();
  const query = { key: "acceptance:cache-update-recovery", run: () => response.promise };
  const reading = fetchQuery(query);
  patchQuery(query, () => { throw new Error("invalid returned shape"); });
  response.resolve("old");
  await assert.rejects(reading, /invalid returned shape/);
  assert.equal(await fetchQuery({ ...query, run: async () => "recovered" }), "recovered");
  const failing = { key: "acceptance:sync-reader-recovery", run: (): Promise<string> => { throw new Error("sync failure"); } };
  await assert.rejects(fetchQuery(failing), /sync failure/);
  assert.equal(await fetchQuery({ ...failing, run: async () => "next read" }), "next read");
});

test("a failed session read does not permanently block later actions or replay a write", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: string[] = [];
  let offline = true;
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
  globalThis.fetch = async (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    if (String(input) === "/api/session") {
      if (offline) throw new Error("temporary offline");
      return new Response(JSON.stringify({ token: "controlled-test-token" }), { status: 200 });
    }
    return new Response(JSON.stringify({ saved: true }), { status: 200 });
  };
  try {
    await assert.rejects(loadSession(true), /temporary offline/);
    offline = false;
    assert.deepEqual(await request("POST", "/api/test-object", { text: "saved once" }), { saved: true });
    assert.deepEqual(calls, ["GET /api/session", "GET /api/session", "POST /api/test-object"]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("an older failed session read cannot clear a newer refresh in flight", async () => {
  const originalFetch = globalThis.fetch;
  const old = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  let reads = 0;
  globalThis.fetch = () => ++reads === 1 ? old.promise : fresh.promise;
  try {
    const earlier = loadSession(true);
    const current = loadSession(true);
    old.reject(new Error("earlier gateway disconnected"));
    await assert.rejects(earlier, /disconnected/);
    assert.equal(loadSession(), current);
    fresh.resolve(new Response(JSON.stringify({ token: "controlled-refreshed-token" }), { status: 200 }));
    assert.equal((await current).token, "controlled-refreshed-token");
    assert.equal(reads, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
