// Starts and supervises the Python quant engine as a child process listening on a private socket.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createWriteStream, mkdirSync, mkdtempSync, chmodSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorFields, logger } from "../log.ts";
import { EngineClient } from "./client.ts";

const log = logger("engine");

type EngineHandle = {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  dispose?(): void;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
};

class ZygoteChildHandle extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private socket: Socket | undefined;

  attach(pid: number, socket: Socket): void {
    this.pid = pid;
    this.socket = socket;
  }

  markExited(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.socket?.destroy();
    this.socket = undefined;
    this.emit("exit", code, signal);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (!this.pid || this.exitCode !== null || this.signalCode !== null) return false;
    try {
      process.kill(this.pid, signal ?? "SIGTERM");
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    this.socket?.destroy();
    this.socket = undefined;
  }
}

export type EngineOptions = {
  python: string;
  projectDir: string;
  root: string;
  profile: string;
  startupSeconds?: number;
  env?: Record<string, string>;
};

export class EngineProcess {
  readonly client: EngineClient;
  private readonly options: EngineOptions;
  private child: EngineHandle | undefined;
  private stopping = false;
  private restarts = 0;
  private launchError: Error | undefined;
  private readonly socketDirectory: string;

  constructor(options: EngineOptions) {
    this.options = options;
    this.socketDirectory = mkdtempSync(join(tmpdir(), "raqs-engine-"));
    chmodSync(this.socketDirectory, 0o700);
    this.client = new EngineClient(join(this.socketDirectory, "engine.sock"));
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Start the engine and resolve once it answers health checks. */
  async start(): Promise<void> {
    this.stopping = false;
    this.client.stopped = false;
    await this.launch();
    // An engine that exits is reported at once; a slow one on a busy machine (imports take minutes under load) is waited for.
    try { await this.ready(this.options.startupSeconds ?? 300); }
    catch (error) { await this.stop(); throw error; }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.client.stopped = true;
    const child = this.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) { rmSync(this.socketDirectory, { recursive: true, force: true }); return; }
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    const deadline = new AbortController();
    const timeout = delay(5000, "timeout" as const, { signal: deadline.signal }).catch(() => "cancelled" as const);
    if ((await Promise.race([exited.then(() => "exited" as const), timeout])) === "timeout") {
      child.kill("SIGKILL");
      const killDeadline = new AbortController();
      const killWait = delay(2000, "timeout" as const, { signal: killDeadline.signal }).catch(() => "cancelled" as const);
      await Promise.race([exited, killWait]);
      killDeadline.abort();
      child.dispose?.();
    }
    deadline.abort();
    child.dispose?.();
    rmSync(this.socketDirectory, { recursive: true, force: true });
  }

  private async launch(): Promise<void> {
    this.launchError = undefined;
    const { python, projectDir, root, profile, env: extraEnv } = this.options;
    mkdirSync(join(root, "logs"), { recursive: true });
    const zygoteSock = process.env.RAQS_ENGINE_ZYGOTE_SOCK;
    if (zygoteSock) {
      await this.launchViaZygote(zygoteSock);
      return;
    }
    const output = createWriteStream(join(root, "logs", "engine.log"), { flags: "a" });
    const args = ["-B", "-m", "raqs", "--root", root, "--config", profile, "engine", "--socket", this.client.socketPath];
    const child = spawn(python, args, {
      cwd: projectDir,
      env: { ...process.env, ...extraEnv, PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.pipe(output);
    child.stderr?.pipe(output);
    child.once("error", (error) => { this.launchError = error; output.end(); });
    child.on("exit", (code, signal) => {
      output.end();
      this.onExit(code, signal);
    });
    this.child = child;
    log.info("engine starting", { pid: child.pid, root });
  }

  private launchViaZygote(zygoteSock: string): Promise<void> {
    const { projectDir, root, profile } = this.options;
    const handle = new ZygoteChildHandle();
    handle.on("exit", (code, signal) => this.onExit(code, signal));
    this.child = handle;
    return new Promise<void>((resolve) => {
      const conn = createConnection(zygoteSock);
      let settled = false;
      let buffer = "";
      const settle = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      conn.once("connect", () => {
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (typeof v === "string") env[k] = v;
        }
        if (this.options.env) Object.assign(env, this.options.env);
        env.PYTHONDONTWRITEBYTECODE = "1";
        conn.write(`${JSON.stringify({
          root,
          profile,
          socket: this.client.socketPath,
          log: join(root, "logs", "engine.log"),
          parent_pid: process.pid,
          cwd: projectDir,
          env,
        })}\n`);
      });
      conn.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as { pid?: number; exit?: boolean; code?: number | null; signal?: NodeJS.Signals | null; error?: string };
            if (msg.error) {
              this.launchError = new Error(`Engine zygote error: ${msg.error}`);
              conn.destroy();
              settle();
            } else if (typeof msg.pid === "number") {
              handle.attach(msg.pid, conn);
              log.info("engine starting", { pid: msg.pid, root, zygote: true });
              settle();
            } else if (msg.exit) {
              handle.markExited(msg.code ?? null, msg.signal ?? null);
            }
          } catch (err) {
            this.launchError = err instanceof Error ? err : new Error(String(err));
            conn.destroy();
            settle();
          }
        }
      });
      conn.once("error", (err) => {
        if (!settled) {
          this.launchError = err;
          settle();
        } else {
          handle.markExited(1, null);
        }
      });
      conn.once("close", () => {
        if (!settled) {
          this.launchError = new Error("Engine zygote closed before returning pid");
          settle();
        } else if (handle.exitCode === null && handle.signalCode === null) {
          handle.markExited(1, null);
        }
      });
    });
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.stopping) return;
    log.error("engine exited unexpectedly", { code, signal, restarts: this.restarts });
    this.restarts += 1;
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(this.restarts, 5));
    void delay(wait).then(() => {
      if (!this.stopping) void this.launch();
    });
  }

  private async ready(seconds: number): Promise<void> {
    const deadline = Date.now() + seconds * 1000;
    let last: unknown;
    while (Date.now() < deadline) {
      if (this.launchError) throw this.launchError;
      if (this.child?.exitCode !== null && this.child?.exitCode !== undefined) {
        throw new Error(`Engine exited during startup with code ${this.child.exitCode}; see logs/engine.log`);
      }
      if (this.child?.signalCode !== null && this.child?.signalCode !== undefined) {
        throw new Error(`Engine exited during startup with signal ${this.child.signalCode}; see logs/engine.log`);
      }
      try {
        const health = await this.client.health(AbortSignal.timeout(2000));
        if (health.ok) {
          log.info("engine ready", { source_version: health.source_version });
          this.restarts = 0;
          return;
        }
      } catch (error) {
        last = error;
      }
      await delay(30);
    }
    throw new Error(`Engine did not become ready in ${seconds}s: ${JSON.stringify(errorFields(last))}`);
  }
}
