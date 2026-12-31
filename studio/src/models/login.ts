// In-product sign-in: drives a pi-ai provider login and exposes its steps to the settings page.

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { AuthEvent, AuthPrompt, AuthType, LoginOptions } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { errorFields, logger } from "../log.ts";
import { RequestError } from "../shared/errors.ts";

const log = logger("login");

export type LoginPrompt = {
  id: number;
  type: AuthPrompt["type"];
  message: string;
  placeholder?: string;
  options?: readonly { id: string; label: string; description?: string }[];
};

export type LoginState = {
  provider: string;
  status: "running" | "done" | "failed" | "cancelled";
  events: AuthEvent[];
  prompt?: LoginPrompt;
  error?: string;
};

type Pending = { prompt: LoginPrompt; resolve(value: string): void; reject(error: Error): void };

/** One login per provider at a time; a new start cancels the previous attempt. */
export class Logins {
  private readonly models: Models;
  private readonly states = new Map<string, LoginState>();
  private readonly pending = new Map<string, Pending>();
  private readonly controllers = new Map<string, AbortController>();
  private sequence = 0;

  private readonly options: LoginOptions;

  constructor(models: Models, options: LoginOptions) {
    this.models = models;
    this.options = options;
  }

  start(provider: string, type: AuthType): LoginState {
    this.cancel(provider);
    const controller = new AbortController();
    const state: LoginState = { provider, status: "running", events: [] };
    this.states.set(provider, state);
    this.controllers.set(provider, controller);
    const interaction = {
      signal: controller.signal,
      notify: (event: AuthEvent) => {
        state.events.push(event);
      },
      prompt: (prompt: AuthPrompt) =>
        new Promise<string>((resolve, reject) => {
          const shown: LoginPrompt = {
            id: ++this.sequence,
            type: prompt.type,
            message: prompt.message,
            ...("placeholder" in prompt && prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
            ...(prompt.type === "select" ? { options: prompt.options } : {}),
          };
          state.prompt = shown;
          this.pending.set(provider, { prompt: shown, resolve, reject });
          // A callback server may finish the step first; the prompt then disappears.
          prompt.signal?.addEventListener("abort", () => this.clearPrompt(provider, shown.id), { once: true });
        }),
    };
    void this.models
      .login(provider, type, interaction, this.options)
      .then(() => {
        state.status = "done";
        delete state.prompt;
        log.info("signed in", { provider });
      })
      .catch((error: unknown) => {
        if (state.status === "cancelled") return;
        state.status = "failed";
        state.error = error instanceof Error ? error.message : String(error);
        delete state.prompt;
        log.warn("sign-in failed", { provider, ...errorFields(error) });
      })
      .finally(() => this.controllers.delete(provider));
    return state;
  }

  answer(provider: string, promptId: number, value: string): LoginState {
    const waiting = this.pending.get(provider);
    if (!waiting || waiting.prompt.id !== promptId) throw new RequestError("That sign-in step is no longer waiting");
    this.clearPrompt(provider, promptId);
    waiting.resolve(value);
    return this.state(provider);
  }

  cancel(provider: string): void {
    const state = this.states.get(provider);
    if (state?.status === "running") state.status = "cancelled";
    this.controllers.get(provider)?.abort();
    this.pending.get(provider)?.reject(new Error("Sign-in cancelled"));
    this.pending.delete(provider);
  }

  state(provider: string): LoginState {
    return this.states.get(provider) ?? { provider, status: "cancelled", events: [] };
  }

  private clearPrompt(provider: string, id: number): void {
    const state = this.states.get(provider);
    if (state?.prompt?.id === id) delete state.prompt;
    if (this.pending.get(provider)?.prompt.id === id) this.pending.delete(provider);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** This installation's stable id, created on first use; ChatGPT sign-in names the agent host by it. */
export function installationId(path: string): string {
  try {
    const stored = readFileSync(path, "utf8").trim();
    if (UUID.test(stored)) return stored;
  } catch {
    // First use: create it below.
  }
  const id = randomUUID();
  writeFileSync(path, `${id}\n`, { mode: 0o600 });
  return id;
}
