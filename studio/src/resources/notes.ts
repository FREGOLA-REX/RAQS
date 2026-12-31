// Background notes on figures and tables (platform design §75), beside the section summaries: the engine lists the
// figures and tables that have no note, each as the image of its page or its box; the documents model, which reads
// images, writes what each shows, one image at a time. Missing notes are the queue, so a restart resumes where work
// stopped. A note helps choose what to read; it is never evidence, and a number is never cited from it.

import { Type } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import type { EngineClient } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import { type ModelChoice, SHORT_CALL } from "../models/index.ts";
import { backgroundModelSite, withModelBudgetScope } from "../models/budgets.ts";

const log = logger("notes");

const ATTEMPTS = 3;
const IDLE_MS = 5 * 60_000;
const BACKOFF_MS = 60_000;

const INSTRUCTIONS = `You write navigation notes on figures and tables of research documents (papers, broker reports), so a researcher can decide whether to read them. You are shown the page or the table, and the caption of the one item to describe. In English, the product's language, whatever language the document is in, in 1-4 sentences say what it shows: for a chart, what is plotted, the axes and units, the series, and the levels or turning points visible; for a table, what its rows and columns are and which values stand out. Describe only the item named by the caption, and only what the image shows; when it is not legible, say so. Record the note with one call to record_note.`;

const RECORD = {
  name: "record_note",
  description: "Record the note on the figure or table named by the caption.",
  parameters: Type.Object({ note: Type.String({ minLength: 1, maxLength: 1200 }) }),
};

export class FigureNotes {
  private readonly engine: EngineClient;
  private readonly models: Models;
  private readonly model: () => ModelChoice;
  private readonly failures = new Map<string, number>();
  private wake?: () => void;
  private running = false;
  private stopped = false;
  private readonly abort = new AbortController();
  private loopDone?: Promise<void>;
  private runDone?: Promise<boolean>;

  constructor(engine: EngineClient, models: Models, model: () => ModelChoice) {
    this.engine = engine;
    this.models = models;
    this.model = model;
  }

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.loopDone = this.loop();
  }

  /** New material arrived: note it now instead of at the next idle check. */
  nudge(): void {
    this.wake?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    this.wake?.();
    await Promise.allSettled([this.loopDone, this.runDone]);
  }

  private async loop(): Promise<void> {
    try {
      while (!this.stopped) {
        let pause = IDLE_MS;
        try {
          if (await this.noteOne()) continue;
        } catch (error) {
          if (!this.stopped) log.warn("note round failed", errorFields(error));
          pause = BACKOFF_MS;
        }
        if (this.stopped) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pause);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.wake = undefined;
      }
    } finally {
      this.running = false;
      this.wake = undefined;
    }
  }

  /** Attempt one figure or table; true when this attempt completed and other eligible work may wait. */
  noteOne(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (this.runDone) return this.runDone;
    const current = this.runOnce().finally(() => { if (this.runDone === current) this.runDone = undefined; });
    this.runDone = current;
    return current;
  }

  private async runOnce(): Promise<boolean> {
    const choice = this.model();
    const model = this.models.getModel(choice.provider, choice.modelId);
    if (!model || !(await this.models.checkAuth(choice.provider).catch(() => undefined))) return false;
    if (this.stopped) return false;
    const spent = [...this.failures].filter(([, count]) => count >= ATTEMPTS).map(([key]) => key);
    const item = (await this.engine.pendingNotes(4, spent))
      .filter(pending => (this.failures.get(pending.note_key) ?? 0) < ATTEMPTS)
      .sort((a, b) => (this.failures.get(a.note_key) ?? 0) - (this.failures.get(b.note_key) ?? 0))[0];
    if (this.stopped || !item) return false;
    const models = withModelBudgetScope(this.models, backgroundModelSite("figure_notes", item.note_key));
    const reply = await models.completeSimple(
      model,
      {
        systemPrompt: INSTRUCTIONS,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: `${item.kind === "table" ? "Table" : "Figure"} to describe, from "${item.document}", page ${item.page}: ${item.title}` },
              { type: "image", data: item.image, mimeType: item.mime },
            ],
            timestamp: Date.now(),
          },
        ],
        tools: [RECORD],
      },
      { ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking }), ...SHORT_CALL, signal: this.abort.signal },
    );
    if (this.stopped || reply.stopReason === "aborted" || reply.stopReason === "error") return false;
    const note = reply.content.flatMap((block) => (block.type === "toolCall" && block.name === RECORD.name && typeof block.arguments.note === "string" ? [block.arguments.note.trim()] : []))[0];
    if (!note) {
      this.failures.set(item.note_key, (this.failures.get(item.note_key) ?? 0) + 1);
      log.warn("a figure note was not written", { title: item.title, ...(reply.errorMessage ? { error: reply.errorMessage } : {}) });
      return true; // This attempt completed; let other eligible work continue before the next bounded retry.
    }
    const { stored } = await this.engine.storeNotes(`${choice.provider}/${choice.modelId}`, [{ note_key: item.note_key, note }]);
    log.info("figure note stored", { stored, kind: item.kind, page: item.page });
    return true;
  }
}
