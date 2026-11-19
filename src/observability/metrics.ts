/** Minimal in-process metrics registry: counters, gauges and latency histograms (§17.2). */
export interface MetricSnapshot {
  counters: Record<string, number>;
  gauges: Record<string, number>;
  histograms: Record<string, { count: number; sum: number; p50: number; p95: number; max: number }>;
}

class Histogram {
  count = 0;
  sum = 0;
  max = 0;
  private readonly values: number[] = [];
  constructor(private readonly cap = 2048) {}
  observe(v: number): void {
    this.count++;
    this.sum += v;
    this.max = Math.max(this.max, v);
    this.values.push(v);
    if (this.values.length > this.cap) this.values.shift();
  }
  snapshot() {
    const sorted = [...this.values].sort((a, b) => a - b);
    const at = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0);
    return { count: this.count, sum: this.sum, p50: at(0.5), p95: at(0.95), max: this.max };
  }
}

class Registry {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private readonly histograms = new Map<string, Histogram>();

  inc(name: string, by = 1): void { this.counters.set(name, (this.counters.get(name) ?? 0) + by); }
  set(name: string, value: number): void { this.gauges.set(name, value); }
  observe(name: string, value: number): void {
    let h = this.histograms.get(name);
    if (!h) { h = new Histogram(); this.histograms.set(name, h); }
    h.observe(value);
  }
  snapshot(): MetricSnapshot {
    return {
      counters: Object.fromEntries(this.counters),
      gauges: Object.fromEntries(this.gauges),
      histograms: Object.fromEntries([...this.histograms].map(([k, v]) => [k, v.snapshot()])),
    };
  }
  /** Prometheus text exposition (optional `/api/metrics?format=prom`). */
  prometheus(): string {
    const lines: string[] = [];
    for (const [k, v] of this.counters) lines.push(`# TYPE ${k} counter\n${k} ${v}`);
    for (const [k, v] of this.gauges) lines.push(`# TYPE ${k} gauge\n${k} ${v}`);
    for (const [k, h] of this.histograms) {
      lines.push(`# TYPE ${k} histogram`);
      lines.push(`${k}_count ${h.count}`);
      lines.push(`${k}_sum ${h.sum}`);
    }
    return lines.join("\n") + "\n";
  }
  reset(): void {
    this.counters.clear();
    this.gauges.clear();
    this.histograms.clear();
  }
}

export const metrics = new Registry();

/** Convenience key builders keep metric names consistent across modules. */
export const metricKeys = {
  requests: (provider?: string) => `bridge_requests_total${provider ? `{provider="${provider}"}` : ""}`,
  errors: (code: string) => `bridge_errors_total{code="${code}"}`,
  firstToken: (provider?: string) => `bridge_first_token_ms${provider ? `{provider="${provider}"}` : ""}`,
  tokensTotal: "bridge_tokens_total",
  toolCalls: "bridge_tool_calls_total",
  repairs: "bridge_tool_repairs_total",
  failovers: "bridge_failovers_total",
  authFailures: "bridge_auth_failures_total",
  inFlight: (provider?: string) => `bridge_in_flight${provider ? `{provider="${provider}"}` : ""}`,
};
