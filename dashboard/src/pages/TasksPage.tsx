import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Play, RotateCcw, Send, Square, TerminalSquare } from "lucide-react";
import { api } from "@/lib/api";
import { copyText, formatDuration } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ActivityEvent, ProjectRecord, TaskSummary } from "@/lib/types";
import { StatusPill } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export function TasksPage({
  projects,
  activeProjectId,
  onSelectProjectId,
  lastEvent,
  onTasksChange,
}: {
  projects: ProjectRecord[];
  activeProjectId: string | null;
  onSelectProjectId: (id: string | null) => void;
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
      setDetail((res.task ?? res) as TaskSummary);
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
    if (termRef.current) termRef.current.scrollTop = termRef.current.scrollHeight;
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
        projectId: activeProjectId,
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
    if (s === "killed") return <StatusPill kind="warning" label="Killed" />;
    if (s === "error") return <StatusPill kind="error" label="Error" />;
    return <StatusPill kind="neutral" label="Exited" />;
  };

  return (
    <div className="mx-auto flex h-full max-w-[1440px] flex-col gap-4 pb-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">Tasks</h1>
          <p className="text-xs text-muted-foreground">
            Run shell commands in project scope with live stdout/stderr, stdin, and process-tree kill.
          </p>
        </div>
        <select
          value={activeProjectId ?? ""}
          onChange={(e) => onSelectProjectId(e.target.value || null)}
          className="h-8 rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <option value="">Default workspace</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              Project: {p.name}
            </option>
          ))}
        </select>
      </div>

      {/* Launcher */}
      <Card className="p-3">
        <form onSubmit={handleRun} className="flex flex-col gap-2 lg:flex-row lg:items-center">
          <Input
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder="Command (e.g. npm run build)"
            className="flex-1 font-mono"
          />
          <Input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Label (optional)"
            className="w-full lg:w-40"
          />
          <Input
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder="Relative cwd (optional)"
            className="w-full lg:w-44 font-mono"
          />
          <Button type="submit" size="sm" disabled={starting || !command.trim()}>
            <Play />
            <span>{starting ? "Starting…" : "Run"}</span>
          </Button>
        </form>
      </Card>

      {error && (
        <div className="rounded-md border border-rose-500/25 bg-rose-500/5 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
          {error}
        </div>
      )}

      {/* Split view */}
      <div className="grid min-h-[480px] flex-1 grid-cols-1 gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
        <Card className="flex min-h-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
            <span className="text-xs font-medium text-foreground tabular-nums">
              History ({tasks.length})
            </span>
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {tasks.filter((t) => t.status === "running").length} running
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border">
            {tasks.length === 0 ? (
              <div className="py-12 text-center text-xs text-muted-foreground">
                No tasks launched yet.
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
                      "flex w-full flex-col gap-1 px-3.5 py-2.5 text-left transition-colors",
                      active ? "bg-muted" : "hover:bg-muted/50",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-foreground">
                        {t.label || t.command}
                      </span>
                      {statusPill(t.status)}
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted-foreground">
                      {t.command}
                    </div>
                    <div className="flex items-center justify-between font-mono text-[10.5px] text-muted-foreground tabular-nums">
                      <span>{formatDuration(elapsed)}</span>
                      <span>
                        {t.exitCode !== null ? `exit ${t.exitCode}` : t.pid ? `pid ${t.pid}` : ""}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </Card>

        <Card className="flex min-h-0 flex-col overflow-hidden">
          {!detail ? (
            <div className="flex flex-1 flex-col items-center justify-center p-10 text-center">
              <TerminalSquare className="size-8 text-muted-foreground/50" />
              <p className="mt-3 text-sm font-medium text-foreground">Select a task</p>
            </div>
          ) : (
            <>
              <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-2.5 sm:items-center">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-xs font-semibold text-foreground">
                      {detail.label || detail.command}
                    </span>
                    {statusPill(detail.status)}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                    {detail.command} · {detail.cwd}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={async () => {
                      const ok = await copyText(detail.output ?? "");
                      if (ok) {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      }
                    }}
                  >
                    {copied ? <Check className="text-emerald-500" /> : <Copy />}
                    <span>Copy</span>
                  </Button>
                  <Button variant="outline" size="xs" onClick={() => handleRerun(detail)}>
                    <RotateCcw />
                    <span>Rerun</span>
                  </Button>
                  {detail.status === "running" && (
                    <Button variant="destructive" size="xs" onClick={() => handleKill(detail.id)}>
                      <Square className="fill-current size-2.5" />
                      <span>Kill</span>
                    </Button>
                  )}
                </div>
              </div>

              <pre
                ref={termRef}
                className="min-h-[300px] flex-1 overflow-auto bg-[#09090b] p-4 font-mono text-[12px] leading-relaxed text-zinc-200 whitespace-pre-wrap break-words"
              >
                {detail.output || (detail.status === "running" ? "Waiting for output…" : "(no output)")}
              </pre>

              {detail.status === "running" && (
                <form
                  onSubmit={handleSendInput}
                  className="flex items-center gap-2 border-t border-border bg-muted/40 p-2.5"
                >
                  <Input
                    value={stdinText}
                    onChange={(e) => setStdinText(e.target.value)}
                    placeholder="Send stdin input…"
                    className="flex-1 font-mono"
                  />
                  <Button type="submit" size="sm">
                    <Send />
                    <span>Send</span>
                  </Button>
                </form>
              )}
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
