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
  Filter,
  FlaskConical,
  LogIn,
  LogOut,
  MessageSquare,
  Plus,
  Search,
  Sparkles,
  TerminalSquare,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import {
  cn,
  copyText,
  eventLabel,
  formatDuration,
  greetingText,
  providerStatus,
  relativeTime,
} from "../lib/format";
import type { ActivityEvent, OverviewResponse, PageId, ProviderInfo } from "../lib/types";
import { ProviderAvatar, ProviderStatusPill, StatusPill } from "../components/StatusBadge";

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

  // Logged-in / ready sessions strip
  const sessionCards = useMemo(() => {
    const logged = providers.filter((p) => p.saved || p.anonymous);
    logged.sort((a, b) => {
      if (a.beta !== b.beta) return a.beta ? 1 : -1;
      if (a.saved && !b.saved) return -1;
      if (!a.saved && b.saved) return 1;
      return (b.capturedAt ? Date.parse(b.capturedAt) : 0) - (a.capturedAt ? Date.parse(a.capturedAt) : 0);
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
            ? `Captured ${res.cookieCount ?? 0} cookies via CDP port ${res.port ?? 9222}.`
            : "Anonymous session initialized.";
        setNotice({ kind: "ok", title: `${p.name} connected`, detail: extra });
        onRefresh();
      } else {
        setNotice({
          kind: "info",
          title: `Sign in to ${p.name}`,
          detail: res.error ?? "Start Chrome/Brave with remote debugging or run the CLI login command.",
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

  // Semi-circle arc gauge data (matches reference "Storage Overview")
  const gaugeData = useMemo(() => {
    const readyCount = providers.filter((p) => {
      const k = providerStatus(p).kind;
      return k === "ready";
    }).length;
    const anonCount = providers.filter((p) => providerStatus(p).kind === "anon").length;
    const betaCount = providers.filter((p) => providerStatus(p).kind === "beta").length;
    const expiredCount = providers.filter((p) => providerStatus(p).kind === "expired").length;
    const signinCount = Math.max(0, providers.length - readyCount - anonCount - betaCount - expiredCount);
    const items = [
      { name: "Ready", value: readyCount, color: "#4f6ef7" },
      { name: "Anonymous", value: anonCount, color: "#8b5cf6" },
      { name: "Beta", value: betaCount, color: "#f59e0b" },
      { name: "Expired", value: expiredCount, color: "#f43f5e" },
      { name: "Sign in", value: signinCount, color: effectiveDark ? "#2a3550" : "#e2e8f0" },
    ].filter((d) => d.value > 0);
    return {
      items: items.length ? items : [{ name: "Empty", value: 1, color: effectiveDark ? "#2a3550" : "#e2e8f0" }],
      readyCount,
      anonCount,
      betaCount,
      expiredCount,
      signinCount,
      pct: providers.length ? Math.round(((readyCount + anonCount) / providers.length) * 100) : 0,
    };
  }, [providers, effectiveDark]);

  // Combined recent activity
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
        { bucket: "−5m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "−4m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "−3m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "−2m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "−1m", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
        { bucket: "now", requests: 0, errors: 0, avgLatencyMs: 0, tokens: 0 },
      ];

  const totalModels = useMemo(
    () => providers.reduce((acc, p) => acc + p.models.length, 0),
    [providers],
  );

  const axisColor = effectiveDark ? "#64748b" : "#94a3b8";
  const gridColor = effectiveDark ? "#1e293f" : "#e8edf6";
  const tooltipStyle = {
    backgroundColor: effectiveDark ? "#131926" : "#ffffff",
    border: `1px solid ${effectiveDark ? "#2a3854" : "#e2e8f0"}`,
    borderRadius: "12px",
    fontSize: "12px",
    color: effectiveDark ? "#eef2ff" : "#121a2d",
    boxShadow: "0 10px 25px -10px rgba(15,23,42,0.25)",
  };

  const connectFallback = () => {
    const first = providers.find((p) => !p.saved && !p.anonymous && !p.beta) ?? providers[0];
    if (first) handleLogin(first);
  };

  return (
    <div className="mx-auto max-w-[1440px] space-y-5 pb-6">
      {/* Greeting + Action pills row */}
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="text-[26px] font-semibold tracking-tight text-[var(--text)] leading-tight">
            {greetingText()}!
          </h1>
          <p className="mt-1 text-sm text-[var(--text-muted)]">
            {counts.saved} saved · {gaugeData.readyCount + gaugeData.anonCount} ready · {gaugeData.betaCount} beta · {counts.total || providers.length} providers · {totalModels} models
            {overview?.uptimeMs ? ` · up ${formatDuration(overview.uptimeMs)}` : ""}
            {overview?.cdpPort ? ` · CDP :${overview.cdpPort}` : ""}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex items-center rounded-full border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
            {(
              [
                ["all", "All"],
                ["ready", "Ready"],
                ["beta", "Beta"],
              ] as Array<[FilterMode, string]>
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setFilter(val)}
                className={cn(
                  "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                  filter === val
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text)]",
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => onNavigate("tasks")}
            className="btn-ghost inline-flex items-center gap-2 rounded-full px-3.5 py-2 text-xs font-medium"
          >
            <TerminalSquare className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>Tasks</span>
            {counts.activeTasks > 0 && (
              <span className="rounded-full bg-emerald-500/15 px-1.5 text-[10px] font-bold text-emerald-600 dark:text-emerald-400">
                {counts.activeTasks}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => onNavigate("chat")}
            className="btn-spark inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs font-semibold"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>AI Chat</span>
          </button>

          <button
            type="button"
            onClick={connectFallback}
            className="btn-primary inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Connect Provider</span>
          </button>
        </div>
      </div>

      {/* Inline action notice banner */}
      {notice && (
        <div
          className={cn(
            "flex flex-col gap-2 rounded-2xl border px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between",
            notice.kind === "ok"
              ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200"
              : notice.kind === "error"
                ? "border-rose-500/25 bg-rose-500/10 text-rose-800 dark:text-rose-200"
                : "border-[var(--accent)]/30 bg-[var(--accent-soft)] text-[var(--text)]",
          )}
        >
          <div className="min-w-0">
            <div className="font-semibold text-[13px]">{notice.title}</div>
            {notice.detail && <div className="text-xs opacity-85 mt-0.5">{notice.detail}</div>}
            {notice.cmd && (
              <div className="mt-2 inline-flex max-w-full items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text)]">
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
                  className="shrink-0 text-[var(--text-muted)] hover:text-[var(--accent)]"
                  title="Copy command"
                >
                  {copiedCmd ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="self-start sm:self-center rounded-lg p-1 opacity-70 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Main 2-column grid matching inspiration image */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        {/* Left main column */}
        <div className="min-w-0 space-y-5">
          {/* Logged-in Sessions strip */}
          <section className="card p-5">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h2 className="text-[15px] font-semibold text-[var(--text)]">Logged-in Sessions</h2>
                <p className="text-xs text-[var(--text-muted)]">
                  Active browser sessions &amp; anonymous providers ready for{" "}
                  <code className="font-mono text-[11px]">/v1/chat/completions</code>
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("sessions")}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--text-muted)] hover:text-[var(--accent)] hover:border-[var(--accent)]/40 transition-colors"
                title="View all sessions"
              >
                <ArrowUpRight className="h-4 w-4" />
              </button>
            </div>

            {sessionCards.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--surface-subtle)] py-8 text-center">
                <p className="text-sm font-medium text-[var(--text)]">No saved sessions yet</p>
                <p className="mt-1 text-xs text-[var(--text-muted)]">
                  Click Connect Provider or initialize anonymous LongCat to start chatting.
                </p>
                <button
                  type="button"
                  onClick={() => onNavigate("chat")}
                  className="btn-primary mt-3 rounded-full px-4 py-1.5 text-xs font-semibold"
                >
                  Open AI Chat
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {sessionCards.map((p) => {
                  const st = providerStatus(p);
                  const defaultModel = `${p.id}/${p.defaultModel ?? p.models[0] ?? "default"}`;
                  return (
                    <div
                      key={p.id}
                      className="group flex flex-col justify-between rounded-xl border border-[var(--border)] bg-[var(--surface-subtle)]/70 p-3.5 hover:bg-[var(--surface)] hover:border-[var(--border-strong)] hover:shadow-sm transition-all"
                    >
                      <div>
                        <div className="mb-3 flex items-center justify-between gap-2">
                          <StatusPill kind={st.kind} label={st.label} />
                          <span className="text-[11px] font-medium text-[var(--text-faint)]">
                            {p.models.length} models
                          </span>
                        </div>
                        <div className="flex items-center gap-2.5">
                          <ProviderAvatar id={p.id} name={p.name} size="md" />
                          <div className="min-w-0">
                            <div className="truncate text-[13.5px] font-semibold text-[var(--text)]">
                              {p.name}
                            </div>
                            <div className="truncate text-[11.5px] text-[var(--text-muted)]">
                              {p.capturedAt ? relativeTime(p.capturedAt) : p.anonymous ? "No auth needed" : "Ready"}
                            </div>
                          </div>
                        </div>
                      </div>
                      <div className="mt-3.5 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onStartChat(defaultModel)}
                          className="btn-primary flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold"
                        >
                          <MessageSquare className="h-3.5 w-3.5" />
                          <span>Chat</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleTest(p)}
                          disabled={busy[p.id] === "test"}
                          className="btn-ghost inline-flex items-center justify-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium"
                        >
                          <FlaskConical className="h-3.5 w-3.5" />
                          <span>{busy[p.id] === "test" ? "…" : "Test"}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Recharts visualizations row */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <section className="card p-5">
              <div className="mb-3 flex items-center justify-between">
                <div>
                  <h2 className="text-[14.5px] font-semibold text-[var(--text)]">Requests & Errors</h2>
                  <p className="text-xs text-[var(--text-muted)]">
                    {counts.requests} total requests · {counts.errors} errors
                  </p>
                </div>
                <StatusPill kind="cobalt" label="Live" />
              </div>
              <div className="h-[190px] w-full">
                <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                  <AreaChart data={chartTimeline} margin={{ top: 8, right: 8, left: -24, bottom: 0 }}>
                    <defs>
                      <linearGradient id="reqFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#4f6ef7" stopOpacity={0.32} />
                        <stop offset="95%" stopColor="#4f6ef7" stopOpacity={0.02} />
                      </linearGradient>
                      <linearGradient id="errFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#f43f5e" stopOpacity={0.28} />
                        <stop offset="95%" stopColor="#f43f5e" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                    <XAxis dataKey="bucket" tick={{ fontSize: 11, fill: axisColor }} axisLine={false} tickLine={false} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: axisColor }} axisLine={false} tickLine={false} />
                    <Tooltip contentStyle={tooltipStyle} />
                    <Area isAnimationActive={false} type="monotone" dataKey="errors" stroke="#f43f5e" strokeWidth={1.8} fill="url(#errFill)" name="Errors" />
                    <Area isAnimationActive={false} type="monotone" dataKey="requests" stroke="#4f6ef7" strokeWidth={2.2} fill="url(#reqFill)" name="Requests" />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </section>

            <section className="card p-5">
              <div className="mb-3 flex items-center justify-between">
                <div>
                  <h2 className="text-[14.5px] font-semibold text-[var(--text)]">Calls by Provider</h2>
                  <p className="text-xs text-[var(--text-muted)]">
                    Requests & avg latency (ms)
                  </p>
                </div>
                <span className="text-[11px] font-medium text-[var(--text-faint)]">
                  {byProvider.length ? `${byProvider.length} active` : "Awaiting traffic"}
                </span>
              </div>
              <div className="h-[190px] w-full">
                {byProvider.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface-subtle)]/50 text-center">
                    <p className="text-xs font-medium text-[var(--text-muted)]">No requests recorded yet</p>
                    <button
                      type="button"
                      onClick={() => onNavigate("chat")}
                      className="mt-2 text-xs font-semibold text-[var(--accent)] hover:underline"
                    >
                      Send a chat message →
                    </button>
                  </div>
                ) : (
                  <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                    <BarChart data={byProvider.slice(0, 7)} margin={{ top: 8, right: 8, left: -24, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                      <XAxis dataKey="provider" tick={{ fontSize: 11, fill: axisColor }} axisLine={false} tickLine={false} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: axisColor }} axisLine={false} tickLine={false} />
                      <Tooltip contentStyle={tooltipStyle} />
                      <Bar isAnimationActive={false} dataKey="requests" fill="#4f6ef7" radius={[6, 6, 0, 0]} name="Requests" maxBarSize={32} />
                      <Bar isAnimationActive={false} dataKey="errors" fill="#f43f5e" radius={[6, 6, 0, 0]} name="Errors" maxBarSize={20} />
                    </BarChart>
                  </ResponsiveContainer>
                )}
              </div>
            </section>
          </div>

          {/* Providers & Sessions table (matches reference "All Documents") */}
          <section className="card overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-[var(--border)] px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-[15px] font-semibold text-[var(--text)]">All Providers</h2>
                <p className="text-xs text-[var(--text-muted)]">
                  Showing {filteredProviders.length} of {providers.length} providers
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-faint)]" />
                  <input
                    value={tableSearch}
                    onChange={(e) => setTableSearch(e.target.value)}
                    placeholder="Filter providers…"
                    className="input-surface rounded-full pl-8 pr-3 py-1.5 text-xs w-44 sm:w-52"
                  />
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setFilter((f) =>
                      f === "all" ? "ready" : f === "ready" ? "beta" : f === "beta" ? "signin" : "all",
                    )
                  }
                  className="btn-ghost inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium"
                  title="Cycle filter"
                >
                  <Filter className="h-3.5 w-3.5" />
                  <span className="capitalize">{filter}</span>
                </button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)]/60 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-faint)]">
                    <th className="px-5 py-3">Provider</th>
                    <th className="px-3 py-3">Last Capture</th>
                    <th className="px-3 py-3">Models</th>
                    <th className="px-3 py-3">Traffic</th>
                    <th className="px-3 py-3">Status</th>
                    <th className="px-5 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {filteredProviders.map((p) => {
                    const defaultModel = `${p.id}/${p.defaultModel ?? p.models[0] ?? "default"}`;
                    const rowBusy = busy[p.id];
                    return (
                      <tr key={p.id} className="hover:bg-[var(--surface-subtle)]/70 transition-colors">
                        <td className="px-5 py-3">
                          <div className="flex items-center gap-3">
                            <ProviderAvatar id={p.id} name={p.name} size="sm" />
                            <div className="min-w-0">
                              <div className="font-semibold text-[var(--text)] leading-snug">{p.name}</div>
                              <div className="text-[11px] font-mono text-[var(--text-faint)] leading-snug">
                                {p.id}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-3 text-xs text-[var(--text-muted)] whitespace-nowrap">
                          {p.capturedAt ? relativeTime(p.capturedAt) : p.anonymous ? "Always ready" : "—"}
                        </td>
                        <td className="px-3 py-3 text-xs text-[var(--text-muted)] whitespace-nowrap">
                          {p.models.length}
                        </td>
                        <td className="px-3 py-3 text-xs whitespace-nowrap">
                          <span className="font-medium text-[var(--text)]">{p.requests ?? 0}</span>
                          <span className="text-[var(--text-faint)]"> req</span>
                          {(p.errors ?? 0) > 0 && (
                            <span className="ml-1.5 text-rose-500">{p.errors} err</span>
                          )}
                        </td>
                        <td className="px-3 py-3 whitespace-nowrap">
                          <ProviderStatusPill provider={p} />
                        </td>
                        <td className="px-5 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => onStartChat(defaultModel)}
                              className="btn-ghost rounded-lg px-2.5 py-1 text-[11.5px] font-medium hover:text-[var(--accent)]"
                              title={`Chat with ${defaultModel}`}
                            >
                              Chat
                            </button>
                            <button
                              type="button"
                              onClick={() => handleTest(p)}
                              disabled={rowBusy === "test"}
                              className="btn-ghost rounded-lg px-2.5 py-1 text-[11.5px] font-medium"
                              title="Test session"
                            >
                              {rowBusy === "test" ? "…" : "Test"}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleLogin(p)}
                              disabled={rowBusy === "login"}
                              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--accent)] hover:brightness-95 transition"
                              title={p.saved ? "Refresh session" : "Connect provider"}
                            >
                              <LogIn className="h-3 w-3" />
                              <span>{rowBusy === "login" ? "…" : p.saved ? "Sync" : "Login"}</span>
                            </button>
                            {p.saved && (
                              <button
                                type="button"
                                onClick={() => handleLogout(p)}
                                disabled={rowBusy === "logout"}
                                className="inline-flex items-center justify-center rounded-lg border border-[var(--border)] p-1 text-[var(--text-faint)] hover:border-rose-400/50 hover:text-rose-500 transition-colors"
                                title="Remove saved session"
                              >
                                <LogOut className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredProviders.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-5 py-8 text-center text-sm text-[var(--text-muted)]">
                        No providers match your filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        {/* Right rail (matches reference Activity Feed + Storage Overview arc gauge) */}
        <div className="space-y-5">
          {/* Activity Feed */}
          <section className="card p-5">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-[15px] font-semibold text-[var(--text)]">Activity Feed</h2>
              <button
                type="button"
                onClick={() => onNavigate("sessions")}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--text-muted)] hover:text-[var(--accent)]"
                title="Open traffic log"
              >
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="text-[11px] font-medium text-[var(--text-faint)] mb-2.5">Recent events</div>
            {feed.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface-subtle)]/50 px-3 py-6 text-center text-xs text-[var(--text-muted)]">
                Live events from chat, tasks, and auth probes will appear here.
              </div>
            ) : (
              <ul className="space-y-2.5">
                {feed.map((ev, i) => {
                  const isErr = ev.type.includes("error") || ev.type.includes("expired") || ev.data?.level === "error";
                  const isTask = ev.type.startsWith("task.");
                  return (
                    <li
                      key={`${ev.at}-${i}`}
                      className="flex items-start gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface-subtle)]/60 p-2.5"
                    >
                      <span
                        className={cn(
                          "mt-1 h-2.5 w-2.5 rounded-full shrink-0",
                          isErr
                            ? "bg-rose-500"
                            : isTask
                              ? "bg-amber-500"
                              : "bg-emerald-500",
                        )}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-semibold text-[var(--text)]">
                          {eventLabel(ev.type)}
                          {ev.providerId ? ` · ${ev.providerId}` : ""}
                        </div>
                        <div className="truncate text-[11px] text-[var(--text-muted)]">
                          {String(ev.data?.msg ?? ev.data?.message ?? ev.data?.label ?? ev.data?.model ?? ev.requestId ?? "event")}
                        </div>
                        <div className="mt-0.5 text-[10.5px] text-[var(--text-faint)]">
                          {relativeTime(ev.at)}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Session Health Semi-Circle Arc Gauge */}
          <section className="card p-5">
            <div className="mb-1 flex items-center justify-between">
              <h2 className="text-[15px] font-semibold text-[var(--text)]">Session Health</h2>
              <span className="text-xs font-medium text-[var(--text-faint)]">
                {counts.total || providers.length} total
              </span>
            </div>

            <div className="relative h-[168px] w-full">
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
                    innerRadius="68%"
                    outerRadius="92%"
                    paddingAngle={3}
                    cornerRadius={8}
                    stroke="none"
                  >
                    {gaugeData.items.map((entry) => (
                      <Cell key={entry.name} fill={entry.color} />
                    ))}
                  </Pie>
                  <Tooltip contentStyle={tooltipStyle} />
                </PieChart>
              </ResponsiveContainer>
              <div className="pointer-events-none absolute inset-x-0 bottom-[18px] flex flex-col items-center">
                <span className="text-[28px] font-bold tracking-tight text-[var(--text)] leading-none">
                  {gaugeData.pct}%
                </span>
                <span className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                  {gaugeData.readyCount + gaugeData.anonCount} / {providers.length} ready
                </span>
              </div>
            </div>

            <div className="mt-2 space-y-2.5 border-t border-[var(--border)] pt-3.5 text-xs">
              {[
                { label: "Ready sessions", value: gaugeData.readyCount, color: "#4f6ef7" },
                { label: "Anonymous", value: gaugeData.anonCount, color: "#8b5cf6" },
                { label: "Beta / upstream", value: gaugeData.betaCount, color: "#f59e0b" },
                { label: "Expired", value: gaugeData.expiredCount, color: "#f43f5e" },
                { label: "Needs sign-in", value: gaugeData.signinCount, color: effectiveDark ? "#475569" : "#cbd5e1" },
              ].map((row) => (
                <div key={row.label} className="flex items-center justify-between">
                  <span className="flex items-center gap-2 text-[var(--text-muted)]">
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: row.color }} />
                    {row.label}
                  </span>
                  <span className="font-semibold text-[var(--text)] tabular-nums">{row.value}</span>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
