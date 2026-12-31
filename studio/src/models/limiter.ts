/** At most `size` tasks at once; the rest queue in arrival order. A provider whose server takes few requests at a time
 * (the Codex CLI's subscription, a local server's slots) queues on our side, so a request's own timeout starts when it
 * is sent rather than while it waits. */
export class Limiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly size: number;

  constructor(size: number) {
    this.size = size;
  }

  /** Runs `task` in a slot and resolves true. A `signal` that aborts before a slot is free takes the request out of the
   * queue at once: the task does not run and the result is false, so a stopped request never waits behind others. */
  async run(task: () => Promise<void>, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.active >= this.size && !(await this.admitted(signal))) return false;
    this.active++;
    try {
      await task();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
    return true;
  }

  private admitted(signal: AbortSignal | undefined): Promise<boolean> {
    return new Promise((resolve) => {
      const enter = () => {
        signal?.removeEventListener("abort", leave);
        resolve(true);
      };
      const leave = () => {
        const at = this.waiting.indexOf(enter);
        if (at >= 0) this.waiting.splice(at, 1);
        resolve(false);
      };
      this.waiting.push(enter);
      signal?.addEventListener("abort", leave, { once: true });
    });
  }
}
