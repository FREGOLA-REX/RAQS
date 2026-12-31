import assert from "node:assert/strict";
import { test } from "node:test";
import { askAbout, canAsk, offerAsking, onPassage, passageDraft, takePassage } from "../web/src/ui/askAbout.ts";

const passage = { quote: "Conclusion: the baseline lost\n  5.18%   after costs.", title: "Momentum [after] costs", target: { page: "artifact", params: { id: "output-1" } } } as const;

test("a selected passage becomes a quote under a link to its page, after any draft", () => {
  assert.equal(passageDraft(passage), "About this passage in [Momentum after costs](/artifacts/output-1):\n> Conclusion: the baseline lost\n> 5.18% after costs.\n\n");
  assert.equal(passageDraft(passage, "My question first.  "), "My question first.\n\nAbout this passage in [Momentum after costs](/artifacts/output-1):\n> Conclusion: the baseline lost\n> 5.18% after costs.\n\n");
  const long = passageDraft({ ...passage, quote: "x".repeat(900) });
  assert.ok(long.includes(`> ${"x".repeat(799)}…\n`));
});

test("asking is offered only while the shell registers the page's assistant, and the passage is taken once", () => {
  assert.equal(canAsk(), false);
  askAbout(passage);
  assert.equal(takePassage(), undefined, "nothing is handed over where asking is not offered");
  let opened = 0, offered = 0;
  const stop = offerAsking(() => { opened += 1; });
  const leave = onPassage(() => { offered += 1; });
  askAbout(passage);
  assert.deepEqual([opened, offered], [1, 1]);
  assert.equal(takePassage()?.title, passage.title);
  assert.equal(takePassage(), undefined);
  leave();
  stop();
  assert.equal(canAsk(), false);
});

test("a dragged stretch of a strategy's record reads as its charted days and the change of each line", async () => {
  const { stretchPassage } = await import("../web/src/strategies/stretchReading.ts");
  const points = [{ date: "2024-01-02", strategy: 1, benchmark: 1 }, { date: "2024-03-01", strategy: 1.1, benchmark: 0.95 }, { date: "2024-06-28", strategy: 1.045, benchmark: 1.026 }];
  const stretch = stretchPassage(points, 2, 0, "SSE 50 20-day momentum", "strategy-1");
  assert.equal(stretch.quote, "2024-01-02 to 2024-06-28, as charted: the strategy after costs went from 1.000 to 1.045 (+4.50%); the benchmark from 1.000 to 1.026 (+2.60%).");
  assert.equal(passageDraft(stretch), "About this stretch of the record in [SSE 50 20-day momentum](/strategies/strategy-1):\n> 2024-01-02 to 2024-06-28, as charted: the strategy after costs went from 1.000 to 1.045 (+4.50%); the benchmark from 1.000 to 1.026 (+2.60%).\n\n");
});
