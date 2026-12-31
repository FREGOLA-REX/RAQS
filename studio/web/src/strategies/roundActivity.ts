import { common } from "../i18n/common.ts";
import { strategies as copy } from "../i18n/strategies.ts";

/** An enclosing campaign's settled control state qualifies an older, unfinished round checkpoint. */
export function roundActivity(round: { state: string; outcome: { result: string } | null }, campaign: string) {
  const words = copy.rounds;
  if (round.state !== "settled") {
    if (campaign === "paused") return words.pausedWithCampaign;
    if (campaign === "stopped" || campaign === "done") return words.endedUnsettled;
    return ({open:words.preparing,dispatched:words.assigned,running:common.states.working} as Record<string, string>)[round.state] ?? words.stateUnavailable;
  }
  return round.outcome ? ({improved:words.improved,no_gain:words.noGain,rejected:words.notCounted,failed:words.didNotFinish} as Record<string, string>)[round.outcome.result] ?? words.outcomeUnavailable : words.outcomeNotRecorded;
}
