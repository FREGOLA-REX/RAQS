// A failed or retried model call, for whoever waits on it (platform design §33.8). Transient trouble (the service is
// busy or briefly unreachable) is retried with growing waits, long enough to ride out a rate limit or a network blip;
// what is left is said in plain words: busy, unreachable, out of the plan's usage, signed out, or a prompt the service
// declined. The provider's own text stays available as detail.

/** Retries of one model request: waits of 2, 4, 8 … seconds up to two minutes, about six minutes in all. */
export const MODEL_RETRIES = { enabled: true, maxRetries: 8, baseDelayMs: 2000, maxAgentDelayMs: 120_000 } as const;

export type ModelTrouble = "busy" | "unreachable" | "limit" | "sign_in" | "refused" | "budget" | "accounting" | "scope" | "other";

/** An owned host admission stop, distinct from a provider's billing/availability error. */
export const isModelBudgetStop = (message: { rawStopReason?: string }): boolean => message.rawStopReason === "raqs_model_budget";
export const isModelScopeStop = (message: { rawStopReason?: string }): boolean => message.rawStopReason === "raqs_model_scope";

/** What kind of trouble a provider's error text describes. */
export function modelTrouble(error: string): ModelTrouble {
  if (/^model_scope_invalid:/.test(error)) return "scope";
  // The ledger not answering is not the allowance running out (R5 on B07b: an engine restart read as a spent allowance).
  if (/^budget_ledger_unavailable:/.test(error)) return "accounting";
  if (/^budget_[a-z_]+:/.test(error)) return "budget";
  // The service's screening of a prompt, which its provider already tried once more (finding 120).
  if (/flagged as potentially violating|violat\w*[^.]{0,40}usage polic/i.test(error)) return "refused";
  if (/usage.?limit.?(?:reached|exceeded)|insufficient_quota|quota exceeded|out of budget|billing|subscription_sharing_usage_limit/i.test(error)) return "limit";
  if (/\b401\b|\b403\b|unauthori[sz]ed|sign.?in again|log.?in again|expired.?(?:token|session)|invalid.?api.?key/i.test(error)) return "sign_in";
  if (/\b429\b|too many requests|rate.?limit|overloaded|at capacity|server.?busy|high demand|\b50[0-4]\b|temporarily unavailable/i.test(error)) return "busy";
  if (/network|connect|certificate|stream disconnected|timed? ?out|ECONN|fetch failed|getaddrinfo|socket|other side closed/i.test(error)) return "unreachable";
  return "other";
}

/** The trouble in a sentence a user reads. */
export const TROUBLE: Record<ModelTrouble, string> = {
  scope: "This request could not continue; any earlier results are kept",
  budget: "The configured model-use allowance stopped this work; existing results are kept",
  accounting: "Model use could not be recorded, so this work stopped before calling the model; existing results are kept",
  busy: "The model service is busy right now",
  unreachable: "The model service could not be reached",
  limit: "The model plan's usage limit has been reached",
  sign_in: "The model needs you to sign in again in Settings",
  refused: "The model service declined the request as possibly against its usage policy",
  other: "The model did not answer",
};
