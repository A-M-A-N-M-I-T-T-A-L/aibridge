import React from "react";
import { cn, providerAccent, providerStatus } from "../lib/format";
import type { ProviderInfo } from "../lib/types";

export function StatusPill({
  kind,
  label,
  className,
}: {
  kind: "ready" | "beta" | "expired" | "anon" | "signin" | "cobalt";
  label: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold leading-5 whitespace-nowrap",
        `pill-${kind}`,
        className,
      )}
    >
      <span
        className="h-1.5 w-1.5 rounded-full shrink-0"
        style={{ backgroundColor: "currentColor", opacity: 0.75 }}
      />
      {label}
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
}: {
  id: string;
  name?: string;
  size?: "xs" | "sm" | "md";
}) {
  const { bg, fg } = providerAccent(id);
  const label = (name ?? id).replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "AI";
  const dims =
    size === "xs"
      ? "h-6 w-6 text-[10px] rounded-lg"
      : size === "md"
        ? "h-9 w-9 text-xs rounded-xl"
        : "h-7 w-7 text-[11px] rounded-lg";
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center font-bold tracking-tight select-none dark:opacity-90",
        dims,
      )}
      style={{ backgroundColor: bg, color: fg }}
      aria-hidden="true"
    >
      {label}
    </span>
  );
}
