import * as React from "react";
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
  | "error"
  | "track";

const DOT_CLASS: Record<StatusKind, string> = {
  ready: "bg-[var(--ok-text)]",
  success: "bg-[var(--ok-text)]",
  anon: "bg-[var(--track-text)]",
  neutral: "bg-muted-foreground",
  beta: "bg-[var(--wait-text)]",
  warning: "bg-[var(--wait-text)]",
  expired: "bg-[var(--bad-text)]",
  error: "bg-[var(--bad-text)]",
  track: "bg-[var(--track-text)]",
  signin: "bg-muted-foreground/50",
};

const PILL_CLASS: Record<StatusKind, string> = {
  ready: "bg-[var(--ok-bg)] text-[var(--ok-text)]",
  success: "bg-[var(--ok-bg)] text-[var(--ok-text)]",
  anon: "bg-[var(--track-bg)] text-[var(--track-text)]",
  track: "bg-[var(--track-bg)] text-[var(--track-text)]",
  neutral: "bg-chip text-muted-foreground",
  beta: "bg-[var(--wait-bg)] text-[var(--wait-text)]",
  warning: "bg-[var(--wait-bg)] text-[var(--wait-text)]",
  expired: "bg-[var(--bad-bg)] text-[var(--bad-text)]",
  error: "bg-[var(--bad-bg)] text-[var(--bad-text)]",
  signin: "bg-chip text-muted-foreground",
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
        "inline-flex items-center gap-1.5 rounded-[4px] px-1.5 py-[3px] text-[11px] font-medium leading-[14px] whitespace-nowrap",
        PILL_CLASS[kind],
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

/** Minimal single-glyph geometric marks inspired by each provider's brand identity. */
function ProviderGlyph({ id }: { id: string }) {
  switch (id) {
    case "zai":
      return (
        <svg viewBox="0 0 16 16" className="size-[62%]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter">
          <path d="M3.5 4h9L4 12h8.5" />
        </svg>
      );
    case "deepseek":
      return (
        <svg viewBox="0 0 16 16" className="size-[62%]" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 10.5c1.5-4 4.5-6 8.5-5.5 0 4-2.5 7-6.5 7-1 0-1.6-.5-2-1.5Z" />
          <circle cx="9.2" cy="7.2" r="0.8" fill="currentColor" stroke="none" />
        </svg>
      );
    case "claude":
      return (
        <svg viewBox="0 0 16 16" className="size-[62%]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="M8 2.2v11.6M2.8 5.2l10.4 5.6M13.2 5.2 2.8 10.8" />
        </svg>
      );
    case "gemini":
      return (
        <svg viewBox="0 0 16 16" className="size-[60%]" fill="currentColor">
          <path d="M8 1.5c.4 3.5 2.9 6 6.5 6.5-3.6.5-6.1 3-6.5 6.5-.4-3.5-2.9-6-6.5-6.5 3.6-.5 6.1-3 6.5-6.5Z" />
        </svg>
      );
    case "grok":
      return (
        <svg viewBox="0 0 16 16" className="size-[58%]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
          <path d="M3 13 13 3M5.5 3.2A5.5 5.5 0 1 1 3 10.2" />
        </svg>
      );
    case "kimi":
      return (
        <svg viewBox="0 0 16 16" className="size-[60%]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4.5 3v10M11.5 3.5 5.5 8l6 4.5" />
          <circle cx="12" cy="3" r="1" fill="currentColor" stroke="none" />
        </svg>
      );
    case "meta":
      return (
        <svg viewBox="0 0 16 16" className="size-[66%]" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2 10.5c0-3 1.5-5 3-5s2.4 2.2 3 4c.6-1.8 1.5-4 3-4s3 2 3 5c0 1.4-.9 2-1.8 2-1.4 0-2.7-2.2-4.2-4.5-1.5 2.3-2.8 4.5-4.2 4.5-.9 0-1.8-.6-1.8-2Z" />
        </svg>
      );
    case "mistral":
      return (
        <svg viewBox="0 0 16 16" className="size-[60%]" fill="currentColor">
          <rect x="2" y="3" width="3" height="2.4" rx="0.4" />
          <rect x="11" y="3" width="3" height="2.4" rx="0.4" />
          <rect x="2" y="6.8" width="12" height="2.4" rx="0.4" />
          <rect x="2" y="10.6" width="3" height="2.4" rx="0.4" />
          <rect x="6.5" y="10.6" width="3" height="2.4" rx="0.4" />
          <rect x="11" y="10.6" width="3" height="2.4" rx="0.4" />
        </svg>
      );
    case "qwen":
      return (
        <svg viewBox="0 0 16 16" className="size-[62%]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 2.5 13 5.4v5.2L8 13.5 3 10.6V5.4Z" />
          <path d="M8.5 8.5 12 12" />
        </svg>
      );
    case "chatgpt":
      return (
        <svg viewBox="0 0 16 16" className="size-[62%]" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="5" />
          <path d="M5.5 6.5 8 5l2.5 1.5v3L8 11l-2.5-1.5Z" />
        </svg>
      );
    case "perplexity":
      return (
        <svg viewBox="0 0 16 16" className="size-[60%]" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 2v12M3.5 4.5 8 8l4.5-3.5M4.5 11.5V6h7v5.5L8 8.5Z" />
        </svg>
      );
    default:
      return null;
  }
}

const KNOWN_GLYPHS = new Set([
  "zai",
  "deepseek",
  "claude",
  "gemini",
  "grok",
  "kimi",
  "meta",
  "mistral",
  "qwen",
  "chatgpt",
  "perplexity",
]);

export function ProviderAvatar({
  id,
  name,
  size = "sm",
  inverted = false,
  className,
}: {
  id: string;
  name?: string;
  size?: "xs" | "sm" | "md";
  inverted?: boolean;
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
      ? "size-[18px] text-[9px] rounded-[4px]"
      : size === "md"
        ? "size-8 text-[11px] rounded-[6px]"
        : "size-6 text-[10px] rounded-[5px]";
  const hasGlyph = KNOWN_GLYPHS.has(id);

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center font-semibold select-none",
        inverted
          ? "bg-foreground text-background"
          : "border border-border bg-secondary text-foreground",
        dims,
        className,
      )}
      aria-hidden="true"
    >
      {hasGlyph ? <ProviderGlyph id={id} /> : label}
    </span>
  );
}
