// What needs the user (platform design §170), derived each time from the owners that hold each state: proposals and
// their standing, a unit's open question, a request's work state, a schedule's runs and a conversation's unread mark.
// Nothing is stored for it. The gateway reads the records; Home, the sidebar, a conversation's tray and a project's
// overview show the same list at their scope; this derivation is the one place that decides what is on it.

export type NeedsYouKind = "decide" | "answer" | "reply" | "decay" | "failed" | "new";
/** The order the list keeps: what the user decides, what work waits to hear from them, decaying strategies, what failed, what is new. */
export const NEEDS_YOU_KINDS: readonly NeedsYouKind[] = ["decide", "answer", "reply", "decay", "failed", "new"];

type Place = { conversation: string; title: string; project: string | null };
type Asset = { kind: string; name: string };
export type NeedsYouQuestion = { id: number; text: string; options: string[]; recommended?: string; why?: string; needsUser?: boolean };
export type NeedsYouItem =
  /** A proposal waiting for the user's decision, with what Home routes it by. */
  | { kind: "decide"; proposal: string; asset_id: string; asset: Asset; parent: Asset | null; source: string; at: number; projects: string[] }
  /** A work unit's question waiting at this conversation. */
  | (Place & { kind: "answer"; unit: string; unit_title: string; question: NeedsYouQuestion; at: number })
  /** A request whose work waits on the user with no unit question in it: a blocked step, or its plan left unfinished. */
  | (Place & { kind: "reply"; plan: string | null; goal: string; at: number })
  /** An adopted strategy showing statistically significant forward performance decay (GAP-Q-06). */
  | { kind: "decay"; conversation: null; title: string; project: string | null; strategy: string; name: string; position: string; recommended_action: string; summary: string; at: number; projects: string[] }
  /** A schedule whose latest run failed or was stopped; a data refresh has no conversation. */
  | ((Place | { conversation: null; title: string; project: string | null }) & { kind: "failed"; schedule: { id: string; name: string }; outcome: "failed" | "stopped_wall" | "stopped_tokens"; note: string | null; at: number })
  /** A conversation with something finished in it since the user last opened it. */
  | (Place & { kind: "new"; schedule: { id: string; name: string } | null; at: number });
/** `by_project`: how many items wait in each project (§193 P7), for the project switcher and the rail; an item counts in
 * every project it belongs to, and one in none counts in none. */
export type NeedsYou = { items: NeedsYouItem[]; counts: Record<Exclude<NeedsYouKind, "decay">, number> & { decay?: number }; by_project: Record<string, number> };

export type NeedsYouRecords = {
  conversations: readonly { id: string; title: string; project?: string; archived: boolean; unread?: boolean; updated: number }[];
  proposals: readonly { id: string; asset_id: string; asset: Asset; parent: Asset | null; source: string; created: number; standing: string; learned_from?: readonly { conversation: string }[] }[];
  /** Open questions of each conversation's own units (a relayed question is open only where it waits). */
  questions: readonly { conversation: string; plan: string | null; unit: string; title: string; question: NeedsYouQuestion & { asked: number } }[];
  /** Each conversation's requests with their work state, as the project's work rows read them. */
  work: readonly { conversation: string; plan: string | null; goal: string; state: string; task_status?: "planned" | "working" | "needs_you" | "blocked" | "awaiting_acceptance" | "completed" | "completed_with_limits" | "paused" | "cancelled"; updated: number }[];
  schedules: readonly { id: string; name: string; kind: "refresh" | "request"; conversation?: string; runs: readonly { n: number; due: number; started?: number; ended?: number; outcome: string; note?: string }[] }[];
  /** Adopted strategies whose live forward tracking crossed a decay threshold (GAP-Q-06 / W3-RQ2-P2-03). */
  decayingStrategies?: readonly { strategy: string; name: string; position: string; recommended_action?: string; summary?: string; at?: number; project?: string | null; projects?: readonly string[] }[];
  /** The projects each study belongs to, for a proposal made from one (§193 P7); left out, a proposal's projects are
   * only those of the conversations it was learned in. */
  studyProjects?: Readonly<Record<string, readonly string[]>>;
};
/** Everything not archived; one project (its conversations, and proposals from its studies or learned in it); one
 * conversation, archived or not. */
export type NeedsYouScope = { project: string; studies: readonly string[] } | { conversation: string } | Record<string, never>;

const STOPPED = new Set(["failed", "stopped_wall", "stopped_tokens"]);

export function needsYouOf(records: NeedsYouRecords, scope: NeedsYouScope = {}): NeedsYou {
  const listed = records.conversations.filter((item) => ("conversation" in scope ? item.id === scope.conversation : !item.archived && (!("project" in scope) || item.project === scope.project)));
  const places = new Map(listed.map((item) => [item.id, { conversation: item.id, title: item.title, project: item.project ?? null }]));
  const scheduleOf = new Map(records.schedules.flatMap((schedule) => (schedule.conversation ? [[schedule.conversation, schedule] as const] : [])));
  const projectOf = new Map(records.conversations.map((item) => [item.id, item.project]));
  const proposalProjects = (item: NeedsYouRecords["proposals"][number]) =>
    [...new Set([...(records.studyProjects?.[item.source] ?? []), ...(item.learned_from ?? []).flatMap((source) => projectOf.get(source.conversation) ?? [])])].sort();
  const ownedProposal = (item: NeedsYouRecords["proposals"][number]) =>
    "conversation" in scope ? (item.learned_from ?? []).some((source) => source.conversation === scope.conversation)
    : "project" in scope ? scope.studies.includes(item.source) || (item.learned_from ?? []).some((source) => places.has(source.conversation))
    : true;
  const decide: NeedsYouItem[] = records.proposals
    .filter((item) => item.standing === "waiting" && ownedProposal(item))
    .map((item) => ({ kind: "decide" as const, proposal: item.id, asset_id: item.asset_id, asset: item.asset, parent: item.parent, source: item.source, at: item.created, projects: proposalProjects(item) }));
  const answer: NeedsYouItem[] = records.questions.flatMap((item) => {
    const place = places.get(item.conversation);
    const { asked, ...question } = item.question;
    return place ? [{ ...place, kind: "answer" as const, unit: item.unit, unit_title: item.title, question, at: asked }] : [];
  });
  // A request waits on the user through a unit's question (listed above) or by itself: one line, not both.
  const request = (conversation: string, plan: string | null) => `${conversation}#${plan ?? ""}`;
  const asking = new Set(records.questions.map((item) => request(item.conversation, item.plan)));
  const reply: NeedsYouItem[] = records.work.flatMap((row) => {
    const place = places.get(row.conversation);
    // `task_status` is authoritative for Plan rows. `state` remains a compatibility fallback for legacy standalone rows.
    const needsAnswer = row.task_status ? row.task_status === "needs_you" : row.state === "needs_you";
    return place && needsAnswer && !asking.has(request(row.conversation, row.plan)) ? [{ ...place, kind: "reply" as const, plan: row.plan, goal: row.goal, at: row.updated }] : [];
  });
  const unread = new Set(listed.filter((item) => item.unread).map((item) => item.id));
  const failed: NeedsYouItem[] = records.schedules.flatMap((schedule): NeedsYouItem[] => {
    // Its latest settled run: one that ran and ended, not one still running or skipped.
    const last = schedule.runs.filter((run) => run.outcome !== "running" && run.outcome !== "skipped").sort((a, b) => (a.ended ?? a.started ?? a.due) - (b.ended ?? b.started ?? b.due) || a.n - b.n).at(-1);
    if (!last || !STOPPED.has(last.outcome)) return [];
    const base = { kind: "failed" as const, schedule: { id: schedule.id, name: schedule.name }, outcome: last.outcome as "failed" | "stopped_wall" | "stopped_tokens", note: last.note ?? null, at: last.ended ?? last.started ?? last.due };
    if (schedule.kind === "refresh" || !schedule.conversation) return "conversation" in scope || "project" in scope ? [] : [{ ...base, conversation: null, title: schedule.name, project: null }];
    // A request schedule's failure is the user's until they open the conversation it ran in.
    const place = places.get(schedule.conversation);
    return place && unread.has(schedule.conversation) ? [{ ...place, ...base }] : [];
  });
  const decay: NeedsYouItem[] = (records.decayingStrategies ?? [])
    .filter((item) => {
      if ("conversation" in scope) return false;
      if ("project" in scope) {
        return item.project === scope.project || Boolean(item.projects?.includes(scope.project));
      }
      return true;
    })
    .map((item) => ({
      kind: "decay" as const,
      conversation: null,
      title: item.name,
      project: ("project" in scope ? scope.project : item.project ?? item.projects?.[0] ?? null),
      strategy: item.strategy,
      name: item.name,
      position: item.position,
      recommended_action: item.recommended_action ?? "deweight_or_retire",
      summary: item.summary ?? `Live forward performance of ${item.name} dropped below its historical range`,
      at: item.at ?? Date.now(),
      projects: [...new Set([...(item.projects ?? []), ...(item.project ? [item.project] : [])])].sort(),
    }));
  const listedAbove = new Set([...answer, ...reply, ...failed].map((item) => ("conversation" in item ? item.conversation : null)));
  const fresh: NeedsYouItem[] = listed.filter((item) => item.unread && !listedAbove.has(item.id)).map((item) => {
    const schedule = scheduleOf.get(item.id);
    return { ...places.get(item.id)!, kind: "new" as const, schedule: schedule ? { id: schedule.id, name: schedule.name } : null, at: item.updated };
  });
  const oldest = (a: NeedsYouItem, b: NeedsYouItem) => a.at - b.at;
  const newest = (a: NeedsYouItem, b: NeedsYouItem) => b.at - a.at;
  const groups: Record<NeedsYouKind, NeedsYouItem[]> = { decide: decide.sort(oldest), answer: answer.sort(oldest), reply: reply.sort(oldest), decay: decay.sort(oldest), failed: failed.sort(newest), new: fresh.sort(newest) };
  const items = NEEDS_YOU_KINDS.flatMap((kind) => groups[kind]);
  const by_project: Record<string, number> = {};
  for (const item of items) for (const project of item.kind === "decide" || item.kind === "decay" ? item.projects : item.project ? [item.project] : []) by_project[project] = (by_project[project] ?? 0) + 1;
  const counts = {
    decide: groups.decide.length,
    answer: groups.answer.length,
    reply: groups.reply.length,
    ...(groups.decay.length ? { decay: groups.decay.length } : {}),
    failed: groups.failed.length,
    new: groups.new.length,
  };
  return { items, counts, by_project };
}
