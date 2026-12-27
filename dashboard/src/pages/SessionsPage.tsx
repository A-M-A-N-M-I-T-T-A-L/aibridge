import React, { useCallback, useEffect, useState } from "react";
import { Activity, MessageSquareText, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { cn, eventLabel, relativeTime } from "../lib/format";
import type { ActivityEvent, FullSessionRecord, LogEntry, SessionSummary } from "../lib/types";
import { StatusPill } from "../components/StatusBadge";

export function SessionsPage({ liveEvents }: { liveEvents: ActivityEvent[] }) {
  const [tab, setTab] = useState<"sessions" | "traffic">("sessions");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selected, setSelected] = useState<FullSessionRecord | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [levelFilter, setLevelFilter] = useState<string>("");
  const [loading, setLoading] = useState(false);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.sessions();
      setSessions(res.sessions ?? []);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLogs = useCallback(async () => {
    try {
      const res = await api.logs(levelFilter || undefined, 200);
      setLogs((res.logs ?? []).slice().reverse());
    } catch {
      /* ignore */
    }
  }, [levelFilter]);

  useEffect(() => {
    loadSessions();
    loadLogs();
  }, [loadSessions, loadLogs]);

  const openSession = async (id: string) => {
    try {
      const res = await api.session(id);
      setSelected(res.session);
    } catch {
      /* ignore */
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteSession(id);
      if (selected?.id === id) setSelected(null);
      loadSessions();
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="mx-auto flex h-full max-w-[1440px] flex-col gap-4 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text)]">
            Sessions & Traffic
          </h1>
          <p className="text-xs text-[var(--text-muted)]">
            Inspect stateful conversation transcripts and live WebSocket daemon events.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-full border border-[var(--border)] bg-[var(--surface)] p-1">
            <button
              type="button"
              onClick={() => setTab("sessions")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-xs font-medium",
                tab === "sessions" ? "bg-[var(--accent-soft)] text-[var(--accent)]" : "text-[var(--text-muted)]",
              )}
            >
              <MessageSquareText className="h-3.5 w-3.5" />
              <span>Sessions ({sessions.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab("traffic")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-xs font-medium",
                tab === "traffic" ? "bg-[var(--accent-soft)] text-[var(--accent)]" : "text-[var(--text-muted)]",
              )}
            >
              <Activity className="h-3.5 w-3.5" />
              <span>Live Traffic</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => (tab === "sessions" ? loadSessions() : loadLogs())}
            className="btn-ghost rounded-full p-2"
            title="Refresh"
          >
            <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {tab === "sessions" ? (
        <div className="grid min-h-[500px] flex-1 grid-cols-1 gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
          <section className="card flex min-h-0 flex-col overflow-hidden">
            <div className="border-b border-[var(--border)] px-4 py-3 text-xs font-semibold text-[var(--text)]">
              Stateful Conversations
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1.5">
              {sessions.length === 0 ? (
                <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                  No stateful conversation sessions stored yet.
                </div>
              ) : (
                sessions.map((s) => (
                  <div
                    key={s.id}
                    className={cn(
                      "group flex items-start justify-between gap-2 rounded-xl border p-3 transition-colors",
                      selected?.id === s.id
                        ? "border-[var(--accent)]/40 bg-[var(--accent-soft)]"
                        : "border-[var(--border)] bg-[var(--surface-subtle)]/50 hover:bg-[var(--surface-hover)]",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => openSession(s.id)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="truncate text-xs font-semibold text-[var(--text)]">
                        {s.label || s.id}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                        <StatusPill kind="cobalt" label={s.provider} />
                        <span>{s.turns} turns</span>
                        <span>· {s.tokens ?? 0} tok</span>
                        <span>· {relativeTime(s.lastUsed)}</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(s.id)}
                      className="rounded-lg p-1 text-[var(--text-faint)] hover:bg-rose-500/10 hover:text-rose-500"
                      title="Delete session"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="card flex min-h-0 flex-col overflow-hidden">
            <div className="border-b border-[var(--border)] px-4 py-3 text-xs font-semibold text-[var(--text)]">
              {selected ? `Transcript · ${selected.label || selected.id}` : "Transcript Viewer"}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-3">
              {!selected ? (
                <div className="py-16 text-center text-xs text-[var(--text-muted)]">
                  Select a session on the left to read its turns.
                </div>
              ) : (
                (selected.turns ?? []).map((t, idx) => (
                  <div
                    key={idx}
                    className={cn(
                      "rounded-xl border p-3 text-xs",
                      t.role === "user"
                        ? "border-[var(--accent)]/25 bg-[var(--accent-soft)]/60"
                        : "border-[var(--border)] bg-[var(--surface-subtle)]",
                    )}
                  >
                    <div className="mb-1 text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-faint)]">
                      {t.role}
                    </div>
                    <div className="whitespace-pre-wrap text-[var(--text)] leading-relaxed">{t.content}</div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <section className="card flex flex-col overflow-hidden max-h-[600px]">
            <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3">
              <span className="text-xs font-semibold text-[var(--text)]">Live WebSocket Events</span>
              <span className="text-[11px] text-[var(--text-faint)]">{liveEvents.length} buffered</span>
            </div>
            <div className="overflow-y-auto divide-y divide-[var(--border)]">
              {liveEvents.length === 0 ? (
                <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                  Waiting for live events…
                </div>
              ) : (
                liveEvents.map((ev, i) => (
                  <div key={`${ev.at}-${i}`} className="px-4 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[var(--text)]">{eventLabel(ev.type)}</span>
                      <span className="text-[10.5px] text-[var(--text-faint)]">{relativeTime(ev.at)}</span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                      {JSON.stringify(ev.data ?? {})}
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="card flex flex-col overflow-hidden max-h-[600px]">
            <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-2.5">
              <span className="text-xs font-semibold text-[var(--text)]">Daemon Logs</span>
              <select
                value={levelFilter}
                onChange={(e) => setLevelFilter(e.target.value)}
                className="input-surface rounded-lg px-2 py-1 text-xs"
              >
                <option value="">All levels</option>
                <option value="info">info+</option>
                <option value="warn">warn+</option>
                <option value="error">error</option>
              </select>
            </div>
            <div className="overflow-y-auto divide-y divide-[var(--border)] font-mono text-[11px]">
              {logs.length === 0 ? (
                <div className="py-12 text-center font-sans text-xs text-[var(--text-muted)]">
                  No logs matching filter.
                </div>
              ) : (
                logs.map((l, idx) => (
                  <div key={idx} className="px-4 py-2">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10px] font-bold uppercase",
                          l.level === "error"
                            ? "bg-rose-500/15 text-rose-500"
                            : l.level === "warn"
                              ? "bg-amber-500/15 text-amber-500"
                              : "bg-[var(--accent-soft)] text-[var(--accent)]",
                        )}
                      >
                        {l.level}
                      </span>
                      <span className="text-[var(--text)]">{l.msg}</span>
                      <span className="ml-auto text-[10px] text-[var(--text-faint)]">
                        {relativeTime(l.time)}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
