import assert from "node:assert/strict";
import { test } from "node:test";
import { streamGate } from "../web/src/chat/streamGate.ts";

test("plain words show as they arrive", () => {
  assert.equal(streamGate("The baseline lost 5.18% after co"), "The baseline lost 5.18% after co");
  assert.equal(streamGate("First paragraph.\n\nSecond, still go"), "First paragraph.\n\nSecond, still go");
});

test("an open code fence waits from where it opened; a closed one shows", () => {
  assert.equal(streamGate("Run this:\n\n```python\nprint(1"), "Run this:");
  assert.equal(streamGate("Run this:\n\n```python\nprint(1)\n```\nThen"), "Run this:\n\n```python\nprint(1)\n```\nThen");
});

test("a table shows once a blank line closes it", () => {
  const head = "Results:\n\n| Strategy | Return |\n|---|---|\n| A | +5.18% |";
  assert.equal(streamGate(head), "Results:");
  assert.equal(streamGate(`${head}\n\nBoth`), `${head}\n\nBoth`);
});

test("emphasis, code marks and links appear only when complete", () => {
  assert.equal(streamGate("It lost **5.18"), "It lost 5.18");
  assert.equal(streamGate("It lost **5.18%** after `cos"), "It lost **5.18%** after cos");
  assert.equal(streamGate("See [the report](/studies/st"), "See");
  assert.equal(streamGate("See [the rep"), "See");
  assert.equal(streamGate("See [the report](/studies/study-1) for"), "See [the report](/studies/study-1) for");
  assert.equal(streamGate("Earlier **bold** stays.\n\nNow **half"), "Earlier **bold** stays.\n\nNow half");
});
