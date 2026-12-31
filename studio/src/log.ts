// Centralized structured logging. Never log secrets, full prompts or document bodies.

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = ORDER[(process.env.RAQS_LOG_LEVEL as Level | undefined) ?? "info"] ?? ORDER.info;

function write(level: Level, scope: string, message: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < threshold) return;
  const record = { time: new Date().toISOString(), level, scope, message, ...fields };
  process.stderr.write(`${JSON.stringify(record)}\n`);
}

export type Logger = {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
};

export function logger(scope: string): Logger {
  return {
    debug: (message, fields) => write("debug", scope, message, fields),
    info: (message, fields) => write("info", scope, message, fields),
    warn: (message, fields) => write("warn", scope, message, fields),
    error: (message, fields) => write("error", scope, message, fields),
  };
}

export function errorFields(error: unknown): Record<string, unknown> {
  return error instanceof Error ? { error: error.message, name: error.name } : { error: String(error) };
}
