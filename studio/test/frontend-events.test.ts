import assert from "node:assert/strict";
import { test } from "node:test";
import { follow } from "../web/src/api.ts";

function pageFixture(hidden = false) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  const page = Object.assign(new EventTarget(), { hidden });
  Object.defineProperty(globalThis, "document", { configurable: true, value: page });
  return {
    show(value: boolean) { page.hidden = !value; page.dispatchEvent(new Event("visibilitychange")); },
    restore() { if (original) Object.defineProperty(globalThis, "document", original); else Reflect.deleteProperty(globalThis, "document"); },
  };
}

test("a hidden conversation releases its stream and resumes from current events without accepting stale callbacks", () => {
  const page = pageFixture(true), original = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  const sources: { onmessage?: (value: { data: string }) => void; onerror?: () => void; closed: boolean; close(): void }[] = [];
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: class {
    closed = false;
    constructor() { sources.push(this); }
    close() { this.closed = true; }
  } });
  const batches: unknown[][] = [], baselines: boolean[] = []; let failures = 0;
  const stop = follow("/visible-conversation/events", (events, read) => { batches.push(events); baselines.push(Boolean(read?.baseline)); }, () => failures++);
  try {
    assert.equal(sources.length, 0);
    page.show(true);
    sources[0]!.onmessage!({ data: '[{"type":"snapshot","version":1}]' });
    sources[0]!.onmessage!({ data: '[{"type":"live-entry"}]' });
    page.show(false);
    assert.equal(sources[0]!.closed, true);
    page.show(true);
    sources[0]!.onmessage!({ data: '[{"type":"stale"}]' });
    sources[0]!.onerror!();
    sources[1]!.onmessage!({ data: '[{"type":"snapshot","version":2}]' });
    assert.deepEqual(batches, [[{ type: "snapshot", version: 1 }], [{ type: "live-entry" }], [{ type: "snapshot", version: 2 }]]);
    assert.deepEqual(baselines, [true, false, true]);
    assert.equal(failures, 0);
    stop();
    page.show(false); page.show(true);
    assert.equal(sources.length, 2);
    assert.ok(sources.every(source => source.closed));
  } finally { stop(); page.restore(); if (original) Object.defineProperty(globalThis, "EventSource", original); else Reflect.deleteProperty(globalThis, "EventSource"); }
});

test("a suspended poll is aborted and cannot replace the resumed reader's result or cursor", async () => {
  const page = pageFixture(), originalFetch = globalThis.fetch;
  const reads: { url: string; signal: AbortSignal; response: ReturnType<typeof Promise.withResolvers<Response>> }[] = [];
  globalThis.fetch = async (url, options) => {
    const response = Promise.withResolvers<Response>();
    reads.push({ url: String(url), signal: options!.signal!, response });
    return response.promise;
  };
  const batches: unknown[][] = []; let failures = 0;
  const stop = follow("/work/events", events => batches.push(events), () => failures++, "poll");
  const settle = () => new Promise(resolve => setImmediate(resolve));
  try {
    page.show(false);
    assert.equal(reads[0]!.signal.aborted, true);
    page.show(true);
    reads[1]!.response.resolve(new Response(JSON.stringify({ tag: "current", events: [{ type: "current" }] })));
    await settle();
    reads[0]!.response.resolve(new Response(JSON.stringify({ tag: "obsolete", events: [{ type: "obsolete" }] })));
    await settle();
    assert.deepEqual(batches, [[{ type: "current" }]]);
    page.show(false); page.show(true);
    assert.equal(reads[2]!.url, "/work/events?poll=current");
    stop();
    assert.equal(reads[2]!.signal.aborted, true);
    reads[2]!.response.reject(new Error("departed reader"));
    await settle();
    assert.equal(failures, 0);
  } finally { stop(); page.restore(); globalThis.fetch = originalFetch; }
});

test("settled work reads one snapshot without a permanent stream or poll timer and refreshes when visible again", async () => {
  const page = pageFixture(), originalFetch = globalThis.fetch, originalTimeout = globalThis.setTimeout;
  const batches: unknown[][] = []; let reads = 0, timers = 0;
  globalThis.fetch = async () => ++reads === 1 ? new Response(JSON.stringify({ tag: "same", events: [{ type: "snapshot" }] })) : new Response(null, { status: 204 });
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { timers++; return originalTimeout(...args); }) as typeof setTimeout;
  const stop = follow("/settled-work/events", events => batches.push(events), undefined, "snapshot");
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1); assert.equal(timers, 0);
    page.show(false); page.show(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2); assert.equal(timers, 0);
    assert.deepEqual(batches, [[{ type: "snapshot" }], []]);
  } finally { stop(); page.restore(); globalThis.fetch = originalFetch; globalThis.setTimeout = originalTimeout; }
});

function pollingFixture() {
  const originalFetch = globalThis.fetch, originalTimeout = globalThis.setTimeout;
  const eventSource = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  Object.defineProperty(globalThis, "EventSource", { configurable: true, writable: true, value: class { close() {} } });
  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => originalTimeout(callback, delay === 4000 || delay === 1500 ? 0 : delay, ...args)) as typeof setTimeout;
  return () => {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalTimeout;
    if (eventSource) Object.defineProperty(globalThis, "EventSource", eventSource);
    else Reflect.deleteProperty(globalThis, "EventSource");
  };
}

test("an unchanged successful poll clears an earlier connection failure without replacing the timeline", { timeout: 5000 }, async () => {
  const restore = pollingFixture();
  const finished = Promise.withResolvers<void>();
  const batches: unknown[][] = [];
  const baselines: boolean[] = [];
  let reads = 0, failures = 0, stop: (() => void) | undefined;
  // Exercise the real held-stream fallback and poll sequence without wall-clock delays.
  globalThis.fetch = async () => {
    reads++;
    if (reads === 1) return new Response(JSON.stringify({ tag: "record-1", events: [{ type: "snapshot", entries: [] }] }), { status: 200 });
    if (reads === 2) throw new TypeError("controlled poll interruption");
    if (reads > 3) finished.reject(new Error("The healthy unchanged response was not reported"));
    return new Response(null, { status: 204 });
  };
  try {
    stop = follow("/controlled-conversation/events", (events, read) => {
      batches.push(events);
      baselines.push(Boolean(read?.baseline));
      if (!events.length) { stop?.(); finished.resolve(); }
    }, () => { failures++; });
    await finished.promise;
    assert.equal(reads, 3);
    assert.equal(failures, 1);
    assert.deepEqual(batches, [[{ type: "snapshot", entries: [] }], []]);
    assert.deepEqual(baselines, [true, true]);
  } finally {
    stop?.();
    restore();
  }
});

test("ordinary visible poll snapshots remain live while the first read after visibility recovery is a baseline", { timeout: 5000 }, async () => {
  const restore = pollingFixture(), page = pageFixture();
  const finished = Promise.withResolvers<void>();
  const baselines: boolean[] = [];
  let reads = 0, stop: (() => void) | undefined;
  globalThis.fetch = async () => new Response(JSON.stringify({ tag: String(++reads), events: [{ type: "snapshot", entries: [] }] }));
  try {
    stop = follow("/baseline-poll/events", (_events, read) => {
      baselines.push(Boolean(read?.baseline));
      if (baselines.length === 2) { page.show(false); page.show(true); }
      if (baselines.length === 4) { stop?.(); finished.resolve(); }
    }, () => finished.reject(new Error("Unexpected read failure")), "poll");
    await finished.promise;
    assert.deepEqual(baselines, [true, false, true, false]);
  } finally { stop?.(); page.restore(); restore(); }
});

test("a stopped polling reader cannot report a late request failure to its former owner", { timeout: 5000 }, async () => {
  const restore = pollingFixture();
  const response = Promise.withResolvers<Response>(), started = Promise.withResolvers<void>();
  let errors = 0, deliveries = 0;
  globalThis.fetch = () => { started.resolve(); return response.promise; };
  let stop: (() => void) | undefined;
  try {
    // Works in both a fresh held-stream fallback and an already established polling session.
    stop = follow("/another-controlled-conversation/events", () => { deliveries++; }, () => { errors++; });
    await started.promise;
    stop();
    response.reject(new TypeError("late failure after navigation"));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(errors, 0);
    assert.equal(deliveries, 0);
  } finally {
    stop?.();
    restore();
  }
});
