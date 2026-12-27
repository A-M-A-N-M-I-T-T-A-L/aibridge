import type { ProviderInfo, ProviderStatusKind } from "./types";

export function providerStatus(p: ProviderInfo): {
  kind: ProviderStatusKind;
  label: string;
  pillClass: string;
} {
  const st = (p.accountState ?? "").toUpperCase();
  if (st === "EXPIRED" || st === "INVALID" || st === "AUTH_EXPIRED") {
    return { kind: "expired", label: "Expired", pillClass: "pill-expired" };
  }
  if (p.anonymous) {
    return { kind: "anon", label: "Anon", pillClass: "pill-anon" };
  }
  if (p.saved && !p.beta) {
    return { kind: "ready", label: "Ready", pillClass: "pill-ready" };
  }
  if (p.beta) {
    return { kind: "beta", label: p.saved ? "Beta · Saved" : "Beta", pillClass: "pill-beta" };
  }
  return { kind: "signin", label: "Sign in", pillClass: "pill-signin" };
}

export function relativeTime(ts: number | string | undefined): string {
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

export function greetingText(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

export function providerAccent(id: string): { bg: string; fg: string } {
  const map: Record<string, { bg: string; fg: string }> = {
    deepseek: { bg: "#e8eeff", fg: "#3354d8" },
    longcat: { bg: "#ede9fe", fg: "#6d28d9" },
    gemini: { bg: "#e0f2fe", fg: "#0369a1" },
    mimo: { bg: "#ffedd5", fg: "#c2410c" },
    kimi: { bg: "#e0e7ff", fg: "#4338ca" },
    grok: { bg: "#f1f5f9", fg: "#1e293b" },
    claude: { bg: "#fef3c7", fg: "#b45309" },
    tencent: { bg: "#dbeafe", fg: "#1d4ed8" },
    mistral: { bg: "#ffe4e6", fg: "#be123c" },
    meta: { bg: "#dbeafe", fg: "#2563eb" },
    qwen: { bg: "#ede9fe", fg: "#5b21b6" },
    zai: { bg: "#dcfce7", fg: "#15803d" },
    chatgpt: { bg: "#dcfce7", fg: "#047857" },
    copilot: { bg: "#f3e8ff", fg: "#7e22ce" },
    perplexity: { bg: "#cffafe", fg: "#0e7490" },
  };
  return map[id] ?? { bg: "#e8eeff", fg: "#4f6ef7" };
}

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

export function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(() => true).catch(() => false);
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
    "request.start": "Chat request",
    "request.end": "Chat completed",
    log: "Daemon event",
  };
  return labels[type] ?? type;
}
