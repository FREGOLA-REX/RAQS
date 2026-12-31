// Facts about agent work, for learning and for following what was adopted (platform design §30, research map §8.1):
// which asset versions an agent had loaded, was shown and read, who handed work to whom and what came back, each under
// the root request it served. They are written as work happens and sent to the engine in small batches, without
// holding the work up: a lost write loses a fact, never a turn.

import type { EngineClient, JsonObject } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";

const log = logger("facts");
const FLUSH_MS = 500;
const BATCH = 200;

/** Where a fact happened: the root request (the user's turn or a loop round), the conversation the user sees, the
 * conversation it happened in (that one or a unit's), and the node acting there. */
export type FactSite = {
  root: string; user_conversation: string; conversation: string; node: string;
  /** A private trial's initiating accounting owner; execution policy still belongs to root. Accounting, not a fact. */
  budgetRoot?: string;
  /** Work in a private trial (a replay's arm): it never writes operational facts, whatever its root says. */
  trial?: true;
};
export type WorkFact = FactSite & {
  kind: "configured" | "loaded" | "listed" | "read" | "dispatched" | "returned" | "missed" | "refused" | "called";
  agent_version?: string | null;
  asset_id?: string | null;
  version?: string | null;
  detail?: JsonObject;
};

export class WorkFactsWriter {
  private pending: WorkFact[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> = Promise.resolve();
  private readonly engine: EngineClient;

  constructor(engine: EngineClient) {
    this.engine = engine;
  }

  /** One place keeps a trial's work out of the record, so no writer has to remember to (cf on §305's L2: a Planner
   * pair's replay filed its facts under the captured request, and their `budgetRoot`, which no fact carries, made the
   * engine refuse whole batches, real conversations' facts with them). */
  record(...facts: WorkFact[]): void {
    const kept = facts.filter((fact) => !fact.trial).map(operational);
    if (!kept.length) return;
    this.pending.push(...kept);
    if (this.pending.length >= BATCH) void this.flush();
    else this.timer ??= setTimeout(() => void this.flush(), FLUSH_MS);
  }

  mounts(site: FactSite, refs: readonly string[], sources: Readonly<Record<string, readonly string[]>>, agentVersion?: string) {
    if (!refs.length) return;
    this.record(...refs.map<WorkFact>(ref => {
      const [asset_id, version] = ref.split("@");
      const from = sources[ref] ?? [];
      return { ...site, kind: "configured", asset_id, version, agent_version: agentVersion,
        ...(from.length ? { detail: { mount_sources: [...from] } } : {}) };
    }));
  }

  /** Send what is waiting; the next batch waits for this one, so facts arrive in order. */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.pending.splice(0, this.pending.length);
    if (!batch.length) return this.flushing;
    this.flushing = this.flushing.then(async () => {
      for (let start = 0; start < batch.length; start += BATCH) {
        await this.engine.recordWorkFacts(batch.slice(start, start + BATCH)).catch((error: unknown) => log.warn("work facts not recorded", { count: batch.length, ...errorFields(error) }));
      }
    });
    return this.flushing;
  }
}

/** A fact as the engine keeps it: without the site's accounting owner or trial mark. */
function operational(fact: WorkFact): WorkFact {
  const { budgetRoot: _budget, trial: _trial, ...kept } = fact;
  return kept;
}
