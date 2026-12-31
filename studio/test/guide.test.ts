// The getting-started guide (platform design §236): progress follows what is true, a step that only shows where
// something is completes once seen, the card always stays inside the view, stored memory that is broken means nothing
// seen, and every mark points at a control the pages actually mark.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { markOnArrival, nextStep, opensByItself, placeCard, progress, readGuide, stepAfter, STEPS } from "../web/src/ui/guide.ts";

test("a step needing an action is done only by what is true; a showing step also by being seen", () => {
  const nothing = progress({}, []);
  assert.deepEqual(nothing.map((row) => row.done), [false, false, false, false, false]);
  const seenAll = progress({}, ["model", "ask", "follow", "results", "project"]);
  assert.deepEqual(seenAll.map((row) => row.done), [false, false, true, true, true], "seeing the model and ask marks does not sign in or send");
  const real = progress({ model: true, ask: true, project: true }, []);
  assert.deepEqual(real.map((row) => row.done), [true, true, false, false, true]);
});

test("next goes to the first unfinished step after the current one and ends at the last step", () => {
  const rows = progress({ model: true }, []);
  assert.equal(nextStep(rows), 1);
  assert.equal(nextStep(rows, "ask"), 2);
  assert.equal(nextStep(progress({ ask: true }, ["follow"]), "ask"), 3, "a done step ahead is skipped");
  assert.equal(nextStep(progress({}, []), "project"), undefined, "the tour does not wrap back to an unfinished first step");
  assert.equal(nextStep(progress({ model: true, ask: true, project: true }, ["follow", "results"])), undefined);
});

test("from a step's last mark: the next unfinished step, a walk through every step in a replay, Done at the end", () => {
  const all = progress({ model: true, ask: true, project: true }, ["follow", "results"]);
  assert.deepEqual([0, 1, 2, 3, 4].map((at) => stepAfter(all, at)), [1, 2, 3, 4, undefined], "a replay visits every step and ends");
  const some = progress({ ask: true }, ["follow", "model"]);
  assert.equal(stepAfter(some, 0), 3, "done steps ahead are skipped while one is unfinished");
  assert.equal(stepAfter(progress({ ask: true, project: true }, ["follow", "results"]), 4), undefined, "an unfinished first step does not bring the tour back");
});

test("the card goes on the first side with room and never leaves the view", () => {
  const view = { width: 1280, height: 800 }, card = { width: 320, height: 170 };
  assert.equal(placeCard({ x: 400, y: 100, width: 400, height: 80 }, card, view).side, "below");
  assert.equal(placeCard({ x: 400, y: 600, width: 400, height: 80 }, card, view).side, "above");
  assert.equal(placeCard({ x: 10, y: 10, width: 220, height: 780 }, card, view).side, "right");
  assert.equal(placeCard({ x: 900, y: 10, width: 360, height: 780 }, card, view).side, "left");
  assert.equal(placeCard({ x: 0, y: 0, width: 1280, height: 800 }, card, view).side, "inside");
  assert.equal(placeCard(undefined, card, view).side, "center");
  const navItem = { x: 4, y: 126, width: 239, height: 44 };
  assert.equal(placeCard(navItem, card, view).side, "below");
  assert.equal(placeCard(navItem, card, view, "right").side, "right", "a sidebar row takes its card to the right");
  assert.equal(placeCard({ x: 1000, y: 126, width: 270, height: 44 }, card, view, "right").side, "below", "a preferred side without room falls back to the usual order");
  const views = [view, { width: 390, height: 700 }, { width: 300, height: 200 }];
  const targets = [undefined, { x: -50, y: -50, width: 40, height: 40 }, { x: 1200, y: 780, width: 200, height: 100 }, { x: 0, y: 0, width: 2000, height: 2000 }, { x: 100, y: 300, width: 10, height: 10 }];
  for (const size of views) for (const target of targets) {
    const place = placeCard(target, card, size);
    const fits = card.width + 32 <= size.width && card.height + 32 <= size.height;
    if (fits) {
      assert.ok(place.x >= 16 && place.x + card.width <= size.width - 16, `x ${place.x} in ${size.width}`);
      assert.ok(place.y >= 16 && place.y + card.height <= size.height - 16, `y ${place.y} in ${size.height}`);
    } else {
      assert.ok(place.x >= 16 && place.y >= 16, "a view smaller than the card keeps its top-left corner in view");
    }
  }
});

test("stored memory that is missing, broken or of another shape means nothing seen, hidden or started", () => {
  for (const raw of [null, "", "{", "null", "[]", "42", '"x"', '{"hidden":"yes","seen":"model","started":1}']) assert.deepEqual(readGuide(raw), { hidden: false, seen: [], started: false }, String(raw));
  assert.deepEqual(readGuide('{"hidden":true,"seen":["follow","nope","follow",3,"results"],"started":true}'), { hidden: true, seen: ["follow", "results"], started: true });
  assert.deepEqual(readGuide('{"seen":[]}'), { hidden: false, seen: [], started: false }, "memory written before the tour could start by itself");
});

test("the tour opens by itself once, only in an empty workspace", () => {
  const blank = { hidden: false, seen: [], started: false };
  assert.equal(opensByItself(blank, { conversations: 0, projects: 0 }), true);
  assert.equal(opensByItself({ ...blank, started: true }, { conversations: 0, projects: 0 }), false, "once");
  assert.equal(opensByItself({ ...blank, hidden: true }, { conversations: 0, projects: 0 }), false, "hidden");
  assert.equal(opensByItself({ ...blank, seen: ["follow"] }, { conversations: 0, projects: 0 }), false, "already toured");
  assert.equal(opensByItself(blank, { conversations: 1, projects: 0 }), false, "a workspace in use only shows the list");
  assert.equal(opensByItself(blank, { conversations: 0, projects: 2 }), false);
});

test("a mark pointing at a link hands over to the next mark on that page, and only then", () => {
  const byId = (id: string) => STEPS.find((step) => step.id === id)!;
  assert.equal(markOnArrival(byId("model"), 0, "settings"), 1);
  assert.equal(markOnArrival(byId("model"), 0, "home"), undefined);
  assert.equal(markOnArrival(byId("model"), 1, "home"), undefined, "the last mark hands over to nothing");
  assert.equal(markOnArrival(byId("results"), 0, "documents"), 1);
  assert.equal(markOnArrival(byId("project"), 0, "projects"), 1);
  assert.equal(markOnArrival(byId("ask"), 0, "home"), undefined, "a mark with its own page is not a link to the next one");
  for (const step of STEPS) step.marks.forEach((mark, index) => {
    if (!mark.page) assert.ok(step.marks[index + 1]?.page, `${step.id}: a mark without a page is followed by the mark on the page it links to`);
  });
});

test("every mark points at a control a page marks, and its words stay short", () => {
  const sources = ["App.tsx", "pages/Home.tsx", "pages/Settings.tsx", "pages/Projects.tsx", "pages/Documents.tsx", "chat/Conversation.tsx", "chat/TaskCard.tsx"]
    .map((file) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8")).join("\n");
  for (const step of STEPS) {
    assert.ok(step.marks.length >= 1 && step.marks.length <= 3, `${step.id}: one to three marks`);
    assert.ok(step.hint.split(" ").length <= 10, `${step.id}: hint "${step.hint}"`);
    for (const mark of step.marks) {
      const guide = /^\[data-guide="([a-z-]+)"\]$/.exec(mark.target)?.[1];
      const marked = guide === undefined ? null : guide.startsWith("nav-") ? /data-guide=\{`nav-\$\{item\.page\}`\}/.test(sources) : sources.includes(`data-guide="${guide}"`);
      const other = mark.target === "#model-accounts" ? sources.includes('id="model-accounts"') : mark.target === "[data-task-card]" ? sources.includes("data-task-card=") : null;
      assert.ok(marked ?? other, `${step.id}: ${mark.target} is marked on a page`);
      for (const words of [mark.body, mark.missing ?? ""]) for (const sentence of words.split(/(?<=\.)\s+/).filter(Boolean)) assert.ok(sentence.split(" ").length <= 20, `${step.id}: "${sentence}" is over 20 words`);
    }
  }
});
