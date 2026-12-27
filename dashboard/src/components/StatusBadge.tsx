import React from "react";
import { cn } from "@/lib/utils";
import { providerStatus } from "@/lib/format";
import type { ProviderInfo } from "@/lib/types";

export type StatusKind =
  | "ready"
  | "beta"
  | "expired"
  | "anon"
  | "signin"
  | "neutral"
  | "success"
  | "warning"
  | "error";

const DOT_CLASS: Record<StatusKind, string> = {
  ready: "bg-emerald-500",
  success: "bg-emerald-500",
  anon: "bg-zinc-500 dark:bg-zinc-400",
  neutral: "bg-zinc-400 dark:bg-zinc-500",
  beta: "bg-amber-500",
  warning: "bg-amber-500",
  expired: "bg-rose-500",
  error: "bg-rose-500",
  signin: "bg-zinc-300 dark:bg-zinc-600",
};

const TEXT_CLASS: Record<StatusKind, string> = {
  ready: "text-emerald-700 dark:text-emerald-400 border-emerald-500/20 bg-emerald-500/5",
  success: "text-emerald-700 dark:text-emerald-400 border-emerald-500/20 bg-emerald-500/5",
  anon: "text-foreground border-border bg-secondary",
  neutral: "text-muted-foreground border-border bg-secondary",
  beta: "text-amber-700 dark:text-amber-400 border-amber-500/20 bg-amber-500/5",
  warning: "text-amber-700 dark:text-amber-400 border-amber-500/20 bg-amber-500/5",
  expired: "text-rose-700 dark:text-rose-400 border-rose-500/20 bg-rose-500/5",
  error: "text-rose-700 dark:text-rose-400 border-rose-500/20 bg-rose-500/5",
  signin: "text-muted-foreground border-border bg-transparent",
};

export function StatusDot({
  kind,
  className,
}: {
  kind: StatusKind;
  className?: string;
}) {
  return (
    <span
      className={cn("inline-block size-1.5 shrink-0 rounded-full", DOT_CLASS[kind], className)}
      aria-hidden="true"
    />
  );
}

export function StatusPill({
  kind,
  label,
  className,
}: {
  kind: StatusKind;
  label: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-4 whitespace-nowrap",
        TEXT_CLASS[kind],
        className,
      )}
    >
      <StatusDot kind={kind} />
      <span>{label}</span>
    </span>
  );
}

export function ProviderStatusPill({ provider }: { provider: ProviderInfo }) {
  const st = providerStatus(provider);
  return <StatusPill kind={st.kind} label={st.label} />;
}

export function ProviderAvatar({
  id,
  name,
  size = "sm",
  className,
}: {
  id: string;
  name?: string;
  size?: "xs" | "sm" | "md";
  className?: string;
}) {
  const cleanName = (name ?? id).replace(/\(.*?\)/g, "").trim();
  const words = cleanName.split(/\s+/).filter(Boolean);
  const label =
    words.length >= 2
      ? (words[0][0] + words[1][0]).toUpperCase()
      : (id || cleanName).replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "AI";
  const dims =
    size === "xs"
      ? "size-5 text-[9.5px] rounded-sm"
      : size === "md"
        ? "size-8 text-[11px] rounded-md"
        : "size-6 text-[10px] rounded-md";
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center border border-border bg-muted font-mono font-semibold text-foreground select-none",
        dims,
        className,
      )}
      aria-hidden="true"
    >
      {label}
    </span>
  );
}
