import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { eventLabel, relativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ActivityEvent, FullSessionRecord, LogEntry, SessionSummary } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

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
          <h1 className="text-lg font-semibold tracking-tight text-foreground">Traffic</h1>
          <p className="text-xs text-muted-foreground">
            Saved stateful gateway sessions, transcripts, live WebSocket events, and logs.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Tabs value={tab} onValueChange={(v) => setTab(v as "sessions" | "traffic")}>
            <TabsList>
              <TabsTrigger value="sessions">Sessions ({sessions.length})</TabsTrigger>
              <TabsTrigger value="traffic">Live Events ({liveEvents.length})</TabsTrigger>
            </TabsList>
          </Tabs>
          <Button
            variant="outline"
            size="icon-sm"
            onClick={() => (tab === "sessions" ? loadSessions() : loadLogs())}
            title="Refresh"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {tab === "sessions" ? (
        <div className="grid min-h-[500px] flex-1 grid-cols-1 gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
          <Card className="flex min-h-0 flex-col overflow-hidden">
            <div className="border-b border-border px-3.5 py-2.5 text-xs font-medium text-foreground">
              Stateful Sessions
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border">
              {sessions.length === 0 ? (
                <div className="py-12 text-center text-xs text-muted-foreground">
                  No stateful sessions stored yet.
                </div>
              ) : (
                sessions.map((s) => (
                  <div
                    key={s.id}
                    className={cn(
                      "flex items-start justify-between gap-2 px-3.5 py-2.5 transition-colors",
                      selected?.id === s.id ? "bg-muted" : "hover:bg-muted/50",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => openSession(s.id)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="truncate text-xs font-medium text-foreground">
                        {s.label || s.id}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground tabular-nums">
                        <Badge variant="outline" className="font-mono text-[10px] px-1 py-0">
                          {s.provider}
                        </Badge>
                        <span>{s.turns} turns</span>
                        <span>· {s.tokens ?? 0} tok</span>
                        <span>· {relativeTime(s.lastUsed)}</span>
                      </div>
                    </button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => handleDelete(s.id)}
                      className="hover:text-destructive"
                      aria-label="Delete session"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                ))
              )}
            </div>
          </Card>

          <Card className="flex min-h-0 flex-col overflow-hidden">
            <div className="border-b border-border px-4 py-2.5 text-xs font-medium text-foreground">
              {selected ? `Transcript · ${selected.label || selected.id}` : "Transcript Viewer"}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-2.5">
              {!selected ? (
                <div className="py-16 text-center text-xs text-muted-foreground">
                  Select a session to inspect its turns.
                </div>
              ) : (
                (selected.turns ?? []).map((t, idx) => (
                  <div
                    key={idx}
                    className={cn(
                      "rounded-md border p-3 text-xs",
                      t.role === "user"
                        ? "border-border bg-muted/60"
                        : "border-border bg-card",
                    )}
                  >
                    <div className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {t.role}
                    </div>
                    <div className="whitespace-pre-wrap text-foreground leading-relaxed">
                      {t.content}
                    </div>
                  </div>
                ))
              )}
            </div>
          </Card>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Card className="flex max-h-[600px] flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
              <span className="text-xs font-medium text-foreground">Live WebSocket Events</span>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {liveEvents.length} buffered
              </span>
            </div>
            <div className="overflow-y-auto divide-y divide-border">
              {liveEvents.length === 0 ? (
                <div className="py-12 text-center text-xs text-muted-foreground">
                  Waiting for events…
                </div>
              ) : (
                liveEvents.map((ev, i) => (
                  <div key={`${ev.at}-${i}`} className="px-4 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">{eventLabel(ev.type)}</span>
                      <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
                        {relativeTime(ev.at)}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                      {JSON.stringify(ev.data ?? {})}
                    </div>
                  </div>
                ))
              )}
            </div>
          </Card>

          <Card className="flex max-h-[600px] flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-border px-4 py-2">
              <span className="text-xs font-medium text-foreground">Daemon Logs</span>
              <select
                value={levelFilter}
                onChange={(e) => setLevelFilter(e.target.value)}
                className="h-7 rounded-md border border-input bg-card px-2 text-xs text-foreground outline-none"
              >
                <option value="">All levels</option>
                <option value="info">info+</option>
                <option value="warn">warn+</option>
                <option value="error">error</option>
              </select>
            </div>
            <div className="overflow-y-auto divide-y divide-border font-mono text-[11px]">
              {logs.length === 0 ? (
                <div className="py-12 text-center font-sans text-xs text-muted-foreground">
                  No logs matching filter.
                </div>
              ) : (
                logs.map((l, idx) => (
                  <div key={idx} className="px-4 py-2">
                    <div className="flex items-center gap-2">
                      <Badge
                        variant={
                          l.level === "error"
                            ? "destructive"
                            : l.level === "warn"
                              ? "warning"
                              : "secondary"
                        }
                        className="font-mono text-[9.5px] uppercase px-1 py-0"
                      >
                        {l.level}
                      </Badge>
                      <span className="min-w-0 flex-1 truncate text-foreground">{l.msg}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                        {relativeTime(l.time)}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
