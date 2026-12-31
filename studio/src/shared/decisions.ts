/** The choices that stay the user's when their conversation decides with the recommendation, or when nobody is there to
 * answer (platform design §72): one wording for every rule that names them. */
export const USER_ONLY_CHOICES =
  "a fact about the user or a preference they never stated, adopting a learned change or a strategy version, publishing an agent, deleting anything, sending anything off this machine, or raising a budget the user set";

/** How a conversation's work goes on (§191): "auto" carries the user's request through, asking only what the user alone
 * can answer; "approve" asks before work that spends the research budget or changes something lasting; "plan" (§191.6)
 * works out a plan with the user and spends nothing until they choose how it runs. */
export type DecisionMode = "auto" | "approve" | "plan";
export const DECISION_MODES: readonly DecisionMode[] = ["auto", "approve", "plan"];

/** A plan put to the user in Plan mode (§191.6) has these options and no others; each but the last sets the mode it runs
 * in, in the commit that records the answer. Words of the user's own keep the conversation in Plan. */
export const PLAN_ANSWERS = [
  { option: "Run on Auto", mode: "auto" },
  { option: "Run, asking before key steps", mode: "approve" },
  { option: "Keep planning", mode: "plan" },
] as const satisfies readonly { option: string; mode: DecisionMode }[];

/** The mode an answer to a plan question sets: its option's, or Plan for anything else. */
export function planAnswerMode(answer: string): DecisionMode {
  return PLAN_ANSWERS.find((item) => item.option === answer.trim())?.mode ?? "plan";
}

/** The mode a conversation's stored setting means. None set is auto; the §72 values read as their nearest mode:
 * "recommended" decided at once as auto does, and "ask" waited for the user as approve does. */
export function decisionMode(stored: string | undefined): DecisionMode {
  return stored === "plan" ? "plan" : stored === "approve" || stored === "ask" ? "approve" : "auto";
}
