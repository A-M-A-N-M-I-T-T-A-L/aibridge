import React, { useState } from "react";
import { cn } from "@/lib/utils";

/**
 * Activity over time: one column of dots per value.
 * Peak / highlighted slice uses `color`, the rest stays muted neutral.
 * Real values only — renders clean empty baseline when all values are zero.
 */
export function DotChart({
  values,
  labels,
  color = "var(--chart-orange)",
  rows = 5,
  highlightIndex,
  ariaLabel = "Activity",
  className,
}: {
  values: number[];
  labels?: string[];
  color?: string;
  rows?: number;
  highlightIndex?: number;
  ariaLabel?: string;
  className?: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const g = 8;
  const r = 2.2;
  const h = rows * g;
  const cols = Math.max(values.length, 1);
  const w = cols * g;
  const max = Math.max(...values, 0);
  const peakIdx =
    highlightIndex !== undefined
      ? highlightIndex
      : max > 0
        ? values.indexOf(max)
        : -1;

  return (
    <div className={cn("relative flex items-end w-full", className)}>
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="w-full h-[40px] overflow-visible"
        preserveAspectRatio="xMinYMax meet"
        role="img"
        aria-label={ariaLabel}
      >
        {values.map((v, i) => {
          const filled = max > 0 && v > 0 ? Math.max(1, Math.round((v / max) * rows)) : 0;
          const active = i === peakIdx || i === hoverIdx;
          const titleText = labels?.[i] ? `${labels[i]}: ${v}` : String(v);
          return (
            <g
              key={i}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
              className="cursor-default"
            >
              <title>{titleText}</title>
              <rect
                x={i * g}
                y={0}
                width={g}
                height={h}
                fill="transparent"
              />
              {filled === 0 ? (
                <circle
                  cx={i * g + g / 2}
                  cy={h - g / 2}
                  r={1.4}
                  fill="var(--chart-muted)"
                  opacity={0.55}
                />
              ) : (
                Array.from({ length: filled }).map((_, k) => (
                  <circle
                    key={k}
                    cx={i * g + g / 2}
                    cy={h - k * g - g / 2}
                    r={r}
                    fill={active ? color : "var(--chart-muted)"}
                  />
                ))
              )}
            </g>
          );
        })}
      </svg>
      {hoverIdx !== null && values[hoverIdx] !== undefined && (
        <span className="pointer-events-none absolute -top-5 right-0 rounded-[4px] bg-popover border border-border px-1.5 py-0.5 font-mono text-[10px] text-foreground tabular-nums">
          {labels?.[hoverIdx] ? `${labels[hoverIdx]} · ` : ""}
          {values[hoverIdx]}
        </span>
      )}
    </div>
  );
}

/**
 * One series with a peak: crisp thin vertical ticks.
 * Colors the peak / hovered bar (or active range) and leaves the rest neutral grey.
 */
export function TickChart({
  values,
  secondaryValues,
  labels,
  color = "var(--chart-accent)",
  secondaryColor = "var(--destructive)",
  height = 88,
  ariaLabel = "Trend",
  className,
}: {
  values: number[];
  secondaryValues?: number[];
  labels?: string[];
  color?: string;
  secondaryColor?: string;
  height?: number;
  ariaLabel?: string;
  className?: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const cols = Math.max(values.length, 1);
  const g = 12;
  const w = cols * g;
  const max = Math.max(...values, ...(secondaryValues ?? []), 1);
  const peakVal = Math.max(...values, 0);
  const peakIdx = peakVal > 0 ? values.indexOf(peakVal) : -1;

  return (
    <div className={cn("relative w-full", className)}>
      <svg
        viewBox={`0 0 ${w} ${height}`}
        className="w-full"
        style={{ height }}
        preserveAspectRatio="none"
        role="img"
        aria-label={ariaLabel}
      >
        <line
          x1={0}
          x2={w}
          y1={height - 1}
          y2={height - 1}
          stroke="var(--border)"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
        {values.map((v, i) => {
          const h = v > 0 ? Math.max(4, (v / max) * (height - 8)) : 2;
          const x = i * g + g / 2;
          const err = secondaryValues?.[i] ?? 0;
          const eh = err > 0 ? Math.max(3, (err / max) * (height - 8)) : 0;
          const active = i === peakIdx || i === hoverIdx;
          const stroke = v > 0 ? (active ? color : "var(--chart-muted)") : "var(--border)";
          return (
            <g
              key={i}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
            >
              <title>
                {labels?.[i] ? `${labels[i]}: ` : ""}
                {v} req{err > 0 ? `, ${err} err` : ""}
              </title>
              <rect x={i * g} y={0} width={g} height={height} fill="transparent" />
              <line
                x1={x}
                x2={x}
                y1={height - 2}
                y2={height - 2 - h}
                stroke={stroke}
                strokeWidth={active ? 4 : 3}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              {eh > 0 && (
                <line
                  x1={x + 2.5}
                  x2={x + 2.5}
                  y1={height - 2}
                  y2={height - 2 - eh}
                  stroke={secondaryColor}
                  strokeWidth={2}
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </g>
          );
        })}
      </svg>
      {labels && labels.length > 0 && (
        <div className="mt-1.5 flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
          <span>{labels[0]}</span>
          {hoverIdx !== null ? (
            <span className="font-mono text-foreground">
              {labels[hoverIdx]} · {values[hoverIdx]} req
              {(secondaryValues?.[hoverIdx] ?? 0) > 0
                ? ` · ${secondaryValues![hoverIdx]} err`
                : ""}
            </span>
          ) : labels.length > 2 ? (
            <span>{labels[Math.floor(labels.length / 2)]}</span>
          ) : null}
          <span>{labels[labels.length - 1]}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Thick segmented progress bar with crisp white start marker (unslop-dashboard signature).
 */
export function SegmentedBar({
  segments,
  total,
  small = false,
  ariaLabel = "Progress",
  className,
}: {
  segments: Array<{ label: string; value: number; color: string }>;
  total: number;
  small?: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  const denom = Math.max(total, 1);
  const nonZero = segments.filter((s) => s.value > 0);

  return (
    <div
      className={cn("unslop-bar flex", small && "unslop-bar-sm", className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={nonZero.reduce((a, s) => a + s.value, 0)}
      aria-label={ariaLabel}
    >
      {nonZero.map((seg, i) => {
        const pct = Math.min(100, (seg.value / denom) * 100);
        return (
          <div
            key={seg.label}
            title={`${seg.label}: ${seg.value}`}
            className={cn("unslop-bar-seg", i === 0 && "unslop-bar-seg-first")}
            style={{ width: `${pct}%`, backgroundColor: seg.color }}
          />
        );
      })}
    </div>
  );
}

/**
 * Crisp horizontal comparison bars (top item highlighted in blue, rest neutral).
 */
export function HorizontalBarList({
  items,
  color = "var(--chart-accent)",
}: {
  items: Array<{ label: string; value: number; errors?: number }>;
  color?: string;
}) {
  const max = Math.max(...items.map((x) => x.value), 1);
  return (
    <div className="space-y-2.5">
      {items.map((item, idx) => {
        const pct = item.value > 0 ? Math.max(4, Math.round((item.value / max) * 100)) : 0;
        const isTop = idx === 0 && item.value > 0;
        return (
          <div key={item.label} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <span className="truncate font-medium text-foreground">{item.label}</span>
              <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground tabular-nums">
                {item.value}
                {item.errors ? (
                  <span className="ml-1.5 text-[var(--bad-text)]">{item.errors} err</span>
                ) : null}
              </span>
            </div>
            <div className="h-[6px] w-full overflow-hidden rounded-[2px] bg-border">
              <div
                className="h-full rounded-[2px]"
                style={{
                  width: `${pct}%`,
                  backgroundColor: isTop ? color : "var(--chart-muted)",
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
