// The getting-started guide (platform design §236): five steps to a first result, each shown on the real page with a
// spotlight on the control it names. The pure parts live here (steps, progress, card placement, what the viewer has
// seen); Guide.tsx draws them.

import type { PageTarget } from "../../../src/shared/pages.ts";
import { guide as copy } from "../i18n/guide.ts";

export type StepId = "model" | "ask" | "follow" | "results" | "project";

/** One spotlight: the page to open first (none: stay where the viewer is), the element it points at, and its words. */
export type Mark = {
  page?: PageTarget | "latest-conversation";
  /** A CSS selector for the real control; the last visible match is used. */
  target: string;
  title: string;
  body: string;
  /** Said instead of `body` when the control is not on the page (no Task yet, a narrow screen). */
  missing?: string;
  /** The side tried first, for a control in a narrow column (the sidebar) where the card below would cover its neighbours. */
  prefer?: Side;
};

/** `seenCounts`: the step only shows where something is, so having seen its marks completes it. The other steps are
 * done only by what is true (an account signed in, a message sent). */
export type Step = { id: StepId; title: string; hint: string; doneHint: string; seenCounts: boolean; marks: readonly Mark[] };

const home: PageTarget = { page: "home", params: {} };

export const STEPS: readonly Step[] = [
  {
    id: "model", title: copy.steps.model.title, hint: copy.steps.model.hint, doneHint: copy.steps.model.doneHint, seenCounts: false,
    marks: [
      { target: '[data-guide="nav-settings"]', prefer: "right", title: copy.steps.model.title, ...copy.steps.model.open },
      { page: { page: "settings", params: {} }, target: "#model-accounts", ...copy.steps.model.provider },
    ],
  },
  {
    id: "ask", title: copy.steps.ask.title, hint: copy.steps.ask.hint, doneHint: copy.steps.ask.doneHint, seenCounts: false,
    marks: [
      { page: home, target: '[data-guide="composer"]', ...copy.steps.ask.composer },
      { page: home, target: '[data-guide="mode"]', ...copy.steps.ask.mode },
      { page: home, target: '[data-guide="examples"]', ...copy.steps.ask.examples },
    ],
  },
  {
    id: "follow", title: copy.steps.follow.title, hint: copy.steps.follow.hint, doneHint: copy.steps.follow.doneHint, seenCounts: true,
    marks: [
      { page: "latest-conversation", target: "[data-task-card]", title: copy.steps.follow.title, ...copy.steps.follow.card },
      { page: "latest-conversation", target: '[data-guide="reply"]', ...copy.steps.follow.reply },
    ],
  },
  {
    id: "results", title: copy.steps.results.title, hint: copy.steps.results.hint, doneHint: copy.steps.results.doneHint, seenCounts: true,
    marks: [
      { target: '[data-guide="nav-documents"]', prefer: "right", title: copy.steps.results.title, ...copy.steps.results.open },
      { page: { page: "documents", params: { type: "artifacts" } }, target: '[data-guide="documents"]', ...copy.steps.results.result },
    ],
  },
  {
    id: "project", title: copy.steps.project.title, hint: copy.steps.project.hint, doneHint: copy.steps.project.doneHint, seenCounts: true,
    marks: [
      { target: '[data-guide="nav-projects"]', prefer: "right", title: copy.steps.project.title, ...copy.steps.project.open },
      { page: { page: "projects", params: {} }, target: '[data-guide="new-project"]', ...copy.steps.project.start },
    ],
  },
];

/** A mark with no page of its own points at a link to the next mark's page. When the viewer is on that page (they
 * clicked the link, or were there already), the next mark is the one to show. */
export function markOnArrival(step: Step, mark: number, page: string): number | undefined {
  const next = step.marks[mark + 1];
  if (step.marks[mark]?.page || !next?.page) return undefined;
  return (next.page === "latest-conversation" ? "conversation" : next.page.page) === page ? mark + 1 : undefined;
}

/** The tour opens by itself once, in a workspace with nothing in it yet; a workspace already in use only shows the list. */
export function opensByItself(memory: GuideMemory, workspace: { conversations: number; projects: number }): boolean {
  return !memory.hidden && !memory.started && memory.seen.length === 0 && workspace.conversations === 0 && workspace.projects === 0;
}

/** What is true now, by step: an account signed in, a message sent, a project made. */
export type Signals = Partial<Record<StepId, boolean>>;
export type StepRow = { id: StepId; done: boolean };

/** Authoritative model-readiness snapshot from `GET /api/auth`, matching `conversations.ts:requireSignIn`. */
export type AuthStatus = {
  ready?: boolean;
  model?: { provider: string; modelId?: string };
  providers?: readonly { id: string; signedIn: boolean }[];
};

/** Single authoritative model-ready check shared by `Guide.tsx` and tests (RAQS-UX-001):
 * never marks "Connect a model" complete when the active model's provider is unsigned (even if another CLI is installed). */
export function isModelReady(auth: AuthStatus | undefined): boolean {
  if (!auth) return false;
  if (typeof auth.ready === "boolean") return auth.ready;
  const active = auth.model?.provider;
  if (active) {
    if (active === "local") return true;
    return Boolean(auth.providers?.some((provider) => provider.id === active && provider.signedIn));
  }
  return Boolean(auth.providers?.some((provider) => provider.signedIn));
}

export function progress(signals: Signals, seen: readonly StepId[]): StepRow[] {
  return STEPS.map((step) => ({ id: step.id, done: Boolean(signals[step.id]) || (step.seenCounts && seen.includes(step.id)) }));
}

/** The first unfinished step after `after` (from the start without one). The tour only goes forward, so it ends at the
 * last step; a step left unfinished behind it stays on the list. */
export function nextStep(rows: readonly StepRow[], after?: StepId): number | undefined {
  const from = after ? rows.findIndex((row) => row.id === after) : -1;
  const index = rows.findIndex((row, at) => at > from && !row.done);
  return index < 0 ? undefined : index;
}

/** Where Next goes from a step's last mark: the next unfinished step; once every step is done (a replay), the following
 * step in order. `rows` already count the current step as seen. */
export function stepAfter(rows: readonly StepRow[], current: number): number | undefined {
  if (rows.every((row) => row.done)) return current + 1 < rows.length ? current + 1 : undefined;
  return nextStep(rows, rows[current]?.id);
}

export type Box = { x: number; y: number; width: number; height: number };
export type Size = { width: number; height: number };
export type Side = "below" | "above" | "right" | "left" | "inside" | "center";
export type Placement = { x: number; y: number; side: Side };

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

/** Where the card goes beside its target: below, above, right or left (`prefer` first), the first side with room for all
 * of it; over the target's top corner when the target fills the view; in the middle when there is no target. Always
 * inside the view. */
export function placeCard(target: Box | undefined, card: Size, view: Size, prefer?: Side, gap = 14, margin = 16): Placement {
  const maxX = view.width - card.width - margin, maxY = view.height - card.height - margin;
  if (!target) return { x: clamp((view.width - card.width) / 2, margin, maxX), y: clamp((view.height - card.height) / 2, margin, maxY), side: "center" };
  const alongX = clamp(target.x, margin, maxX), alongY = clamp(target.y + target.height / 2 - card.height / 2, margin, maxY);
  const sides: [Side, number, number, boolean][] = [
    ["below", alongX, target.y + target.height + gap, target.y + target.height + gap + card.height <= view.height - margin],
    ["above", alongX, target.y - gap - card.height, target.y - gap - card.height >= margin],
    ["right", target.x + target.width + gap, alongY, target.x + target.width + gap + card.width <= view.width - margin],
    ["left", target.x - gap - card.width, alongY, target.x - gap - card.width >= margin],
  ];
  const fits = sides.find((side) => side[0] === prefer && side[3]) ?? sides.find((side) => side[3]);
  // A target partly out of the view could put the card past the edge on a side that otherwise has room.
  if (fits) return { x: clamp(fits[1], margin, maxX), y: clamp(fits[2], margin, maxY), side: fits[0] };
  return { x: clamp(target.x + target.width - card.width - gap, margin, maxX), y: clamp(Math.max(target.y, margin) + gap, margin, maxY), side: "inside" };
}

/** What this browser remembers: whether the list is hidden, the steps whose marks were all seen, and whether the tour
 * has started (by itself or by Show me), so it opens by itself only once. */
export type GuideMemory = { hidden: boolean; seen: StepId[]; started: boolean };
export const GUIDE_KEY = "raqs.guide";
const IDS = new Set<string>(STEPS.map((step) => step.id));
const NOTHING: GuideMemory = { hidden: false, seen: [], started: false };

/** A stored value that is missing, unreadable or of another shape means nothing was seen, hidden or started. */
export function readGuide(raw: string | null): GuideMemory {
  try {
    const value: unknown = raw ? JSON.parse(raw) : undefined;
    if (!value || typeof value !== "object") return NOTHING;
    const { hidden, seen, started } = value as { hidden?: unknown; seen?: unknown; started?: unknown };
    const ids = Array.isArray(seen) ? seen.filter((id): id is StepId => typeof id === "string" && IDS.has(id)) : [];
    return { hidden: hidden === true, seen: [...new Set(ids)], started: started === true };
  } catch {
    return NOTHING;
  }
}
