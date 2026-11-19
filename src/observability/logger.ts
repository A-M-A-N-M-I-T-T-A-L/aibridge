/** Structured, redacting logger with request-ID propagation (ARCHITECTURE.md §17.2). */
import { randomUUID } from "node:crypto";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  level: LogLevel;
  time: string;
  msg: string;
  requestId?: string;
  [field: string]: unknown;
}

export interface LoggerOptions {
  level?: LogLevel;
  sink?: (record: LogRecord) => void;
  redact?: string[];
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const DEFAULT_REDACT = [
  "authorization",
  "cookie",
  "set-cookie",
  "token",
  "password",
  "apikey",
  "api_key",
  "credential",
];

/** Recursively redact sensitive keys (case-insensitive). */
export function redact(value: unknown, keys: string[] = DEFAULT_REDACT): unknown {
  const bad = new Set(keys.map((k) => k.toLowerCase()));
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 8 || v == null) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (typeof v === "string") return v;
    if (typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = bad.has(k.toLowerCase()) ? "[REDACTED]" : walk(val, depth + 1);
    }
    return out;
  };
  return walk(value, 0);
}

export class Logger {
  readonly requestId?: string;
  private readonly level: LogLevel;
  private readonly sink: (record: LogRecord) => void;
  private readonly redactKeys: string[];

  constructor(opts: LoggerOptions = {}, requestId?: string) {
    this.level = opts.level ?? "info";
    this.sink = opts.sink ?? ((r) => console.log(JSON.stringify(r)));
    this.redactKeys = [...DEFAULT_REDACT, ...(opts.redact ?? [])];
    this.requestId = requestId;
  }

  child(requestId: string): Logger {
    return new Logger(
      { level: this.level, sink: this.sink, redact: this.redactKeys.slice(DEFAULT_REDACT.length) },
      requestId,
    );
  }

  private emit(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const record: LogRecord = {
      level,
      time: new Date().toISOString(),
      msg,
      ...(this.requestId ? { requestId: this.requestId } : {}),
      ...((redact(fields ?? {}, this.redactKeys) as Record<string, unknown>) ?? {}),
    };
    this.sink(record);
  }

  debug(msg: string, fields?: Record<string, unknown>): void { this.emit("debug", msg, fields); }
  info(msg: string, fields?: Record<string, unknown>): void { this.emit("info", msg, fields); }
  warn(msg: string, fields?: Record<string, unknown>): void { this.emit("warn", msg, fields); }
  error(msg: string, fields?: Record<string, unknown>): void { this.emit("error", msg, fields); }
}

let root: Logger | undefined;

/** Configure the process-wide logger (called once from the daemon). */
export function configureLogger(opts: LoggerOptions = {}): Logger {
  root = new Logger(opts);
  return root;
}

export function logger(): Logger {
  return root ?? (root = new Logger());
}

export function newRequestId(): string {
  return `req_${randomUUID()}`;
}
