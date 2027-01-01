/**
 * Long-running background task runner for the control API and agent tools.
 * Streams stdout/stderr into a 256 KB ring buffer and publishes lifecycle
 * events (`task.started`, `task.output`, `task.finished`) on the EventBus.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ControlEvent } from "../core/architecture-types.js";
import type { EventBus } from "./events.js";

export type TaskStatus = "running" | "exited" | "killed" | "error";

export interface TaskSummary {
  id: string;
  command: string;
  cwd: string;
  label: string;
  status: TaskStatus;
  pid?: number;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  elapsedMs: number;
  outputBytes: number;
  truncated: boolean;
}

export interface TaskDetail extends TaskSummary {
  output: string;
}

export interface StartTaskInput {
  command: string;
  cwd?: string;
  label?: string;
}

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_RETAINED_TASKS = 100;

interface InternalTask {
  id: string;
  command: string;
  cwd: string;
  label: string;
  status: TaskStatus;
  pid?: number;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  outputBuf: Buffer;
  truncated: boolean;
  killedByUser: boolean;
  settled: boolean;
  child: ChildProcess;
  done: Promise<void>;
}

export interface TaskManagerOptions {
  defaultCwd: string;
  eventBus?: EventBus;
  maxOutputBytes?: number;
}

/** Terminate a child process and its descendants (Windows `taskkill /T /F`, POSIX process group). */
export function terminateProcessTree(child: ChildProcess, isSettled: () => boolean = () => false): void {
  const pid = child.pid;
  if (!pid) {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        try { child.kill(); } catch { /* ignore */ }
      });
      killer.unref?.();
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
    }
    const timer = setTimeout(() => {
      if (!isSettled()) {
        try { process.kill(-pid, "SIGKILL"); } catch {
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
        }
      }
    }, 1500);
    timer.unref?.();
  }
}

export class TaskManager {
  private readonly defaultCwd: string;
  private readonly eventBus?: EventBus;
  private readonly maxOutputBytes: number;
  private readonly tasks = new Map<string, InternalTask>();

  constructor(opts: TaskManagerOptions) {
    this.defaultCwd = opts.defaultCwd;
    this.eventBus = opts.eventBus;
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  private emit(type: "task.started" | "task.output" | "task.finished", data: Record<string, unknown>): void {
    this.eventBus?.publish({
      type: type as ControlEvent["type"],
      at: Date.now(),
      data,
    });
  }

  private summarize(t: InternalTask): TaskSummary {
    const end = t.finishedAt ?? Date.now();
    return {
      id: t.id,
      command: t.command,
      cwd: t.cwd,
      label: t.label,
      status: t.status,
      ...(t.pid !== undefined ? { pid: t.pid } : {}),
      startedAt: t.startedAt,
      ...(t.finishedAt !== undefined ? { finishedAt: t.finishedAt } : {}),
      ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
      ...(t.signal !== undefined ? { signal: t.signal } : {}),
      elapsedMs: Math.max(0, end - t.startedAt),
      outputBytes: t.outputBuf.length,
      truncated: t.truncated,
    };
  }

  private appendOutput(t: InternalTask, chunk: Buffer | string, stream: "stdout" | "stderr"): void {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (!incoming.length) return;
    let next = Buffer.concat([t.outputBuf, incoming]);
    if (next.length > this.maxOutputBytes) {
      next = next.subarray(next.length - this.maxOutputBytes);
      t.truncated = true;
    }
    t.outputBuf = next;
    this.emit("task.output", {
      taskId: t.id,
      stream,
      chunk: incoming.toString("utf8"),
      outputBytes: t.outputBuf.length,
      truncated: t.truncated,
    });
  }

  private pruneOld(): void {
    if (this.tasks.size <= MAX_RETAINED_TASKS) return;
    const finished = [...this.tasks.values()]
      .filter((t) => t.status !== "running")
      .sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
    while (this.tasks.size > MAX_RETAINED_TASKS && finished.length) {
      const oldest = finished.shift()!;
      this.tasks.delete(oldest.id);
    }
  }

  start(input: StartTaskInput): TaskSummary {
    const command = typeof input.command === "string" ? input.command.trim() : "";
    if (!command) throw new Error("command is required");
    const cwd = input.cwd || this.defaultCwd;
    const label = input.label?.trim() || command.slice(0, 60);
    const id = `task_${randomUUID().slice(0, 8)}`;

    const isWin = process.platform === "win32";
    const child = isWin
      ? spawn("powershell.exe", ["-NoProfile", "-Command", command], {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        })
      : spawn("sh", ["-c", command], {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const task: InternalTask = {
      id,
      command,
      cwd,
      label,
      status: "running",
      pid: child.pid,
      startedAt: Date.now(),
      outputBuf: Buffer.alloc(0),
      truncated: false,
      killedByUser: false,
      settled: false,
      child,
      done,
    };

    const settle = (status: TaskStatus, exitCode: number | null, signal: string | null) => {
      if (task.settled) return;
      task.settled = true;
      task.status = task.killedByUser ? "killed" : status;
      task.exitCode = exitCode;
      task.signal = signal;
      task.finishedAt = Date.now();
      this.emit("task.finished", {
        ...this.summarize(task),
        taskId: task.id,
      });
      this.pruneOld();
      resolveDone();
    };

    child.stdin?.on("error", () => { /* ignore EPIPE after process exit */ });
    child.stdout?.on("data", (chunk: Buffer) => this.appendOutput(task, chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => this.appendOutput(task, chunk, "stderr"));
    child.on("error", (err) => {
      this.appendOutput(task, `${err.message}\n`, "stderr");
      settle("error", null, null);
    });
    child.on("close", (code, signal) => {
      settle(code === 0 ? "exited" : task.killedByUser ? "killed" : "exited", code, signal);
    });

    this.tasks.set(id, task);
    this.emit("task.started", {
      ...this.summarize(task),
      taskId: task.id,
    });
    return this.summarize(task);
  }

  list(): TaskSummary[] {
    return [...this.tasks.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((t) => this.summarize(t));
  }

  get(id: string): TaskDetail | undefined {
    const t = this.tasks.get(id);
    if (!t) return undefined;
    return {
      ...this.summarize(t),
      output: t.outputBuf.toString("utf8"),
    };
  }

  getTail(id: string, maxBytes = 8192): TaskDetail | undefined {
    const t = this.tasks.get(id);
    if (!t) return undefined;
    const buf = t.outputBuf.length > maxBytes ? t.outputBuf.subarray(t.outputBuf.length - maxBytes) : t.outputBuf;
    return {
      ...this.summarize(t),
      output: buf.toString("utf8"),
      truncated: t.truncated || t.outputBuf.length > maxBytes,
    };
  }

  private terminateTree(t: InternalTask): void {
    terminateProcessTree(t.child, () => t.settled);
  }

  kill(id: string): TaskSummary | undefined {
    const t = this.tasks.get(id);
    if (!t) return undefined;
    if (t.status === "running" && !t.settled) {
      t.killedByUser = true;
      this.terminateTree(t);
    }
    return this.summarize(t);
  }

  sendInput(id: string, input: string): { ok: boolean; error?: string; status?: number } {
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: "unknown task", status: 404 };
    if (t.status !== "running" || t.settled) {
      return { ok: false, error: "task is not running", status: 409 };
    }
    const stdin = t.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return { ok: false, error: "task stdin is closed", status: 409 };
    }
    stdin.write(input);
    return { ok: true };
  }

  async closeAll(timeoutMs = 2000): Promise<void> {
    const running = [...this.tasks.values()].filter((t) => !t.settled);
    if (!running.length) return;
    for (const t of running) {
      t.killedByUser = true;
      this.terminateTree(t);
    }
    await Promise.race([
      Promise.allSettled(running.map((t) => t.done)),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }
}
