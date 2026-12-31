// One line for each thing that needs the user (platform design §141), read from §170's list. The list, its order and its
// scopes are the host's; this only says what each item is, where it is, and the one action that opens its owner's place.
import type { PageTarget } from "../../../src/shared/pages.ts";
import type { NeedsYou, NeedsYouItem, NeedsYouKind } from "../../../src/shared/needs-you.ts";
import { assetFamily } from "../assets/kinds.ts";
import { reviewEntry } from "../pages/homeReviews.ts";
import { MARK, NEEDS } from "./states.ts";
import { common } from "../i18n/common.ts";
import { locale } from "../i18n/locale.ts";
import { ui } from "../i18n/ui.ts";
import { localizeRuntimeNote, readable } from "./readable.ts";

export type NeedsYouLine = { key: string; kind: NeedsYouKind; icon: string; hue: string; what: string; title: string; where: string | null; action: string; target: PageTarget; fragment?: string; at: number };

const OUTCOME: Record<Extract<NeedsYouItem, { kind: "failed" }>["outcome"], string> = { failed: MARK.failed.label, stopped_wall: ui.needsYou.timeLimit, stopped_tokens: ui.needsYou.usageLimit };
const conversation = (id: string): PageTarget => ({ page: "conversation", params: { id } });

/** What each kind of item asks of the user, in the shared words. */
export const NEEDS_YOU_WHAT: Record<NeedsYouKind, string> = { decide: NEEDS.decision, answer: NEEDS.answer, reply: ui.needsYou.reply, decay: locale === "zh" ? "策略衰减告警" : "Strategy decay alert", failed: ui.needsYou.didNotFinish, new: ui.needsYou.newResult };

export function needsYouLine(item: NeedsYouItem): NeedsYouLine {
  const what = NEEDS_YOU_WHAT[item.kind];
  switch (item.kind) {
    case "decide": {
      // The decision opens where its kind is decided, the same route Home's reviews always took.
      const entry = reviewEntry({ id: item.proposal, asset_id: item.asset_id, asset: item.asset, standing: "waiting", parent: item.parent, source: item.source, created: item.at });
      const hue = assetFamily(item.asset.kind) === "strategy" ? "strategy" : "agent";
      return { key: `decide:${item.proposal}`, kind: item.kind, icon: entry.icon, hue, what: entry.label, title: item.asset.name, where: null, action: entry.action, target: entry.target, ...(entry.fragment ? { fragment: entry.fragment } : {}), at: item.at };
    }
    case "answer":
      return { key: `answer:${item.conversation}:${item.unit}:${item.question.id}`, kind: item.kind, icon: "ask", hue: "accent", what, title: item.question.text, where: item.unit_title === item.title ? item.title : `${item.unit_title} · ${item.title}`, action: ui.needsYou.answerAction, target: conversation(item.conversation), at: item.at };
    case "reply":
      return { key: `reply:${item.conversation}:${item.plan ?? ""}`, kind: item.kind, icon: "chat", hue: "accent", what, title: item.goal, where: item.goal === item.title ? null : item.title, action: ui.needsYou.replyAction, target: conversation(item.conversation), at: item.at };
    case "decay":
      return { key: `decay:${item.strategy}`, kind: item.kind, icon: "chart", hue: "bad", what, title: item.name, where: item.summary ? localizeRuntimeNote(readable(item.summary)) : null, action: locale === "zh" ? "降权或停用" : "Review / retire", target: { page: "strategy", params: { id: item.strategy } }, at: item.at };
    case "failed": {
      const note = item.note ? localizeRuntimeNote(readable(item.note)) : null;
      const where = [OUTCOME[item.outcome], note].filter(Boolean).join(" · ");
      return { key: `failed:${item.schedule.id}`, kind: item.kind, icon: "clock", hue: "bad", what, title: item.schedule.name, where, action: item.conversation ? common.actions.open : ui.needsYou.openSchedules, target: item.conversation ? conversation(item.conversation) : { page: "schedules", params: {} }, at: item.at };
    }
    case "new":
      return { key: `new:${item.conversation}`, kind: item.kind, icon: "check", hue: "good", what, title: item.title, where: item.schedule ? ui.needsYou.from(item.schedule.name) : null, action: ui.needsYou.readAction, target: conversation(item.conversation), at: item.at };
  }
}

/** The items asking for the user's action, and the quieter results that only wait to be read. */
export function needsYouGroups(list: NeedsYou): { attention: NeedsYouLine[]; fresh: NeedsYouLine[]; count: number } {
  const lines = list.items.map(needsYouLine);
  return { attention: lines.filter((line) => line.kind !== "new"), fresh: lines.filter((line) => line.kind === "new"), count: list.counts.decide + list.counts.answer + list.counts.reply + (list.counts.decay ?? 0) + list.counts.failed };
}
