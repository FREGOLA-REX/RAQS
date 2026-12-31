import assert from "node:assert/strict";
import { test } from "node:test";
import { ASIDE, besideShare, CONTENTS, foldersOf, PANE_MIN, released, sanitize, SIDEBAR, stepped } from "../web/src/pages/readingLayout.ts";

// The project's reading layout (platform design §131 addendum): seams that stay in their limits, close only when let go
// under their threshold, move by keyboard in the direction the arrow points, and a stored layout from an older build
// that cannot break the page.
test("a seam keeps its column within limits and closes only when let go under the threshold", () => {
  assert.equal(released(360, CONTENTS, CONTENTS.closeBelow), 360);
  assert.equal(released(900, CONTENTS, CONTENTS.closeBelow), CONTENTS.max);
  // Between the threshold and the minimum the column stays, at its minimum.
  assert.equal(released(180, CONTENTS, CONTENTS.closeBelow), CONTENTS.min);
  assert.equal(released(150, CONTENTS, CONTENTS.closeBelow), null);
  // A column that cannot close stops at its minimum.
  assert.equal(released(40, { min: PANE_MIN, max: 800 }), PANE_MIN);
  // When the room left is under the minimum, the minimum wins over the maximum.
  assert.equal(released(500, { min: 200, max: 120 }), 200);
});

test("arrows move the seam the way they point, whichever side the column is on", () => {
  // The contents are left of their seam: Right widens them.
  assert.equal(stepped(280, "ArrowRight", false, 1, CONTENTS), 296);
  assert.equal(stepped(280, "ArrowLeft", true, 1, CONTENTS), 216);
  // The side column is right of its seam: Left widens it.
  assert.equal(stepped(300, "ArrowLeft", false, -1, ASIDE), 316);
  assert.equal(stepped(300, "ArrowRight", false, -1, ASIDE), 284);
  assert.equal(stepped(300, "Home", false, -1, ASIDE), ASIDE.min);
  assert.equal(stepped(300, "End", false, -1, ASIDE), ASIDE.max);
  assert.equal(stepped(300, "ArrowDown", false, -1, ASIDE), undefined);
});

test("two readers each keep their minimum whatever share was saved", () => {
  assert.equal(besideShare(0.5, 1100), 0.5);
  assert.equal(besideShare(0.9, 1000), 1 - PANE_MIN / 1000);
  assert.equal(besideShare(0.05, 1000), PANE_MIN / 1000);
  assert.equal(besideShare(0.7, 500), 0.5);
});

test("a stored layout out of range or of the wrong kind falls back", () => {
  assert.deepEqual(sanitize(null), sanitize({}));
  const kept = sanitize({ sidebar: 300, contents: 320, contentsHidden: true, share: 0.4, aside: 260, asides: { Sources: false, Versions: true } });
  assert.deepEqual(kept, { sidebar: 300, contents: 320, contentsHidden: true, share: 0.4, aside: 260, asides: { Sources: false, Versions: true } });
  // The sidebar's width stays within what Codex's and Claude's allow; anything else falls back to its default.
  assert.equal(sanitize({ sidebar: 9000 }).sidebar, SIDEBAR.max);
  assert.equal(sanitize({ sidebar: "wide" }).sidebar, SIDEBAR.initial);
  const odd = sanitize({ contents: 9000, contentsHidden: "yes", share: 3, aside: "wide", asides: { Sources: "open", Contents: true } });
  assert.equal(odd.contents, CONTENTS.max);
  assert.equal(odd.contentsHidden, false);
  assert.equal(odd.share, 0.5);
  assert.equal(odd.aside, ASIDE.initial);
  assert.deepEqual(odd.asides, { Contents: true });
  assert.deepEqual(sanitize({ asides: ["Sources"] }).asides, {});
});

test("the trail names each folder holding an item, outermost first, and none at the root", () => {
  assert.deepEqual(foldersOf(""), []);
  assert.deepEqual(foldersOf("Round 1"), ["Round 1"]);
  assert.deepEqual(foldersOf("Round 1/References/Brokers"), ["Round 1", "Round 1/References", "Round 1/References/Brokers"]);
});
