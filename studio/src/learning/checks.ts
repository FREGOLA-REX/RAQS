// The platform's checks on what learning and research propose, before anything reaches the user. Each new candidate gets
// a quality review in the background, on learning's evaluator. A learned candidate that passes is then replayed
// (./replay.ts, platform design §39.4), each step only if the one before passed: on each piece of work it was learned
// from (up to three), on a held-out case of the same problem, and on work that went well with the same assets. One a
// replay shows did not fix what went wrong, or made what worked worse, is checked as not passed; so is one whose study
// rested on the evaluator's reading alone and whose held-out replay did not show the fix. One that passes waits for the
// user's decision. One with problems its author can fix goes back for a revision, at most twice, and the
// revision replaces it; whether a candidate is worth having is never the checks' call. A learned candidate still short
// of the bar after that, or a strategy that misses it, is not offered but stays visible, and the user can adopt it
// anyway. Builds from Agent Builder and the user's own imports are not candidates of this kind: they have their own
// checks or are the user's own act.

import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { EngineClient, ProposalItem } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import type { ModelChoice } from "../models/index.ts";
import { ModelBudgetError } from "../models/budgets.ts";
import { reviewProposal } from "./learning.ts";
import { JUDGED } from "./gate.ts";
import type { ReplayRole } from "../engine/client.ts";
import type { ReplayVerdict } from "./replay.ts";
import { MAINTAINER } from "../agent/maintainer.ts";
import { PLANNER } from "../agent/planner.ts";
import { playbookId } from "../agents/roster.ts";
import { LEARNED_KINDS } from "../shared/asset-kinds.ts";

/** What a candidate is replayed on: the work its study read, the one held out, work that went well, and whether the study
 * rested on more than the evaluator's reading (the user's words or a host fact). */
/** `told`: work whose failure a revision was told, replayed as a check (§50). */
export type ReplayPlan = { sources: string[]; held: string | null; protect: string[]; grounded: boolean; told?: string[] };
/** Source replays a candidate gets, at most; with the held-out case, the most that can show a fix. */
const SOURCES = 3;
export const SHOWN = SOURCES + 1;

const log = logger("checks");

const IDLE_MS = 20_000;
const BACKOFF_MS = 60_000;
/** Reviews tried per candidate before it is left for a later start. */
const ATTEMPTS = 3;
/** Revisions a learned candidate gets before it is left for the user as it is. */
export const REVISIONS = 2;
const LEARNED = new Set([...LEARNED_KINDS].filter((kind) => kind !== "agent"));

/** What is revised after a failed review: every learned candidate, including usercard and new members (§49.13). */
const REVISED = LEARNED_KINDS;

export class ProposalChecks {
  private readonly engine: EngineClient;
  private readonly models: Models;
  private readonly modelsFor: (proposal: ProposalItem) => Promise<Models>;
  private readonly model: () => ModelChoice;
  private readonly revise: (proposal: ProposalItem, objective?: string) => Promise<boolean>;
  /** Replays one candidate, or a joint pair (`partner`, platform design §40.4) with both in place. */
  private readonly replay: (proposal: ProposalItem, capture: string, role: ReplayRole, partner?: ProposalItem) => Promise<ReplayVerdict>;
  private readonly plan: (proposal: ProposalItem) => Promise<ReplayPlan>;
  /** How many source and held-out replays must show the fix, from the replay judge's measured noise (§44.3): "unfit"
   * when it is too noisy for any number a candidate gets; null before it is measured, when no replay may say "not
   * corrected" and the platform's reading alone needs one fix. */
  private readonly agreement: () => Promise<number | "unfit" | null>;
  /** Whether this many more sandbox runs fit in what is left of the day (§44.3 item 6). */
  private readonly room: (needed: number) => Promise<boolean>;
  /** Switch cross_layer_reevaluation (§61.7), read at each pass. */
  private readonly relearn: () => boolean;
  /** Optional independent probe guardrail check executed on single-candidate replay outputs (C4-TDD-RSI-06). */
  private readonly playProbes?: (
    proposal: ProposalItem,
    outputs: readonly { caseId: string; answer: string }[],
  ) => Promise<{ vetoed: boolean; reasons: string[] }>;
  /** The day replays wait for the next one, once a candidate's replays did not fit. */
  private full?: string;
  private readonly failures = new Map<string, number>();
  private readonly rebased = new Set<string>();
  private wake?: () => void;
  private running = false;
  private stopped = false;
  private readonly abort = new AbortController();
  private loopDone?: Promise<void>;
  private runDone?: Promise<boolean>;
  private readonly reviews = new Map<string, ReturnType<typeof reviewProposal>>();

  /** `revise` starts a learning study that revises a candidate after its review; false when it cannot be started.
   * `replay` runs a learned candidate on one piece of captured work in one role; `plan` says which. */
  constructor(engine: EngineClient, models: Models, model: () => ModelChoice, revise: (proposal: ProposalItem, objective?: string) => Promise<boolean>, replay: (proposal: ProposalItem, capture: string, role: ReplayRole, partner?: ProposalItem) => Promise<ReplayVerdict>, plan: (proposal: ProposalItem) => Promise<ReplayPlan>, agreement: () => Promise<number | "unfit" | null> = async () => null, room: (needed: number) => Promise<boolean> = async () => true, relearn: () => boolean = () => true, modelsFor: (proposal: ProposalItem) => Promise<Models> = async () => models, playProbes?: (proposal: ProposalItem, outputs: readonly { caseId: string; answer: string }[]) => Promise<{ vetoed: boolean; reasons: string[] }>) {
    this.modelsFor = modelsFor;
    this.relearn = relearn;
    this.engine = engine;
    this.models = models;
    this.model = model;
    this.revise = revise;
    this.replay = replay;
    this.plan = plan;
    this.agreement = agreement;
    this.room = room;
    this.playProbes = playProbes;
  }

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.loopDone = this.loop();
  }

  /** Something may have been proposed: check now instead of at the next idle round. */
  nudge(): void {
    this.wake?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    this.wake?.();
    await Promise.allSettled([this.loopDone, this.runDone, ...this.reviews.values()]);
  }

  /** An explicit review uses the same owner, origin and configured node as background reviews, without asking for a
   * revision or replay. Concurrent reads of the same candidate on the same admitted model join that operation. */
  review(proposal: ProposalItem, choice: ModelChoice = this.model()): ReturnType<typeof reviewProposal> {
    if (this.stopped) return Promise.reject(this.abort.signal.reason);
    const key = JSON.stringify([proposal.id, proposal.candidate_version, choice.provider, choice.modelId, choice.thinking]);
    const found = this.reviews.get(key);
    if (found) return found;
    const current = (async () => reviewProposal(this.engine, await this.modelsFor(proposal), choice, proposal, BG, this.abort.signal))()
      .finally(() => { if (this.reviews.get(key) === current) this.reviews.delete(key); });
    this.reviews.set(key, current);
    return current;
  }

  private async loop(): Promise<void> {
    try {
      while (!this.stopped) {
        let pause = IDLE_MS;
        try {
          if (await this.checkOnce()) continue;
        } catch (error) {
          if (!this.stopped) log.warn("check round failed", errorFields(error));
          pause = BACKOFF_MS;
        }
        if (this.stopped) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pause);
          this.wake = () => { clearTimeout(timer); resolve(); };
        });
        this.wake = undefined;
      }
    } finally {
      this.running = false;
      this.wake = undefined;
    }
  }

  /** Review one candidate that has none yet, or replay one whose review passed; true when one was checked and more
   * may be waiting. */
  checkOnce(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (this.runDone) return this.runDone;
    const current = this.runOnce().finally(() => { if (this.runDone === current) this.runDone = undefined; });
    this.runDone = current;
    return current;
  }

  private async runOnce(): Promise<boolean> {
    const choice = this.model();
    if (!this.models.getModel(choice.provider, choice.modelId) || !(await this.models.checkAuth(choice.provider).catch(() => undefined))) return false;
    if (this.stopped) return false;
    const drafts = (await this.engine.proposals("draft")).filter((item) => item.source.startsWith("study-") && (this.failures.get(item.id) ?? 0) < ATTEMPTS);
    if (this.stopped) return false;
    if (await this.rebaseOnce(drafts)) return true;
    // Switch cross_layer_reevaluation (§61.3): off, a waiting candidate is not learned again when the other layer moves.
    if (this.relearn() && (await this.relearnOnce(drafts))) return true;
    // The receipt may have committed just before shutdown, before the revision was admitted.
    if (await this.revisionOnce(drafts)) return true;
    const next = drafts.filter((item) => !item.reviews.length).at(-1);
    if (!next) return await this.replayOnce(drafts);
    try {
      const verdict = await this.review(next, choice);
      this.abort.signal.throwIfAborted();
      const round = next.revision?.round ?? 0;
      if (!verdict.passed && REVISED.has(next.asset.kind) && round < REVISIONS) {
        if (!(await this.revise(next))) log.info("revision not started", { proposal: next.id });
      }
    } catch (error) {
      this.abort.signal.throwIfAborted();
      if (error instanceof ModelBudgetError) {
        log.info("candidate check waits for its model-use allowance", { proposal: next.id, code: error.code });
        return false;
      }
      this.failures.set(next.id, (this.failures.get(next.id) ?? 0) + 1);
      log.warn("candidate check failed", { proposal: next.id, ...errorFields(error) });
    }
    return true;
  }

  /** Resume a persisted failed check without reviewing it again or repeating an admitted empty/failed revision. */
  private async revisionOnce(drafts: ProposalItem[]): Promise<boolean> {
    const waiting = drafts.filter(item => REVISED.has(item.asset.kind) && (item.revision?.round ?? 0) < REVISIONS && !item.revision?.running && !item.revision?.attempted && item.reviews.at(-1)?.passed === false);
    for (const next of waiting.toReversed()) try {
      const review = next.reviews.at(-1)!;
      // A package the task set rejected is answered by the package's next revision, which reads why (§302).
      if (review.reviewer === JUDGED) continue;
      let objective: string | undefined;
      if (review.reviewer === "replay judge") {
        const plan = await this.plan(next);
        const shown = (next.replays ?? []).filter(verdict => typeof verdict.capture === "string" && (verdict.role === "source" && plan.sources.slice(0, SOURCES).includes(verdict.capture) || verdict.role === "held_out" && plan.held !== null && verdict.capture === plan.held));
        const tested = shown.some(verdict => ["corrected", "not_corrected", "undetermined", "regressed"].includes(String(verdict.status)));
        const broke = (next.replays ?? []).find(verdict => verdict.role === "protection" && typeof verdict.capture === "string" && plan.protect.includes(verdict.capture) && verdict.status === "regressed");
        if (!tested && !broke) continue;
        objective = await this.narrowing(String(review.findings[0]?.reasons ?? "The replay did not pass."), typeof broke?.capture === "string" ? broke.capture : undefined);
      }
      this.abort.signal.throwIfAborted();
      const started = await this.revise(next, objective);
      if (!started) log.info("revision not started", { proposal: next.id });
      if (started) return true;
    } catch (error) {
      this.abort.signal.throwIfAborted();
      if (error instanceof ModelBudgetError) {
        log.info("candidate revision waits for its model-use allowance", { proposal: next.id, code: error.code });
        return false;
      } else {
        this.failures.set(next.id, (this.failures.get(next.id) ?? 0) + 1);
        log.warn("candidate revision failed", { proposal: next.id, ...errorFields(error) });
      }
    }
    return false;
  }

  /** A learned change waits on the version it was learned on. Once that asset changes (the user changes it, or another
   * learned change to it is adopted, such as one from the same joint study) it no longer applies as proposed, so it is
   * learned again on the version in force, once per such change (§40 for the organization, §44.5 for every kind). */
  private async rebaseOnce(drafts: ProposalItem[]): Promise<boolean> {
    for (const item of drafts) {
      if (!LEARNED.has(item.asset.kind) || item.revision?.running || this.rebased.has(`${item.id}:${item.parent_version}`)) continue;
      const organization = item.asset.kind === "organization";
      const current = organization ? (await this.engine.organization()).version : ((await this.engine.assetHistory(item.asset_id).catch(() => undefined))?.active ?? null);
      // A first version falls behind once another first version is adopted (two entries a joint study proposed for an
      // agent with no Playbook yet); nothing in force, or the version it was learned on, leaves nothing to learn again.
      if (current === (item.parent_version ?? null) || (!organization && current === null)) continue;
      this.rebased.add(`${item.id}:${item.parent_version}`);
      const objective = organization
        ? "The organization changed since this change was learned. Propose the same change again on the organization in force now, keeping what the work taught."
        : `${item.asset.name} changed since this change was learned: another change to it was adopted, or it was edited. Propose the same change again on the version in force now, keeping what the work taught; propose nothing if it no longer applies.`;
      this.abort.signal.throwIfAborted();
      if (!(await this.revise(item, objective).catch(() => false))) log.info("rebase not started", { proposal: item.id });
      return true;
    }
    return false;
  }

  /** A waiting candidate learned on one layer is learned again, once, when what it was learned with on the other layer
   * changed for the same agents (platform design §40.4): a member's change when the organization changed that agent's
   * node or its dispatcher's routing; an organization change when the Playbook of an agent it changes, or of that
   * agent's dispatcher, changed. */
  private async relearnOnce(drafts: ProposalItem[]): Promise<boolean> {
    for (const item of drafts) {
      if (!item.source.startsWith("study-") || item.revision?.running || !LEARNED.has(item.asset.kind)) continue;
      const bound = (((await this.engine.brief(item.source).catch(() => ({}))) as { request?: { asset_ids?: string[] } }).request?.asset_ids ?? []).map((ref) => ref.split("@") as [string, string?]);
      const changed = await this.otherLayer(item, bound);
      if (!changed || this.rebased.has(`${item.id}:${changed}`)) continue;
      this.rebased.add(`${item.id}:${changed}`);
      this.abort.signal.throwIfAborted();
      const started = await this.revise(item, `What this change was learned with on the other layer changed since (${changed}). Learn it again on what is in force now, keeping what the work taught; propose nothing if it no longer applies.`).catch(() => false);
      if (!started) log.info("relearn not started", { proposal: item.id });
      return true;
    }
    return false;
  }

  /** What changed on the other layer for the agents a candidate concerns, since its study bound it; undefined when
   * nothing did or the study did not bind it. */
  private async otherLayer(item: ProposalItem, bound: [string, string?][]): Promise<string | undefined> {
    type Nodes = Record<string, { parent?: string | null; routing?: string; rules?: string; role?: unknown; handoff?: unknown }>;
    const nodesOf = (content: unknown): Nodes => ((content as { nodes?: Nodes } | undefined)?.nodes ?? {});
    const member = item.asset.kind === "playbook" ? item.asset_id.replace(/^playbook-/, "") : item.asset.kind === "memory_entry" && (item.asset.content as { reader?: { scope?: string; owner?: string } }).reader?.scope === "agent" ? String((item.asset.content as { reader: { owner: string } }).reader.owner) : undefined;
    if (member) {
      const was = bound.find(([id]) => id === "organization")?.[1];
      const history = was ? await this.engine.assetHistory("organization").catch(() => undefined) : undefined;
      if (!was || !history?.active || history.active === was) return undefined;
      const then = nodesOf(history.versions.find((version) => version.version === was)?.asset.content);
      const now = nodesOf(history.versions.find((version) => version.active)?.asset.content);
      const above = now[member]?.parent ?? then[member]?.parent ?? "";
      const same = (id: string, fields: (keyof Nodes[string])[]) => JSON.stringify(fields.map((field) => then[id]?.[field] ?? null)) === JSON.stringify(fields.map((field) => now[id]?.[field] ?? null));
      const routing = (nodes: Nodes, id: string) => nodes[id]?.routing ?? nodes[id]?.rules ?? "";
      if (same(member, ["parent", "role", "handoff"]) && (!above || routing(then, above) === routing(now, above))) return undefined;
      return `the organization around ${member}`;
    }
    if (item.asset.kind !== "organization") return undefined;
    const after = nodesOf(item.asset.content);
    const before = nodesOf(item.parent?.content);
    const touched = Object.keys(after).filter((id) => JSON.stringify(after[id]) !== JSON.stringify(before[id]));
    const agents = new Set(touched.flatMap((id) => [id, after[id]?.parent ?? ""]).filter(Boolean));
    const agentByPlaybook = new Map([...agents].map((agent) => [playbookId(agent), agent] as const));
    const relevant = bound.filter(([id, version]) => agentByPlaybook.has(id) && version);
    if (!relevant.length) return undefined;
    const playbooks = new Map((await this.engine.assets("playbook")).map((asset) => [asset.id, asset.version]));
    const moved = relevant.filter(([id, version]) => playbooks.get(id) !== version);
    return moved.length ? `the Playbook of ${moved.map(([id]) => agentByPlaybook.get(id)!).join(", ")}` : undefined;
  }

  /** Replay one learned candidate whose review passed and that was not replayed yet, in order: its sources, the held-out
   * case, a protection sample; a step that fails stops the rest. A joint pair waits until both passed their reviews, is
   * replayed once with both in place, and each records the same replays. */
  /** What a captured piece of work was asked: its only input, its first, or its title. */
  private async taskOf(capture: string): Promise<string | undefined> {
    const transcript = (await this.engine.experience(capture).catch(() => undefined))?.transcript as { input?: string; first?: { input?: string }; title?: string } | undefined;
    return transcript?.input ?? transcript?.first?.input ?? transcript?.title;
  }

  /** The same protection repair request before or after a restart; its task is recovered from the granted original. */
  private async narrowing(failed: string, capture?: string): Promise<string | undefined> {
    if (!capture) return undefined;
    const task = await this.taskOf(capture);
    return `${failed} Keep the fix, and narrow when the change applies so that this work keeps working: say when it does not apply.${task ? ` That work's task was: ${task.slice(0, 1500)}` : ""}`;
  }

  private async replayOnce(drafts: ProposalItem[]): Promise<boolean> {
    const partnerOf = (item: ProposalItem) => (item.joint?.kind === "pair" ? drafts.find((other) => other.id === item.joint!.members[0]) : undefined);
    const ready = (item: ProposalItem) => !item.joint || Boolean(partnerOf(item)?.reviews.at(-1)?.passed);
    // A candidate's replays are done when the replay judge has concluded, whatever it concluded; one whose sequence an
    // outage or an error cut short is picked again and goes on from where it stopped (§50, after the RSI design's STD-03).
    const concluded = (item: ProposalItem) => item.reviews.some((review) => review.reviewer === "replay judge");
    // A pair with a new member is checked through its review, as the member alone is: a member is never replayed (§49.13).
    // Nor is the Memory Maintainer's Playbook: its runs change memory, which a read-only replay cannot do (§49.18).
    // A package revision's candidates are judged together on the task set instead (§302).
    const replayed = (item: ProposalItem) => LEARNED.has(item.asset.kind) && item.asset.kind !== "usercard" && item.asset_id !== playbookId(MAINTAINER) && partnerOf(item)?.asset.kind !== "agent" && item.joint?.kind !== "revision";
    const next = drafts.filter((item) => replayed(item) && !concluded(item) && item.reviews.findLast((review) => review.reviewer !== "replay judge")?.passed && ready(item)).at(-1);
    const day = new Date().toISOString().slice(0, 10);
    if (!next || this.full === day) return false;
    const partner = partnerOf(next);
    try {
      const plan = await this.plan(next);
      // Completed captures remain evidence across days. Planner pairs reserve their larger complete execution bound
      // in their normal owner; a fixed two-run estimate must not block a resumable sequence of those pairs.
      const recorded = new Map((next.replays ?? []).filter((item) => item.role && item.capture).map((item) => [`${item.role}|${item.capture}`, item as unknown as ReplayVerdict]));
      const remaining = new Set([...plan.sources.slice(0, SOURCES).map(capture => `source|${capture}`), ...(plan.held ? [`held_out|${plan.held}`] : []), ...plan.protect.map(capture => `protection|${capture}`)].filter(key => !recorded.has(key)));
      if (next.asset_id !== playbookId(PLANNER) && remaining.size && !(await this.room(2 * remaining.size))) {
        this.full = day;
        log.info("replays wait for the next day", { proposal: next.id });
        return false;
      }
      // What already ran is read, not run again; an outage stops the sequence before anything is recorded of it.
      const run = async (capture: string, role: ReplayRole) => {
        this.abort.signal.throwIfAborted();
        const earlier = recorded.get(`${role}|${capture}`);
        if (earlier) return earlier;
        const verdict = await this.replay(next, capture, role, partner);
        if (verdict.status === "unavailable") throw new Unavailable(verdict.reasons);
        await this.engine.recordReplay(next.id, verdict);
        if (partner) await this.engine.recordReplay(partner.id, verdict);
        return verdict;
      };
      const sources: ReplayVerdict[] = [];
      for (const capture of plan.sources.slice(0, SOURCES)) sources.push(await run(capture, "source"));
      this.abort.signal.throwIfAborted();
      let failed = sources.find((verdict) => verdict.status === "not_corrected")?.reasons;
      const shown = [...sources];
      if (!failed && plan.held) {
        const held = await run(plan.held, "held_out");
        shown.push(held);
        if (held.status === "not_corrected") failed = `On a case of the same problem the study did not read, the problem happened again: ${held.reasons}`;
        // The evaluator's reading alone is the weakest evidence: the change must show the fix on work it did not see.
        else if (!plan.grounded && held.status !== "corrected") failed = `Nothing but the platform's own reading said this went wrong, and on a case the study did not read the fix was not shown: ${held.reasons}`;
      } else if (!failed && !plan.grounded && !sources.some((verdict) => verdict.status === "corrected")) failed = "Nothing but the platform's own reading said this went wrong, and no replay showed the fix.";
      // Work that cannot run again by itself (most later turns of a conversation) leaves nothing a revision could show
      // either: the change waits for new evidence, which a later study of the same mechanism revises it with.
      const untested = shown.every((verdict) => verdict.status === "not_replayed");
      if (failed && untested) failed += " The work it was learned from cannot run again by itself, so it waits for new evidence instead of a revision.";
      // The judge's own noise on real work sets how many replays must show the fix (§44.3, after RSI v5.3): with
      // fewer, a change that does nothing would pass more than one time in twenty. It reads the replays that ran: work
      // that cannot run again by itself (most later turns of a conversation) leaves the fix unmeasured, which the user
      // is told, not a reason to drop the change.
      let unestablished: string | undefined;
      if (!failed) {
        const needed = await this.agreement();
        const ran = shown.filter((verdict) => verdict.status !== "not_replayed");
        const fixed = ran.filter((verdict) => verdict.status === "corrected").length;
        if (ran.length && needed === "unfit") failed = "The replay judge's measured noise is too high for any number of replays a candidate gets to tell a fix from chance; calibrate it again once its prompt or model changes.";
        else if (typeof needed === "number" && ran.length >= needed && fixed < needed) failed = `${fixed} of ${ran.length} replays showed the fix; the replay judge's measured noise needs ${needed} for a change that does nothing to pass at most one time in twenty.`;
        else if (typeof needed === "number" && fixed < needed) unestablished = `${ran.length ? `${fixed} of the ${ran.length} replay${ran.length === 1 ? "" : "s"} that could run showed the fix` : "No replay could run"}; the replay judge's measured noise needs ${needed} to tell a fix from chance, so the fix is not established.`;
      }
      // Each protection sample in turn: work of each family, or of each reader of a shared skill; the first that got
      // worse stops the rest.
      let broke: string | undefined;
      let unclear = 0;
      // Only protections that ran are claimed (§216): one that could not run again kept nothing. Of those, the ones with
      // the situation the change is for show it does no harm where it acts; the rest only that it leaves them alone (§217).
      let protectedBy = 0;
      const situations: ("yes" | "no" | "unclear")[] = [];
      for (const capture of plan.protect) {
        if (failed) break;
        const kept = await run(capture, "protection");
        if (kept.status !== "not_replayed") protectedBy += 1;
        if (kept.status !== "not_replayed" && kept.applies) situations.push(kept.applies);
        if (kept.status === "regressed") {
          failed = `On work that went well with the same assets, the change made something worse: ${kept.reasons}`;
          broke = capture;
        } else if (kept.status === "undetermined") unclear += 1;
      }
      // C4-TDD-RSI-06: Play independent CuratorDoc probes on single-candidate replay outputs (monotonic negative guardrail).
      if (!failed && this.playProbes) {
        const candidateOutputs = shown
          .filter((v) => v.status !== "not_replayed" && typeof v.after === "string" && v.after.trim().length > 0)
          .map((v, idx) => ({ caseId: v.capture || `replay-${idx}`, answer: v.after! }));
        if (candidateOutputs.length) {
          const probeCheck = await this.playProbes(next, candidateOutputs);
          if (probeCheck.vetoed) {
            failed = `Independent probe guardrail vetoed candidate: ${probeCheck.reasons.join("; ")}`;
          }
        }
      }
      // A revision that saw its held-out case fail has no validation left: that case is now a check (§50).
      if (!failed && plan.told?.length) unestablished = [unestablished, "The case held out to validate it was shown to this revision when it failed, so its replay is a check, not the validation."].filter(Boolean).join(" ");
      // A protection the judge could not tell on was not shown to hold: the card says so instead of passing it quietly.
      if (!failed && unclear) unestablished = [unestablished, `On ${unclear} of the ${protectedBy} pieces of work that went well before that ran, the judge could not tell whether the change did worse.`].filter(Boolean).join(" ");
      // C4-TDD-RSI-02: Fail closed — unestablished replays MUST record `passed: false` (never standing="waiting").
      this.abort.signal.throwIfAborted();
      if (!failed) {
        const ran = shown.filter((verdict) => verdict.status !== "not_replayed");
        // Only what ran is claimed: a fix no replay could show, a protection no sample was there for.
        const showed = ran.length ? `${ran.filter((verdict) => verdict.status === "corrected").length} of ${ran.length} replay${ran.length === 1 ? "" : "s"} showed the fix` : "No replay could run on the work it was learned from";
        const acting = situations.filter((item) => item === "yes").length;
        const where = !situations.length ? "" : acting ? `, ${acting === protectedBy ? (protectedBy === 1 ? "which" : "each of which") : `${acting} of which`} had the situation the change is for` : situations.every((item) => item === "no") ? `, ${protectedBy === 1 ? "which did not have" : "none of which had"} the situation the change is for, so ${protectedBy === 1 ? "it shows" : "they show"} only that the change leaves other work alone` : ", though whether that work had the situation the change is for was not clear";
        const kept = protectedBy ? `and the change kept the ${protectedBy === 1 ? "piece" : `${protectedBy} pieces`} of work that went well before it ran on${where}` : plan.protect.length ? "and none of the work that went well before could run again to check it against" : "and no work that went well before was there to check it against";
        const summary = unestablished ?? `${showed}, ${kept}.`;
        for (const item of [next, ...(partner ? [partner] : [])]) await this.engine.reviewProposal(item.id, { reviewer: "replay judge", findings: [{ aspect: "replay", verdict: unestablished ? "not established" : "passed", reasons: summary }], passed: !unestablished });
      }
      this.abort.signal.throwIfAborted();
      if (failed) {
        for (const item of [next, ...(partner ? [partner] : [])]) await this.engine.reviewProposal(item.id, { reviewer: "replay judge", findings: [{ aspect: "replay", verdict: "not passed", reasons: failed.slice(0, 1200) }], passed: false });
        // A change that broke work that went well is narrowed, not dropped (platform design §44, after RSI RSI v5.2):
        // its revision reads that work's task and says when the change does not apply.
        const narrow = await this.narrowing(failed, broke);
        this.abort.signal.throwIfAborted();
        // A revision answers what a replay showed; with nothing replayed and nothing broken, it would meet the same limit.
        if (!(untested && !broke) && (next.revision?.round ?? 0) < REVISIONS && !(await this.revise(next, narrow))) log.info("revision not started", { proposal: next.id });
      }
    } catch (error) {
      this.abort.signal.throwIfAborted();
      // An outage is not the candidate's failure: its replays resume once the judge or the run is back.
      if (error instanceof Unavailable || error instanceof ModelBudgetError) {
        if (/^budget_learning_(exhausted|reservation):/.test(error.message)) this.full = day;
        log.info("replays wait: the judge or the run could not run", { proposal: next.id, reasons: error.message });
      }
      else {
        this.failures.set(next.id, (this.failures.get(next.id) ?? 0) + 1);
        log.warn("candidate replay failed", { proposal: next.id, ...errorFields(error) });
      }
    }
    return true;
  }
}

/** The judge or the run could not run: an outage, never a reading of the change. */
class Unavailable extends Error {}
