import type { ProviderInfo, ProviderStatusKind } from "./types";

export { cn } from "./utils";

export function providerStatus(p: ProviderInfo): {
  kind: ProviderStatusKind;
  label: string;
} {
  const st = (p.accountState ?? "").toUpperCase();
  if (st === "EXPIRED" || st === "INVALID" || st === "AUTH_EXPIRED") {
    return { kind: "expired", label: "Expired" };
  }
  if (p.anonymous) {
    return { kind: "anon", label: "Anon" };
  }
  if (p.saved && !p.beta) {
    return { kind: "ready", label: "Ready" };
  }
  if (p.beta) {
    return { kind: "beta", label: p.saved ? "Beta · Saved" : "Beta" };
  }
  return { kind: "signin", label: "Sign in" };
}

export function relativeTime(ts: number | string | undefined | null): string {
  if (!ts) return "—";
  const ms = typeof ts === "string" ? Date.parse(ts) : ts;
  if (!Number.isFinite(ms)) return "—";
  const diff = Math.max(0, Date.now() - ms);
  const s = Math.floor(diff / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

export function formatDateShort(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return "—";
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

export function formatDuration(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms < 0) return "0s";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function formatBytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false);
  }
  return Promise.resolve(false);
}

export function eventLabel(type: string): string {
  const labels: Record<string, string> = {
    "task.started": "Task started",
    "task.output": "Task output",
    "task.finished": "Task finished",
    "auth.expired": "Session updated",
    "auth.valid": "Session verified",
    "mcp.connected": "MCP connected",
    "mcp.error": "MCP error",
    "request.start": "Chat request",
    "request.end": "Chat completed",
    log: "Daemon event",
  };
  return labels[type] ?? type;
}
