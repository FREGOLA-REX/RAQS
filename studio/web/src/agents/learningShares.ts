// The learning overview drawn as three shares, each in its own unit (platform design §164): reviewed requests, proposed
// changes, adopted changes. Counts with different units are never joined into one conversion funnel.

import { learning } from "../i18n/learning.ts";

type Funnel = { observed: number; worth: number; proposed: number; offered: number; adopted: number; effective: number; concerns: number; rolledBack: number };
export type Part = { label: string; value: number; tone: "strong" | "mid" | "good" | "warn" | "bad" | "quiet" };
export type Share = { total: number; parts: Part[]; line: string };

const rest = (total: number, ...taken: number[]) => Math.max(0, total - taken.reduce((sum, value) => sum + value, 0));
const copy = learning.shares;

export function learningShares(funnel: Funnel): { requests: Share; changes: Share; after: Share } {
  const { observed, worth, proposed, offered, adopted, effective, concerns, rolledBack } = funnel;
  return {
    requests: {
      total: observed,
      parts: [{ label: copy.somethingToLearn, value: Math.min(worth, observed), tone: "strong" }, { label: copy.nothingToLearn, value: rest(observed, worth), tone: "quiet" }],
      line: observed ? copy.requestsLine(worth, observed) : copy.noRequests,
    },
    changes: {
      total: proposed,
      parts: [
        { label: copy.youAdopted, value: Math.min(adopted, proposed), tone: "strong" },
        { label: copy.passedReview, value: rest(Math.min(offered, proposed), adopted), tone: "mid" },
        { label: copy.heldBack, value: rest(proposed, offered), tone: "quiet" },
      ],
      line: proposed ? copy.changesLine(adopted, proposed, offered) : copy.noChanges,
    },
    after: {
      total: adopted,
      parts: [
        { label: copy.helpedLater, value: effective, tone: "good" },
        { label: copy.concerns, value: concerns, tone: "warn" },
        { label: copy.takenBack, value: rolledBack, tone: "bad" },
        { label: copy.notJudged, value: rest(adopted, effective, concerns, rolledBack), tone: "quiet" },
      ],
      line: !adopted ? copy.nothingAdopted : effective || concerns || rolledBack ? copy.afterLine(effective, adopted) : copy.notJudgedLine,
    },
  };
}
