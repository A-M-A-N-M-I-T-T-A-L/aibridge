import React, { useMemo, useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  ArrowUpRight,
  Check,
  Copy,
  FlaskConical,
  LogIn,
  LogOut,
  MessageSquare,
  Plus,
  Search,
  TerminalSquare,
  X,
} from "lucide-react";
import { api } from "@/lib/api";
import {
  copyText,
  eventLabel,
  formatDuration,
  providerStatus,
  relativeTime,
} from "@/lib/format";
import type { ActivityEvent, OverviewResponse, PageId, ProviderInfo } from "@/lib/types";
import {
  ProviderAvatar,
  ProviderStatusPill,
  StatusDot,
  StatusPill,
} from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

type FilterMode = "all" | "ready" | "beta" | "signin";

export function OverviewPage({
  overview,
  liveEvents,
  effectiveDark,
  onRefresh,
  onStartChat,
  onNavigate,
}: {
  overview: OverviewResponse | null;
  liveEvents: ActivityEvent[];
  effectiveDark: boolean;
  onRefresh: () => void;
  onStartChat: (modelId: string) => void;
  onNavigate: (p: PageId) => void;
}) {
  const [filter, setFilter] = useState<FilterMode>("all");
  const [tableSearch, setTableSearch] = useState("");
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{
    kind: "ok" | "error" | "info";
    title: string;
    detail?: string;
    cmd?: string;
  } | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const providers = overview?.providers ?? [];
  const counts = overview?.counts ?? {
    total: 0,
    live: 0,
    beta: 0,
    saved: 0,
    valid: 0,
    expired: 0,
    anonymous: 0,
    activeTasks: 0,
    sessions: 0,
    requests: 0,
    errors: 0,
  };

  const totalModels = useMemo(
    () => providers.reduce((acc, p) => acc + p.models.length, 0),
    [providers],
  );

  const sessionCards = useMemo(() => {
    const logged = providers.filter((p) => p.saved || p.anonymous);
    logged.sort((a, b) => {
      if (a.beta !== b.beta) return a.beta ? 1 : -1;
      if (a.saved && !b.saved) return -1;
      if (!a.saved && b.saved) return 1;
      return (
        (b.capturedAt ? Date.parse(b.capturedAt) : 0) -
        (a.capturedAt ? Date.parse(a.capturedAt) : 0)
      );
    });
    return logged.slice(0, 6);
  }, [providers]);

  const filteredProviders = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    return providers.filter((p) => {
      const st = providerStatus(p).kind;
      if (filter === "ready" && !(st === "ready" || st === "anon")) return false;
      if (filter === "beta" && !p.beta) return false;
      if (filter === "signin" && (p.saved || p.anonymous)) return false;
      if (!q) return true;
      return (
        p.id.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        p.models.some((m) => m.toLowerCase().includes(q))
      );
    });
  }, [providers, filter, tableSearch]);

  const handleTest = async (p: ProviderInfo) => {
    setBusy((b) => ({ ...b, [p.id]: "test" }));
    try {
      const res = await api.testProvider(p.id);
      if (res.ok) {
        setNotice({ kind: "ok", title: `${p.name} session verified`, detail: "Probe succeeded." });
      } else {
        setNotice({ kind: "error", title: `${p.name} probe failed`, detail: res.reason ?? "Unknown error" });
      }
      onRefresh();
    } catch (e) {
      setNotice({ kind: "error", title: `${p.name} test failed`, detail: (e as Error).message });
    } finally {
      setBusy((b) => {
        const n = { ...b };
        delete n[p.id];
        return n;
      });
    }
  };

  const handleLogin = async (p: ProviderInfo) => {
    setBusy((b) => ({ ...b, [p.id]: "login" }));
    try {
      const res = await api.loginProvider(p.id);
      if (res.ok) {
        const extra =
          res.mode === "cdp"
            ? `Captured ${res.cookieCount ?? 0} cookies via CDP :${res.port ?? 9222}.`
            : "Anonymous session initialized.";
        setNotice({ kind: "ok", title: `${p.name} connected`, detail: extra });
        onRefresh();
      } else {
        setNotice({
          kind: "info",
          title: `Sign in to ${p.name}`,
          detail: res.error ?? "Start a Chromium browser with remote debugging or run CLI login.",
          cmd: res.relaunchCommand ?? `aibridge login ${p.id}`,
        });
      }
    } catch (e) {
      setNotice({ kind: "error", title: `Login failed for ${p.name}`, detail: (e as Error).message });
    } finally {
      setBusy((b) => {
        const n = { ...b };
        delete n[p.id];
        return n;
      });
    }
  };

  const handleLogout = async (p: ProviderInfo) => {
    setBusy((b) => ({ ...b, [p.id]: "logout" }));
    try {
      await api.deleteProviderSession(p.id);
      setNotice({ kind: "ok", title: `${p.name} session removed` });
      onRefresh();
    } catch (e) {
      setNotice({ kind: "error", title: `Could not remove ${p.name}`, detail: (e as Error).message });
    } finally {
      setBusy((b) => {
        const n = { ...b };
        delete n[p.id];
        return n;
      });
    }
  };

  const gaugeData = useMemo(() => {
    const readyCount = providers.filter((p) => providerStatus(p).kind === "ready").length;
    const anonCount = providers.filter((p) => providerStatus(p).kind === "anon").length;
    const betaCount = providers.filter((p) => providerStatus(p).kind === "beta").length;
    const expiredCount = providers.filter((p) => providerStatus(p).kind === "expired").length;
    const signinCount = Math.max(0, providers.length - readyCount - anonCount - betaCount - expiredCount);
    const primaryInk = effectiveDark ? "#fafafa" : "#18181b";
    const anonInk = effectiveDark ? "#71717a" : "#71717a";
    const trackInk = effectiveDark ? "#27272a" : "#e4e4e7";
    const items = [
      { name: "Ready", value: readyCount, color: primaryInk },
      { name: "Anonymous", value: anonCount, color: anonInk },
      { name: "Beta", value: betaCount, color: "#f59e0b" },
      { name: "Expired", value: expiredCount, color: "#f43f5e" },
      { name: "Sign in", value: signinCount, color: trackInk },
    ].filter((d) => d.value > 0);
    return {
      items: items.length ? items : [{ name: "Empty", value: 1, color: trackInk }],
      readyCount,
      anonCount,
      betaCount,
      expiredCount,
      signinCount,
      pct: providers.length ? Math.round(((readyCount + anonCount) / providers.length) * 100) : 0,
    };
  }, [providers, effectiveDark]);

  const feed = useMemo(() => {
    const merged = [...liveEvents, ...(overview?.recentActivity ?? [])];
    merged.sort((a, b) => (b.at || 0) - (a.at || 0));
    return merged.slice(0, 7);
  }, [liveEvents, overview?.recentActivity]);

  const timeline = overview?.chart?.timeline ?? [];
  const byProvider = overview?.chart?.byProvider ?? [];
  const chartTimeline = timeline.length
    ? timeline
    : [
        { bucket: "-5m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "-4m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "-3m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "-2m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "-1m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "now", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
      ];

  const seriesPrimary = effectiveDark ? "#fafafa" : "#18181b";
  const seriesSecondary = "#f43f5e";
  const axisColor = effectiveDark ? "#71717a" : "#71717a";
  const gridColor = effectiveDark ? "#27272a" : "#e4e4e7";
  const tooltipStyle = {
    backgroundColor: effectiveDark ? "#111113" : "#ffffff",
    border: `1px solid ${effectiveDark ? "#27272a" : "#e4e4e7"}`,
    borderRadius: "6px",
    fontSize: "11.5px",
    color: effectiveDark ? "#fafafa" : "#09090b",
    boxShadow: "0 4px 12px rgba(0,0,0,0.08)",
  };

  const connectFallback = () => {
    const first = providers.find((p) => !p.saved && !p.anonymous && !p.beta) ?? providers[0];
    if (first) handleLogin(first);
  };

  return (
    <div className="mx-auto max-w-[1440px] space-y-5 pb-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">Overview</h1>
          <p className="text-xs text-muted-foreground tabular-nums">
            {counts.total || providers.length} providers · {totalModels} models
            {overview?.uptimeMs ? ` · up ${formatDuration(overview.uptimeMs)}` : ""}
            {overview?.cdpPort ? ` · CDP :${overview.cdpPort}` : " · CDP offline"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => onNavigate("tasks")}>
            <TerminalSquare />
            <span>Tasks</span>
            {counts.activeTasks > 0 && (
              <span className="ml-0.5 font-mono text-[10px] tabular-nums">{counts.activeTasks}</span>
            )}
          </Button>
          <Button variant="outline" size="sm" onClick={() => onNavigate("chat")}>
            <MessageSquare />
            <span>Open Chat</span>
          </Button>
          <Button size="sm" onClick={connectFallback}>
            <Plus />
            <span>Connect Provider</span>
          </Button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            Ready Providers
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
              {gaugeData.readyCount + gaugeData.anonCount}
            </span>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              / {providers.length}
            </span>
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            Saved Sessions
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
              {counts.saved}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {counts.expired > 0 ? `${counts.expired} expired` : `${counts.beta} beta`}
            </span>
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            Requests
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
              {counts.requests}
            </span>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {counts.errors > 0 ? `${counts.errors} err` : "0 err"}
            </span>
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            Active Tasks
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
              {counts.activeTasks}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {counts.sessions} stored chats
            </span>
          </div>
        </Card>
      </div>

      {/* Inline action notice */}
      {notice && (
        <div
          className={`flex flex-col gap-2 rounded-md border px-3.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between ${
            notice.kind === "ok"
              ? "border-emerald-500/25 bg-emerald-500/5 text-emerald-700 dark:text-emerald-400"
              : notice.kind === "error"
                ? "border-rose-500/25 bg-rose-500/5 text-rose-700 dark:text-rose-400"
                : "border-border bg-card text-foreground"
          }`}
        >
          <div className="min-w-0">
            <div className="font-medium">{notice.title}</div>
            {notice.detail && <div className="mt-0.5 opacity-80">{notice.detail}</div>}
            {notice.cmd && (
              <div className="mt-1.5 inline-flex max-w-full items-center gap-2 rounded border border-border bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
                <span className="truncate">{notice.cmd}</span>
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await copyText(notice.cmd!);
                    if (ok) {
                      setCopiedCmd(true);
                      setTimeout(() => setCopiedCmd(false), 1800);
                    }
                  }}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  title="Copy command"
                >
                  {copiedCmd ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="self-start sm:self-center rounded p-1 opacity-70 hover:opacity-100"
            aria-label="Dismiss"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* Main 2-column grid */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_310px]">
        <div className="min-w-0 space-y-4">
          {/* Logged-in Sessions grid */}
          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
              <div>
                <CardTitle>Logged-in Sessions</CardTitle>
                <CardDescription>
                  Ready browser and anonymous sessions for <code className="font-mono">/v1/chat/completions</code>
                </CardDescription>
              </div>
              <Button variant="ghost" size="icon-sm" onClick={() => onNavigate("sessions")} title="Traffic">
                <ArrowUpRight className="size-3.5" />
              </Button>
            </CardHeader>
            <CardContent>
              {sessionCards.length === 0 ? (
                <div className="rounded-md border border-dashed border-border bg-muted/40 py-8 text-center">
                  <p className="text-xs font-medium text-foreground">No saved sessions yet</p>
                  <p className="mt-1 text-[11.5px] text-muted-foreground">
                    Connect a browser session via CDP or initialize anonymous LongCat.
                  </p>
                  <Button size="sm" variant="outline" className="mt-3" onClick={() => onNavigate("chat")}>
                    Open Chat
                  </Button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {sessionCards.map((p) => {
                    const st = providerStatus(p);
                    const defaultModel = `${p.id}/${p.defaultModel ?? p.models[0] ?? "default"}`;
                    return (
                      <div
                        key={p.id}
                        className="flex flex-col justify-between rounded-md border border-border bg-background p-3 gap-3"
                      >
                        <div className="space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <StatusPill kind={st.kind} label={st.label} />
                            <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
                              {p.models.length} models
                            </span>
                          </div>
                          <div className="flex items-center gap-2.5">
                            <ProviderAvatar id={p.id} name={p.name} size="md" />
                            <div className="min-w-0">
                              <div className="truncate text-[13px] font-medium text-foreground">
                                {p.name}
                              </div>
                              <div className="truncate text-[11px] text-muted-foreground">
                                {p.capturedAt
                                  ? relativeTime(p.capturedAt)
                                  : p.anonymous
                                    ? "No auth required"
                                    : "Ready"}
                              </div>
                            </div>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="xs"
                            className="flex-1"
                            onClick={() => onStartChat(defaultModel)}
                          >
                            <MessageSquare />
                            <span>Chat</span>
                          </Button>
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={busy[p.id] === "test"}
                            onClick={() => handleTest(p)}
                          >
                            <FlaskConical />
                            <span>{busy[p.id] === "test" ? "…" : "Test"}</span>
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Charts */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle>Requests &amp; Errors</CardTitle>
                <CardDescription className="tabular-nums">
                  {counts.requests} requests · {counts.errors} errors
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="h-[185px] w-full">
                  <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                    <AreaChart data={chartTimeline} margin={{ top: 8, right: 6, left: -24, bottom: 0 }}>
                      <defs>
                        <linearGradient id="reqMono" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor={seriesPrimary} stopOpacity={effectiveDark ? 0.16 : 0.1} />
                          <stop offset="95%" stopColor={seriesPrimary} stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                      <XAxis dataKey="bucket" tick={{ fontSize: 10.5, fill: axisColor }} axisLine={false} tickLine={false} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 10.5, fill: axisColor }} axisLine={false} tickLine={false} />
                      <Tooltip contentStyle={tooltipStyle} />
                      <Area isAnimationActive={false} type="monotone" dataKey="errors" stroke={seriesSecondary} strokeWidth={1.5} fill="none" name="Errors" />
                      <Area isAnimationActive={false} type="monotone" dataKey="requests" stroke={seriesPrimary} strokeWidth={1.75} fill="url(#reqMono)" name="Requests" />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle>Calls by Provider</CardTitle>
                <CardDescription>
                  {byProvider.length ? `${byProvider.length} active` : "Awaiting traffic"}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="h-[185px] w-full">
                  {byProvider.length === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center rounded-md border border-dashed border-border bg-muted/30 text-center">
                      <p className="text-xs text-muted-foreground">No requests recorded yet</p>
                      <Button variant="link" size="xs" className="mt-1" onClick={() => onNavigate("chat")}>
                        Send a chat message
                      </Button>
                    </div>
                  ) : (
                    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                      <BarChart data={byProvider.slice(0, 7)} margin={{ top: 8, right: 6, left: -24, bottom: 0 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                        <XAxis dataKey="provider" tick={{ fontSize: 10.5, fill: axisColor }} axisLine={false} tickLine={false} />
                        <YAxis allowDecimals={false} tick={{ fontSize: 10.5, fill: axisColor }} axisLine={false} tickLine={false} />
                        <Tooltip contentStyle={tooltipStyle} />
                        <Bar isAnimationActive={false} dataKey="requests" fill={seriesPrimary} radius={[3, 3, 0, 0]} name="Requests" maxBarSize={26} />
                        <Bar isAnimationActive={false} dataKey="errors" fill={seriesSecondary} radius={[3, 3, 0, 0]} name="Errors" maxBarSize={16} />
                      </BarChart>
                    </ResponsiveContainer>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Ruled Providers table */}
          <Card className="overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Providers</h2>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {filteredProviders.length} of {providers.length} shown
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Tabs value={filter} onValueChange={(v) => setFilter(v as FilterMode)}>
                  <TabsList>
                    <TabsTrigger value="all">All</TabsTrigger>
                    <TabsTrigger value="ready">Ready</TabsTrigger>
                    <TabsTrigger value="beta">Beta</TabsTrigger>
                    <TabsTrigger value="signin">Sign in</TabsTrigger>
                  </TabsList>
                </Tabs>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={tableSearch}
                    onChange={(e) => setTableSearch(e.target.value)}
                    placeholder="Filter…"
                    className="w-40 pl-8"
                  />
                </div>
              </div>
            </div>

            <Table className="min-w-[660px]">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="pl-4">Provider</TableHead>
                  <TableHead>Captured</TableHead>
                  <TableHead>Models</TableHead>
                  <TableHead>Traffic</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="pr-4 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredProviders.map((p) => {
                  const defaultModel = `${p.id}/${p.defaultModel ?? p.models[0] ?? "default"}`;
                  const rowBusy = busy[p.id];
                  return (
                    <TableRow key={p.id}>
                      <TableCell className="pl-4">
                        <div className="flex items-center gap-2.5">
                          <ProviderAvatar id={p.id} name={p.name} size="sm" />
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-foreground">{p.name}</div>
                            <div className="font-mono text-[10.5px] text-muted-foreground">{p.id}</div>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="text-muted-foreground whitespace-nowrap">
                        {p.capturedAt ? relativeTime(p.capturedAt) : p.anonymous ? "anonymous" : "—"}
                      </TableCell>
                      <TableCell className="font-mono text-muted-foreground tabular-nums">
                        {p.models.length}
                      </TableCell>
                      <TableCell className="font-mono whitespace-nowrap tabular-nums">
                        <span>{p.requests ?? 0}</span>
                        <span className="text-muted-foreground"> req</span>
                        {(p.errors ?? 0) > 0 && (
                          <span className="ml-1.5 text-rose-600 dark:text-rose-400">{p.errors} err</span>
                        )}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <ProviderStatusPill provider={p} />
                      </TableCell>
                      <TableCell className="pr-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <Button variant="ghost" size="xs" onClick={() => onStartChat(defaultModel)}>
                            Chat
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={rowBusy === "test"}
                            onClick={() => handleTest(p)}
                          >
                            {rowBusy === "test" ? "…" : "Test"}
                          </Button>
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={rowBusy === "login"}
                            onClick={() => handleLogin(p)}
                          >
                            <LogIn />
                            <span>{rowBusy === "login" ? "…" : p.saved ? "Sync" : "Login"}</span>
                          </Button>
                          {p.saved && (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              disabled={rowBusy === "logout"}
                              onClick={() => handleLogout(p)}
                              className="hover:text-destructive"
                              title="Remove session"
                            >
                              <LogOut className="size-3.5" />
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
                {filteredProviders.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                      No providers match filter.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Card>
        </div>

        {/* Right rail */}
        <div className="space-y-4">
          {/* Session Health arc gauge */}
          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0 pb-1">
              <CardTitle>Session Health</CardTitle>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {providers.length} total
              </span>
            </CardHeader>
            <CardContent>
              <div className="relative h-[155px] w-full">
                <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                  <PieChart>
                    <Pie
                      isAnimationActive={false}
                      data={gaugeData.items}
                      dataKey="value"
                      cx="50%"
                      cy="84%"
                      startAngle={180}
                      endAngle={0}
                      innerRadius="70%"
                      outerRadius="90%"
                      paddingAngle={2}
                      cornerRadius={4}
                      stroke="none"
                    >
                      {gaugeData.items.map((entry) => (
                        <Cell key={entry.name} fill={entry.color} />
                      ))}
                    </Pie>
                    <Tooltip contentStyle={tooltipStyle} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="pointer-events-none absolute inset-x-0 bottom-[16px] flex flex-col items-center">
                  <span className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                    {gaugeData.pct}%
                  </span>
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    {gaugeData.readyCount + gaugeData.anonCount} / {providers.length} ready
                  </span>
                </div>
              </div>

              <div className="mt-2 space-y-2 border-t border-border pt-3 text-xs">
                {[
                  { label: "Ready sessions", value: gaugeData.readyCount, dot: "ready" as const },
                  { label: "Anonymous", value: gaugeData.anonCount, dot: "anon" as const },
                  { label: "Beta / limited", value: gaugeData.betaCount, dot: "beta" as const },
                  { label: "Expired", value: gaugeData.expiredCount, dot: "expired" as const },
                  { label: "Needs sign-in", value: gaugeData.signinCount, dot: "signin" as const },
                ].map((row) => (
                  <div key={row.label} className="flex items-center justify-between">
                    <span className="flex items-center gap-2 text-muted-foreground">
                      <StatusDot kind={row.dot} />
                      {row.label}
                    </span>
                    <span className="font-mono font-medium text-foreground tabular-nums">
                      {row.value}
                    </span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          {/* Activity Feed */}
          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle>Activity Feed</CardTitle>
              <Button variant="ghost" size="icon-xs" onClick={() => onNavigate("sessions")} title="Traffic">
                <ArrowUpRight className="size-3.5" />
              </Button>
            </CardHeader>
            <CardContent>
              {feed.length === 0 ? (
                <div className="rounded-md border border-dashed border-border bg-muted/30 px-3 py-6 text-center text-xs text-muted-foreground">
                  No recent events.
                </div>
              ) : (
                <ul className="divide-y divide-border">
                  {feed.map((ev, i) => {
                    const isErr =
                      ev.type.includes("error") ||
                      ev.type.includes("expired") ||
                      ev.data?.level === "error";
                    const isTask = ev.type.startsWith("task.");
                    return (
                      <li key={`${ev.at}-${i}`} className="flex items-start gap-2.5 py-2.5 first:pt-0 last:pb-0">
                        <StatusDot
                          kind={isErr ? "error" : isTask ? "warning" : "ready"}
                          className="mt-1.5"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-foreground">
                            {eventLabel(ev.type)}
                            {ev.providerId ? ` · ${ev.providerId}` : ""}
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                            {String(
                              ev.data?.msg ??
                                ev.data?.message ??
                                ev.data?.label ??
                                ev.data?.model ??
                                ev.requestId ??
                                "event",
                            )}
                          </div>
                          <div className="mt-0.5 text-[10.5px] text-muted-foreground/80 tabular-nums">
                            {relativeTime(ev.at)}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
