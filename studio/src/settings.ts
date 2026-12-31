// User preferences that outlive the process: which model each part of the platform runs on.
//
// Each role chooses its own model and does not inherit another's: conversations start on the main model; background
// document work (section summaries) runs on a lighter one, by default the same provider's fast tier-3 model at high effort; learning's
// evaluator (judging finished work, reviewing candidates, judging their replays) runs on the strongest, by default the
// same provider's strongest model at high effort. Only the evaluator needs the strongest model:
// diagnosis and drafting stay on the conversation model (platform design §39.3).

import { readFileSync, writeFileSync } from "node:fs";
import { type ModelChoice, THINKING_LEVELS } from "./models/index.ts";
import { RequestError } from "./shared/errors.ts";
import type { ModelBudgetLimits, ModelBudgetLimit } from "./engine/client.ts";
import { ModelBudgetError } from "./models/budgets.ts";

export type ModelRole = "main" | "documents" | "evaluator" | "fallback";
export const MODEL_ROLES: readonly ModelRole[] = ["main", "documents", "evaluator", "fallback"];

/** Single-exit 3-tier public model catalog — all tiers default to `:high` reasoning effort. */
export const MODEL_TIERS = {
  tier1: {
    codex: { provider: "codex", modelId: "gpt-5", thinking: "high" },
    openai: { provider: "openai", modelId: "gpt-5", thinking: "high" },
    anthropic: { provider: "anthropic", modelId: "claude-opus-4-6", thinking: "high" },
  },
  tier2: {
    codex: { provider: "codex", modelId: "gpt-5-mini", thinking: "high" },
    openai: { provider: "openai", modelId: "gpt-5-mini", thinking: "high" },
    anthropic: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinking: "high" },
  },
  tier3: {
    codex: { provider: "codex", modelId: "gpt-5-nano", thinking: "high" },
    openai: { provider: "openai", modelId: "gpt-5-nano", thinking: "high" },
    anthropic: { provider: "anthropic", modelId: "claude-haiku-4-5", thinking: "high" },
  },
} as const;

/** Each provider's strongest model, the evaluator's default. */
const STRONGEST: Record<string, string> = {
  codex: "gpt-5",
  openai: "gpt-5",
  anthropic: "claude-opus-4-6",
};

/** The workspace's switches (platform design §61) are kept as written and checked when Studio opens. */
type Stored = { model: ModelChoice; documents?: ModelChoice; evaluator?: ModelChoice; fallback?: ModelChoice; switches?: Record<string, string>; model_limits?: ModelBudgetLimits };

export class Settings {
  private readonly path: string;
  private value: Stored;
  private limitsError?: string;

  constructor(path: string, defaults: { model: ModelChoice }) {
    this.path = path;
    this.value = { model: defaults.model };
    let stored: Partial<Stored> | undefined;
    try { stored = JSON.parse(readFileSync(path, "utf8")) as Partial<Stored>; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.limitsError = "The existing workspace settings could not be read; configured model-use limits cannot be confirmed";
    }
    try {
      if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
        if (stored !== undefined) this.limitsError = "Workspace settings must be an object before model-use limits can be confirmed";
        return;
      }
      if (stored.model) this.value.model = checkModel(stored.model);
      if (stored.documents) this.value.documents = checkModel(stored.documents);
      if (stored.evaluator) this.value.evaluator = checkModel(stored.evaluator);
      if (stored.fallback) this.value.fallback = checkModel(stored.fallback);
      if (stored.switches) this.value.switches = stored.switches;
    } catch {
      // A missing or unreadable file means defaults; a bad value never blocks startup.
    }
    if (stored && Object.hasOwn(stored, "model_limits")) {
      try { this.value.model_limits = checkModelLimits(stored.model_limits); }
      catch (error) { this.limitsError = error instanceof Error ? error.message : String(error); }
    }
  }

  /** The model new conversations start on. */
  get model(): ModelChoice {
    return this.value.model;
  }

  /** The model of background document work; unset, it follows the main provider's tier-3 model at high effort. */
  get documents(): ModelChoice {
    if (this.value.documents) return this.value.documents;
    const { provider } = this.value.model;
    if (provider === "codex" || provider === "openai") return { provider, modelId: "gpt-5-nano", thinking: "high" };
    if (provider === "anthropic") return { provider, modelId: "claude-haiku-4-5", thinking: "high" };
    return { ...this.value.model, thinking: "high" };
  }

  /** The model of learning's evaluator; unset, the main provider's strongest model at high effort. */
  get evaluator(): ModelChoice {
    if (this.value.evaluator) return this.value.evaluator;
    const { provider } = this.value.model;
    return STRONGEST[provider] ? { provider, modelId: STRONGEST[provider]!, thinking: "high" } : { ...this.value.model, thinking: "high" };
  }

  /** The model work continues on when its own model's service is busy, unreachable or out of its usage (§78); none
   * unless the user chose one. */
  get fallback(): ModelChoice | undefined {
    return this.value.fallback;
  }

  get modelLimits(): ModelBudgetLimits {
    if (this.limitsError) throw new ModelBudgetError("budget_configuration", this.limitsError);
    return structuredClone(this.value.model_limits ?? {});
  }

  /** Only a user-owned settings action changes limits; models cannot grant themselves a larger allowance. */
  setModelLimits(limits: unknown): ModelBudgetLimits {
    const checked = checkModelLimits(limits);
    const next = { ...this.value, model_limits: checked };
    writeFileSync(this.path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    this.value = next;
    this.limitsError = undefined;
    return structuredClone(checked);
  }

  of(role: Exclude<ModelRole, "fallback">): ModelChoice {
    return role === "main" ? this.model : role === "documents" ? this.documents : this.evaluator;
  }

  /** No fallback model: a failing service ends the request as before. */
  clearFallback(): void {
    const { fallback: _gone, ...rest } = this.value;
    this.value = rest;
    writeFileSync(this.path, `${JSON.stringify(this.value, null, 2)}\n`, { mode: 0o600 });
  }

  setModel(model: ModelChoice, role: ModelRole = "main"): ModelChoice {
    const checked = checkModel(model);
    this.value = { ...this.value, [role === "main" ? "model" : role]: checked };
    writeFileSync(this.path, `${JSON.stringify(this.value, null, 2)}\n`, { mode: 0o600 });
    return checked;
  }
}

export function checkModelLimits(value: unknown): ModelBudgetLimits {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError("Model-use limits must be an object");
  const result: ModelBudgetLimits = {};
  for (const [key, scoped] of Object.entries(value)) {
    if (!["request", "campaign", "day"].includes(key) || !scoped || typeof scoped !== "object" || Array.isArray(scoped)) throw new RequestError("Model-use limits name only request, campaign and day objects");
    const limit: ModelBudgetLimit = {};
    for (const [name, amount] of Object.entries(scoped)) {
      if (!["tokens", "usd_micros"].includes(name) || (amount !== null && (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0))) throw new RequestError("A model-use limit is a nonnegative whole token or USDmicro amount, or null to leave it unset");
      limit[name as keyof ModelBudgetLimit] = amount;
    }
    result[key as keyof ModelBudgetLimits] = limit;
  }
  return result;
}

/** A workspace's switches as its settings file holds them, read before Studio builds anything; none when the file is
 * missing or unreadable, as for models. */
export function storedSwitches(path: string): Record<string, string> | undefined {
  try {
    const switches = (JSON.parse(readFileSync(path, "utf8")) as Partial<Stored>).switches;
    return switches && typeof switches === "object" ? switches : undefined;
  } catch {
    return undefined;
  }
}

function checkModel(model: ModelChoice): ModelChoice {
  if (!model.provider || !model.modelId) throw new RequestError("A model names its provider and id");
  if (!THINKING_LEVELS.includes(model.thinking)) throw new RequestError(`Thinking must be one of ${THINKING_LEVELS.join(", ")}`);
  return { provider: model.provider, modelId: model.modelId, thinking: model.thinking };
}
