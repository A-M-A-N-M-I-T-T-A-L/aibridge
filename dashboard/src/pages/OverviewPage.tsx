import React, { useMemo, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Copy,
  FlaskConical,
  KeyRound,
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
import {
  DotChart,
  HorizontalBarList,
  SegmentedBar,
  TickChart,
} from "@/components/Charts";
import { TokenImportDialog } from "@/components/TokenImportDialog";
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
  const [tokenTarget, setTokenTarget] = useState<ProviderInfo | null>(null);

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
    return providers
      .filter((p) => {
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
      })
      .sort((a, b) => Number(Boolean(a.beta)) - Number(Boolean(b.beta)));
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

  const health = useMemo(() => {
    const readyCount = providers.filter((p) => providerStatus(p).kind === "ready").length;
    const anonCount = providers.filter((p) => providerStatus(p).kind === "anon").length;
    const betaCount = providers.filter((p) => providerStatus(p).kind === "beta").length;
    const expiredCount = providers.filter((p) => providerStatus(p).kind === "expired").length;
    const signinCount = Math.max(
      0,
      providers.length - readyCount - anonCount - betaCount - expiredCount,
    );
    const total = providers.length;
    const pct = total ? Math.round(((readyCount + anonCount) / total) * 100) : 0;
    return { readyCount, anonCount, betaCount, expiredCount, signinCount, total, pct };
  }, [providers]);

  const feed = useMemo(() => {
    const merged = [...liveEvents, ...(overview?.recentActivity ?? [])];
    merged.sort((a, b) => (b.at || 0) - (a.at || 0));
    return merged.slice(0, 7);
  }, [liveEvents, overview?.recentActivity]);

  const timeline = overview?.chart?.timeline ?? [];
  const byProvider = useMemo(
    () =>
      (overview?.chart?.byProvider ?? [])
        .slice()
        .sort((a, b) => b.requests - a.requests)
        .slice(0, 7),
    [overview?.chart?.byProvider],
  );

  const timelineValues = timeline.map((t) => t.requests);
  const timelineErrors = timeline.map((t) => t.errors);
  const timelineLabels = timeline.map((t) => t.bucket);

  const connectFallback = () => {
    const first = providers.find((p) => !p.saved && !p.anonymous && !p.beta) ?? providers[0];
    if (first) handleLogin(first);
  };

  return (
    <div className="mx-auto max-w-[1380px] space-y-6 pb-8">
      {/* Page head: small 18/600 title so the stat numbers lead, ONE blue primary button */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-0.5">
          <h1 className="text-[18px] font-semibold tracking-[-0.015em] text-foreground">
            Overview
          </h1>
          <p className="text-[13.5px] text-muted-foreground tabular-nums">
            {counts.total || providers.length} providers · {totalModels} models
            {overview?.uptimeMs ? ` · up ${formatDuration(overview.uptimeMs)}` : ""}
            {overview?.cdpPort ? ` · CDP :${overview.cdpPort}` : " · CDP offline"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="ghost" size="sm" onClick={() => onNavigate("tasks")}>
            <TerminalSquare strokeWidth={1.65} />
            <span>Tasks</span>
            {counts.activeTasks > 0 && (
              <span className="ml-0.5 text-[12px] text-muted-foreground tabular-nums">
                {counts.activeTasks}
              </span>
            )}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onNavigate("chat")}>
            <MessageSquare strokeWidth={1.65} />
            <span>Open chat</span>
          </Button>
          <Button size="sm" onClick={connectFallback}>
            <Plus strokeWidth={1.8} />
            <span>Connect provider</span>
          </Button>
        </div>
      </div>

      {/* Stat strip — unslop-dashboard hierarchy: 1 metric per card, 38/600 tabular numbers */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <section className="flex min-h-[164px] flex-col rounded-[16px] border border-border bg-card p-5">
          <div className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
            <CheckCircle2 className="size-[15px] text-[var(--ok-text)]" strokeWidth={1.7} />
            <span>Ready providers</span>
            <span className="ml-auto rounded-[5px] bg-chip px-1.5 py-0.5 text-[11.5px] font-medium text-foreground tabular-nums">
              {health.pct}%
            </span>
          </div>
          <div className="mt-3 text-[38px] font-semibold leading-[1.08] tracking-[-0.03em] text-foreground tabular-nums">
            {health.readyCount + health.anonCount}
          </div>
          <div className="mt-1 text-[13px] text-muted-foreground tabular-nums">
            of {health.total} registered
          </div>
          <div className="mt-auto pt-3">
            <SegmentedBar
              total={health.total}
              ariaLabel="Provider readiness"
              segments={[
                { label: "Ready", value: health.readyCount, color: "var(--chart-green)" },
                { label: "Anonymous", value: health.anonCount, color: "var(--chart-purple)" },
                { label: "Beta", value: health.betaCount, color: "var(--chart-orange)" },
                { label: "Expired", value: health.expiredCount, color: "var(--destructive)" },
              ]}
            />
          </div>
        </section>

        <section className="flex min-h-[164px] flex-col rounded-[16px] border border-border bg-card p-5">
          <div className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
            <KeyRound className="size-[15px] text-[var(--chart-purple)]" strokeWidth={1.7} />
            <span>Saved sessions</span>
          </div>
          <div className="mt-3 text-[38px] font-semibold leading-[1.08] tracking-[-0.03em] text-foreground tabular-nums">
            {counts.saved}
          </div>
          <div className="mt-1 text-[13px] text-muted-foreground tabular-nums">
            {counts.expired > 0
              ? `${counts.expired} expired`
              : `${counts.beta} beta · ${counts.anonymous} anonymous`}
          </div>
          <div className="mt-auto pt-3">
            <SegmentedBar
              small
              total={Math.max(counts.total, 1)}
              ariaLabel="Saved sessions"
              segments={[
                { label: "Saved", value: counts.saved, color: "var(--chart-purple)" },
                { label: "Expired", value: counts.expired, color: "var(--destructive)" },
              ]}
            />
          </div>
        </section>

        <section className="flex min-h-[164px] flex-col rounded-[16px] border border-border bg-card p-5">
          <div className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
            <Activity className="size-[15px] text-[var(--chart-orange)]" strokeWidth={1.7} />
            <span>Requests</span>
            {counts.errors > 0 && (
              <span className="ml-auto rounded-[4px] bg-[var(--bad-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--bad-text)] tabular-nums">
                {counts.errors} err
              </span>
            )}
          </div>
          <div className="mt-3 text-[38px] font-semibold leading-[1.08] tracking-[-0.03em] text-foreground tabular-nums">
            {counts.requests}
          </div>
          <div className="mt-1 text-[13px] text-muted-foreground tabular-nums">
            {counts.errors === 0 ? "0 errors recorded" : `${counts.errors} failed`}
          </div>
          {timelineValues.length > 0 && (
            <div className="mt-auto pt-2">
              <DotChart
                values={timelineValues.slice(-16)}
                labels={timelineLabels.slice(-16)}
                ariaLabel="Recent request activity"
              />
            </div>
          )}
        </section>

        <section className="flex min-h-[164px] flex-col rounded-[16px] border border-border bg-card p-5">
          <div className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
            <TerminalSquare className="size-[15px] text-[var(--chart-accent)]" strokeWidth={1.7} />
            <span>Active tasks</span>
          </div>
          <div className="mt-3 text-[38px] font-semibold leading-[1.08] tracking-[-0.03em] text-foreground tabular-nums">
            {counts.activeTasks}
          </div>
          <div className="mt-1 text-[13px] text-muted-foreground tabular-nums">
            {counts.sessions} stored gateway sessions
          </div>
          <div className="mt-auto pt-3">
            <button
              type="button"
              onClick={() => onNavigate("tasks")}
              className="inline-flex items-center gap-1 text-[12.5px] font-medium text-muted-foreground hover:text-foreground transition-colors"
            >
              <span>Open runner</span>
              <ArrowUpRight className="size-3.5" />
            </button>
          </div>
        </section>
      </div>

      {/* Inline action notice */}
      {notice && (
        <div
          className={`flex flex-col gap-2 rounded-[10px] border px-4 py-3 text-[13px] sm:flex-row sm:items-center sm:justify-between ${
            notice.kind === "ok"
              ? "border-[var(--ok-bg)] bg-[var(--ok-bg)] text-[var(--ok-text)]"
              : notice.kind === "error"
                ? "border-[var(--bad-bg)] bg-[var(--bad-bg)] text-[var(--bad-text)]"
                : "border-border bg-column text-foreground"
          }`}
        >
          <div className="min-w-0">
            <div className="font-medium">{notice.title}</div>
            {notice.detail && <div className="mt-0.5 opacity-90 text-[12.5px]">{notice.detail}</div>}
            {notice.cmd && (
              <div className="mt-2 inline-flex max-w-full items-center gap-2 rounded-[6px] border border-border bg-card px-2.5 py-1 font-mono text-[11.5px] text-foreground">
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
                  {copiedCmd ? (
                    <Check className="size-3.5 text-[var(--ok-text)]" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="self-start sm:self-center rounded-[4px] p-1 opacity-75 hover:opacity-100"
            aria-label="Dismiss"
          >
            <X className="size-4" />
          </button>
        </div>
      )}

      {/* Main 2-column grid */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_308px]">
        <div className="min-w-0 space-y-5">
          {/* Logged-in sessions grouped tray */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-[16px] font-medium tracking-[-0.01em] text-foreground">
                  Logged-in sessions
                </h2>
                <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] border border-[var(--line-soft)] border-b-[var(--line-deep)] bg-card px-1.5 text-[10.5px] font-medium text-muted-foreground shadow-raise tabular-nums">
                  {sessionCards.length}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("sessions")}
                className="inline-flex items-center gap-1 text-[12.5px] font-medium text-muted-foreground hover:text-foreground"
              >
                <span>Traffic</span>
                <ArrowUpRight className="size-3.5" />
              </button>
            </div>

            {sessionCards.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 rounded-[12px] bg-column py-10 text-center">
                <KeyRound className="size-5 text-muted-foreground" strokeWidth={1.6} />
                <p className="text-[13.5px] text-foreground">No saved sessions yet.</p>
                <Button size="sm" variant="outline" onClick={connectFallback}>
                  Connect provider
                </Button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2 rounded-[12px] bg-column p-2 sm:grid-cols-2 lg:grid-cols-3">
                {sessionCards.map((p) => {
                  const st = providerStatus(p);
                  const defaultModel = `${p.id}/${p.defaultModel ?? p.models[0] ?? "default"}`;
                  return (
                    <article
                      key={p.id}
                      className="flex flex-col justify-between gap-3 rounded-[10px] border border-border bg-card p-3.5"
                    >
                      <div className="space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] uppercase text-muted-foreground">
                            {p.id}
                          </span>
                          <StatusPill kind={st.kind} label={st.label} />
                        </div>
                        <div className="flex items-center gap-2.5">
                          <ProviderAvatar id={p.id} name={p.name} size="md" />
                          <div className="min-w-0">
                            <div className="truncate text-[14px] font-medium text-foreground">
                              {p.name}
                            </div>
                            <div className="text-[12px] text-muted-foreground tabular-nums">
                              {p.models.length} models
                            </div>
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2 border-t border-border pt-2.5">
                        <span className="text-[11.5px] text-muted-foreground">
                          {p.capturedAt
                            ? relativeTime(p.capturedAt)
                            : p.anonymous
                              ? "No auth needed"
                              : "Ready"}
                        </span>
                        <div className="flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={busy[p.id] === "test"}
                            onClick={() => handleTest(p)}
                          >
                            <FlaskConical className="size-3" />
                            <span>{busy[p.id] === "test" ? "…" : "Test"}</span>
                          </Button>
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => onStartChat(defaultModel)}
                          >
                            Chat
                          </Button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* Compact unslop charts — real data only */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>Requests over time</CardTitle>
                <CardDescription className="tabular-nums">
                  {counts.requests} requests · {counts.errors} errors
                </CardDescription>
              </CardHeader>
              <CardContent>
                {timelineValues.length === 0 ? (
                  <div className="flex h-[108px] flex-col items-center justify-center rounded-[8px] bg-column text-center">
                    <p className="text-[12.5px] text-muted-foreground">
                      No request buckets recorded yet.
                    </p>
                  </div>
                ) : (
                  <TickChart
                    values={timelineValues}
                    secondaryValues={timelineErrors}
                    labels={timelineLabels}
                    ariaLabel="Requests and errors over time"
                  />
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Calls by provider</CardTitle>
                <CardDescription className="tabular-nums">
                  {byProvider.length ? `${byProvider.length} active` : "Awaiting traffic"}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {byProvider.length === 0 ? (
                  <div className="flex h-[108px] flex-col items-center justify-center gap-1 rounded-[8px] bg-column text-center">
                    <p className="text-[12.5px] text-muted-foreground">
                      No calls recorded yet.
                    </p>
                    <button
                      type="button"
                      onClick={() => onNavigate("chat")}
                      className="text-[12.5px] font-medium text-primary hover:underline"
                    >
                      Send a chat message
                    </button>
                  </div>
                ) : (
                  <HorizontalBarList
                    items={byProvider.map((b) => ({
                      label: b.provider,
                      value: b.requests,
                      errors: b.errors || undefined,
                    }))}
                  />
                )}
              </CardContent>
            </Card>
          </div>

          {/* Providers table — 46px rows, hairline dividers, right-aligned tabular numbers */}
          <section className="space-y-3">
            <div className="flex flex-col gap-3 border-y border-border py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-4 flex-wrap">
                <h2 className="text-[16px] font-medium tracking-[-0.01em] text-foreground">
                  Providers
                </h2>
                <Tabs value={filter} onValueChange={(v) => setFilter(v as FilterMode)}>
                  <TabsList>
                    <TabsTrigger value="all">All</TabsTrigger>
                    <TabsTrigger value="ready">Ready</TabsTrigger>
                    <TabsTrigger value="beta">Beta</TabsTrigger>
                    <TabsTrigger value="signin">Sign in</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={tableSearch}
                  onChange={(e) => setTableSearch(e.target.value)}
                  placeholder="Filter providers…"
                  className="h-8 w-full sm:w-48 pl-8"
                />
              </div>
            </div>

            <div className="overflow-hidden rounded-[12px] border border-border bg-card">
              <Table className="min-w-[660px]">
                <TableHeader>
                  <TableRow className="h-10 hover:bg-transparent">
                    <TableHead className="pl-4">Provider</TableHead>
                    <TableHead>Captured</TableHead>
                    <TableHead className="text-right">Models</TableHead>
                    <TableHead className="text-right">Requests</TableHead>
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
                              <div className="text-[13.5px] font-medium text-foreground">
                                {p.name}
                              </div>
                              <div className="text-[11.5px] text-muted-foreground">{p.id}</div>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="text-muted-foreground whitespace-nowrap">
                          {p.capturedAt ? relativeTime(p.capturedAt) : p.anonymous ? "Anonymous" : "—"}
                        </TableCell>
                        <TableCell className="text-right font-mono text-[12.5px] text-muted-foreground tabular-nums">
                          {p.models.length}
                        </TableCell>
                        <TableCell className="text-right font-mono text-[12.5px] whitespace-nowrap tabular-nums">
                          <span>{p.requests ?? 0}</span>
                          {(p.errors ?? 0) > 0 && (
                            <span className="ml-1.5 text-[var(--bad-text)]">
                              ({p.errors} err)
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <ProviderStatusPill provider={p} />
                        </TableCell>
                        <TableCell className="pr-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-0.5">
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => onStartChat(defaultModel)}
                            >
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
                            {!p.anonymous && (
                              <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => setTokenTarget(p)}
                                title={`Import Bearer token for ${p.name}`}
                              >
                                <KeyRound className="size-3" />
                                <span>Token</span>
                              </Button>
                            )}
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={rowBusy === "login"}
                              onClick={() => handleLogin(p)}
                            >
                              <LogIn className="size-3" />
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
            </div>
          </section>
        </div>

        {/* Right rail */}
        <div className="space-y-4">
          {/* Session Health breakdown — clean thick bar with white marker */}
          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle>Session health</CardTitle>
              <span className="text-[12px] text-muted-foreground tabular-nums">
                {health.total} total
              </span>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <div className="flex items-baseline gap-2">
                  <span className="text-[32px] font-semibold leading-none tracking-[-0.03em] text-foreground tabular-nums">
                    {health.pct}%
                  </span>
                  <span className="text-[12.5px] text-muted-foreground tabular-nums">
                    {health.readyCount + health.anonCount} ready
                  </span>
                </div>
                <SegmentedBar
                  total={health.total}
                  ariaLabel="Session health breakdown"
                  className="mt-3"
                  segments={[
                    { label: "Ready", value: health.readyCount, color: "var(--chart-green)" },
                    { label: "Anonymous", value: health.anonCount, color: "var(--chart-purple)" },
                    { label: "Beta", value: health.betaCount, color: "var(--chart-orange)" },
                    { label: "Expired", value: health.expiredCount, color: "var(--destructive)" },
                  ]}
                />
              </div>

              <div className="space-y-2.5 border-t border-border pt-3 text-[13px]">
                {[
                  { label: "Ready sessions", value: health.readyCount, dot: "ready" as const },
                  { label: "Anonymous", value: health.anonCount, dot: "anon" as const },
                  { label: "Beta / limited", value: health.betaCount, dot: "beta" as const },
                  { label: "Expired", value: health.expiredCount, dot: "expired" as const },
                  { label: "Needs sign-in", value: health.signinCount, dot: "signin" as const },
                ].map((row) => (
                  <div key={row.label} className="flex items-center justify-between">
                    <span className="flex items-center gap-2 text-muted-foreground">
                      <StatusDot kind={row.dot} />
                      {row.label}
                    </span>
                    <span className="font-mono text-[12.5px] font-medium text-foreground tabular-nums">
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
              <CardTitle>Activity feed</CardTitle>
              <button
                type="button"
                onClick={() => onNavigate("sessions")}
                className="rounded-[6px] p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                title="Traffic"
              >
                <ArrowUpRight className="size-3.5" />
              </button>
            </CardHeader>
            <CardContent>
              {feed.length === 0 ? (
                <div className="rounded-[8px] bg-column px-3 py-8 text-center text-[12.5px] text-muted-foreground">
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
                      <li
                        key={`${ev.at}-${i}`}
                        className="flex items-start gap-2.5 py-2.5 first:pt-0 last:pb-0"
                      >
                        <StatusDot
                          kind={isErr ? "error" : isTask ? "warning" : "ready"}
                          className="mt-[6px]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-foreground">
                            {eventLabel(ev.type)}
                            {ev.providerId ? ` · ${ev.providerId}` : ""}
                          </div>
                          <div className="truncate text-[12px] text-muted-foreground">
                            {String(
                              ev.data?.msg ??
                                ev.data?.message ??
                                ev.data?.label ??
                                ev.data?.model ??
                                ev.requestId ??
                                "event",
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] text-muted-foreground/80 tabular-nums">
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

      <TokenImportDialog
        provider={tokenTarget}
        onClose={() => setTokenTarget(null)}
        onSaved={() => {
          onRefresh();
        }}
      />
    </div>
  );
}
