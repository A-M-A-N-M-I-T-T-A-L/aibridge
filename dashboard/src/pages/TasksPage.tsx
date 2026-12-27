import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Play,
  RotateCcw,
  Send,
  Square,
  TerminalSquare,
} from "lucide-react";
import { api } from "../lib/api";
import { cn, copyText, formatDuration } from "../lib/format";
import type { ActivityEvent, TaskSummary } from "../lib/types";
import { StatusPill } from "../components/StatusBadge";

export function TasksPage({
  lastEvent,
  onTasksChange,
}: {
  lastEvent: ActivityEvent | null;
  onTasksChange: (runningCount: number) => void;
}) {
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TaskSummary | null>(null);
  const [command, setCommand] = useState("");
  const [label, setLabel] = useState("");
  const [cwd, setCwd] = useState("");
  const [stdinText, setStdinText] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const termRef = useRef<HTMLPreElement>(null);
  const [, setTick] = useState(0);

  const loadTasks = useCallback(async () => {
    try {
      const res = await api.tasks();
      const list = (res.tasks ?? []).slice().sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      setTasks(list);
      onTasksChange(list.filter((t) => t.status === "running").length);
      if (!selectedId && list.length > 0) setSelectedId(list[0].id);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [selectedId, onTasksChange]);

  const loadDetail = useCallback(async (id: string) => {
    try {
      const res = await api.task(id);
      const t = (res.task ?? res) as TaskSummary;
      setDetail(t);
    } catch {
      /* ignore transient */
    }
  }, []);

  useEffect(() => {
    loadTasks();
  }, [loadTasks]);

  useEffect(() => {
    if (selectedId) loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  // Live WS updates
  useEffect(() => {
    if (!lastEvent || !lastEvent.type.startsWith("task.")) return;
    const tid = String(lastEvent.data?.taskId ?? lastEvent.data?.id ?? "");
    if (lastEvent.type === "task.output" && tid && tid === selectedId) {
      const chunk = String(lastEvent.data?.chunk ?? lastEvent.data?.text ?? lastEvent.data?.data ?? "");
      if (chunk) {
        setDetail((prev) =>
          prev && prev.id === tid ? { ...prev, output: (prev.output ?? "") + chunk } : prev,
        );
      }
    } else if (lastEvent.type === "task.started" || lastEvent.type === "task.finished") {
      loadTasks();
      if (tid && tid === selectedId) loadDetail(tid);
    }
  }, [lastEvent, selectedId, loadTasks, loadDetail]);

  // Polling fallback + elapsed clock while any task runs
  useEffect(() => {
    const hasRunning = tasks.some((t) => t.status === "running");
    if (!hasRunning) return;
    const poll = setInterval(() => {
      loadTasks();
      if (selectedId) loadDetail(selectedId);
    }, 2000);
    const clock = setInterval(() => setTick((x) => x + 1), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [tasks, selectedId, loadTasks, loadDetail]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.scrollTop = termRef.current.scrollHeight;
    }
  }, [detail?.output]);

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = command.trim();
    if (!cmd) return;
    setStarting(true);
    setError(null);
    try {
      const res = await api.startTask(cmd, {
        label: label.trim() || undefined,
        cwd: cwd.trim() || undefined,
      });
      const started = (res.task ?? res) as TaskSummary;
      setCommand("");
      setLabel("");
      await loadTasks();
      if (started?.id) {
        setSelectedId(started.id);
        setDetail(started);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const handleKill = async (id: string) => {
    try {
      await api.killTask(id);
      await loadTasks();
      await loadDetail(id);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleRerun = async (t: TaskSummary) => {
    try {
      const res = await api.startTask(t.command, { label: t.label, cwd: t.cwd });
      const started = (res.task ?? res) as TaskSummary;
      await loadTasks();
      if (started?.id) {
        setSelectedId(started.id);
        setDetail(started);
      }
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleSendInput = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !stdinText) return;
    try {
      await api.sendTaskInput(detail.id, stdinText.endsWith("\n") ? stdinText : `${stdinText}\n`);
      setStdinText("");
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const statusPill = (s: TaskSummary["status"]) => {
    if (s === "running") return <StatusPill kind="ready" label="Running" />;
    if (s === "killed") return <StatusPill kind="beta" label="Killed" />;
    if (s === "error") return <StatusPill kind="expired" label="Error" />;
    return <StatusPill kind="signin" label="Exited" />;
  };

  return (
    <div className="mx-auto flex h-full max-w-[1440px] flex-col gap-4 pb-4">
      <div>
        <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text)]">Background Tasks</h1>
        <p className="text-xs text-[var(--text-muted)]">
          Launch long-running commands with live streaming stdout/stderr, stdin input, and process-tree kill.
        </p>
      </div>

      {/* Launcher card */}
      <form onSubmit={handleRun} className="card p-4 flex flex-col gap-3 lg:flex-row lg:items-center">
        <input
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder="Command (e.g. npm run build, ping -n 10 127.0.0.1, python script.py)"
          className="input-surface flex-1 rounded-xl px-3.5 py-2 font-mono text-xs"
        />
        <input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Label (optional)"
          className="input-surface w-full lg:w-40 rounded-xl px-3 py-2 text-xs"
        />
        <input
          value={cwd}
          onChange={(e) => setCwd(e.target.value)}
          placeholder="Cwd (optional)"
          className="input-surface w-full lg:w-44 rounded-xl px-3 py-2 font-mono text-xs"
        />
        <button
          type="submit"
          disabled={starting || !command.trim()}
          className="btn-primary inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold shrink-0"
        >
          <Play className="h-3.5 w-3.5" />
          <span>{starting ? "Starting…" : "Run Task"}</span>
        </button>
      </form>

      {error && (
        <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-4 py-2 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {/* Split view */}
      <div className="grid min-h-[480px] flex-1 grid-cols-1 gap-4 lg:grid-cols-[330px_minmax(0,1fr)]">
        <section className="card flex min-h-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3">
            <span className="text-xs font-semibold text-[var(--text)]">Tasks ({tasks.length})</span>
            <span className="text-[11px] text-[var(--text-faint)]">
              {tasks.filter((t) => t.status === "running").length} running
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1.5">
            {tasks.length === 0 ? (
              <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                No tasks yet. Launch one above or ask AI Chat to run a task.
              </div>
            ) : (
              tasks.map((t) => {
                const elapsed = t.finishedAt ? t.finishedAt - t.startedAt : Date.now() - t.startedAt;
                const active = t.id === selectedId;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSelectedId(t.id)}
                    className={cn(
                      "flex w-full flex-col gap-1.5 rounded-xl border p-3 text-left transition-colors",
                      active
                        ? "border-[var(--accent)]/40 bg-[var(--accent-soft)]"
                        : "border-[var(--border)] bg-[var(--surface-subtle)]/50 hover:bg-[var(--surface-hover)]",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-[var(--text)]">
                        {t.label || t.command}
                      </span>
                      {statusPill(t.status)}
                    </div>
                    <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">{t.command}</div>
                    <div className="flex items-center justify-between text-[10.5px] text-[var(--text-faint)]">
                      <span>{formatDuration(elapsed)}</span>
                      <span>{t.exitCode !== null ? `exit ${t.exitCode}` : t.pid ? `pid ${t.pid}` : ""}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        <section className="card flex min-h-0 flex-col overflow-hidden">
          {!detail ? (
            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
              <TerminalSquare className="h-10 w-10 text-[var(--text-faint)] opacity-60" />
              <p className="mt-3 text-sm font-medium text-[var(--text)]">Select a task to view output</p>
            </div>
          ) : (
            <>
              <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-4 py-3 sm:items-center">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-[var(--text)]">
                      {detail.label || detail.command}
                    </span>
                    {statusPill(detail.status)}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {detail.command} · {detail.cwd}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={async () => {
                      const ok = await copyText(detail.output ?? "");
                      if (ok) {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      }
                    }}
                    className="btn-ghost inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium"
                  >
                    {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>Copy</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRerun(detail)}
                    className="btn-ghost inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>Rerun</span>
                  </button>
                  {detail.status === "running" && (
                    <button
                      type="button"
                      onClick={() => handleKill(detail.id)}
                      className="inline-flex items-center gap-1 rounded-lg bg-rose-500 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-600 transition-colors"
                    >
                      <Square className="h-3 w-3 fill-current" />
                      <span>Kill</span>
                    </button>
                  )}
                </div>
              </div>

              <pre
                ref={termRef}
                className="min-h-[300px] flex-1 overflow-auto bg-[var(--terminal-bg)] p-4 font-mono text-[12px] leading-relaxed text-[var(--terminal-text)] whitespace-pre-wrap break-words"
              >
                {detail.output || (detail.status === "running" ? "Waiting for output…" : "(no output)")}
              </pre>

              {detail.status === "running" && (
                <form
                  onSubmit={handleSendInput}
                  className="flex items-center gap-2 border-t border-[var(--border)] bg-[var(--surface-subtle)] p-2.5"
                >
                  <input
                    value={stdinText}
                    onChange={(e) => setStdinText(e.target.value)}
                    placeholder="Send stdin input…"
                    className="input-surface flex-1 rounded-lg px-3 py-1.5 font-mono text-xs"
                  />
                  <button
                    type="submit"
                    className="btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-semibold"
                  >
                    <Send className="h-3.5 w-3.5" />
                    <span>Send</span>
                  </button>
                </form>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
