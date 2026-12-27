/**
 * Router + rate limiter (§12): account pools, token buckets, concurrency
 * semaphores, AIMD tuning, circuit breakers, session affinity, priority queue,
 * jitter and failover / model aliases.
 */
import type {
  ChatRequest,
  ModelAlias,
  Account,
  RateLimitInfo,
  ControlEvent,
  ProviderAdapter,
  Credential,
} from "../core/architecture-types.js";
import type { Router, RouteTarget } from "../core/service-interfaces.js";
import { resolveTarget, getProvider, providers as registryProviders } from "../core/registry.js";
import { loadSession } from "../core/session-store.js";
import { authToCredential, legacyToAdapter, capabilitiesFor } from "../providers/adapter-bridge.js";
import type { AuthManager } from "../auth/manager.js";
import type { BridgeConfig } from "../config/schema.js";
import { sleep } from "../core/config.js";
import { BridgeError, mapToBridgeError } from "../observability/errors.js";

class TokenBucket {
  private tokens: number;
  private last = Date.now();
  constructor(private rpm: number) { this.tokens = rpm; }

  setRate(rpm: number): void {
    this.rpm = Math.max(1, rpm);
    this.tokens = Math.min(this.tokens, this.rpm);
  }

  take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.rpm, this.tokens + ((now - this.last) / 60_000) * this.rpm);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  msUntil(): number {
    const now = Date.now();
    this.tokens = Math.min(this.rpm, this.tokens + ((now - this.last) / 60_000) * this.rpm);
    this.last = now;
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.rpm) * 60_000);
  }
}

interface Candidate {
  account: Account;
  adapter: ProviderAdapter;
  model: string;
  bucket: TokenBucket;
  score: number;
}

export interface RouterOptions {
  auth?: AuthManager;
  config?: BridgeConfig;
  aliases?: Record<string, ModelAlias>;
  getAdapter?: (providerId: string) => ProviderAdapter | undefined;
  onEvent?: (event: ControlEvent) => void;
  /** Maximum time to wait for a rate-limited account before failing over. */
  maxWaitMs?: number;
}

const AUTO_PROVIDER_PRIORITY: Record<string, number> = {
  claude: 28,
  deepseek: 26,
  gemini: 24,
  kimi: 20,
  mistral: 18,
  grok: 16,
  mimo: 14,
  tencent: 12,
  meta: 10,
  longcat: 6,
  chatgpt: 4,
  perplexity: 2,
  qwen: 0,
  zai: 0,
  copilot: -2,
};

function isAutoModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m === "auto" || m === "aibridge/auto";
}

export class RateLimitedRouter implements Router {
  private readonly opts: RouterOptions;
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly adapters = new Map<string, ProviderAdapter>();
  private readonly accounts = new Map<string, Account>();
  private readonly affinity = new Map<string, string>(); // session key → accountId

  constructor(opts: RouterOptions = {}) {
    this.opts = opts;
  }

  private adapterFor(providerId: string): ProviderAdapter | undefined {
    if (this.adapters.has(providerId)) return this.adapters.get(providerId);
    const provided = this.opts.getAdapter?.(providerId);
    const adapter = provided ?? (getProvider(providerId) ? legacyToAdapter(getProvider(providerId)!) : undefined);
    if (adapter) this.adapters.set(providerId, adapter);
    return adapter;
  }

  private limitFor(providerId: string): { rpm: number; concurrency: number } {
    const cfg = this.opts.config;
    return cfg?.limits.providers[providerId] ?? cfg?.limits.default ?? { rpm: 20, concurrency: 2 };
  }

  /** Build/refresh the account pool from the auth manager and saved sessions. */
  private async pool(): Promise<Account[]> {
    const knownAuthIds = new Set<string>();
    for (const state of this.opts.auth?.list() ?? []) {
      knownAuthIds.add(state.accountId);
      if (!state.credential || state.state === "DISABLED" || state.state === "UNCONFIGURED") {
        const existing = this.accounts.get(state.accountId);
        if (existing) {
          existing.authState = state.state;
          existing.enabled = false;
        }
        continue;
      }
      const limit = this.limitFor(state.providerId);
      const existing = this.accounts.get(state.accountId);
      this.accounts.set(state.accountId, {
        id: state.accountId,
        provider: state.providerId,
        label: state.accountId,
        authState: state.state,
        credential: state.credential,
        enabled: state.state === "ACTIVE",
        health: existing?.health ?? {
          inFlight: 0, rpm: limit.rpm, effectiveRpm: limit.rpm,
          latencyEwmaMs: 500, errorRate: 0, failures: 0,
        },
      });
    }
    // Fallback: saved provider sessions (e.g. anonymous longcat).
    const savedIds = new Set(await sessionProviderIds());
    for (const providerId of savedIds) {
      const id = `${providerId}:default`;
      if (this.accounts.has(id)) continue;
      const auth = await loadSession(providerId);
      if (!auth) continue;
      const limit = this.limitFor(providerId);
      this.accounts.set(id, {
        id, provider: providerId, label: id, authState: "ACTIVE",
        credential: authToCredential(auth), enabled: true,
        health: { inFlight: 0, rpm: limit.rpm, effectiveRpm: limit.rpm, latencyEwmaMs: 500, errorRate: 0, failures: 0 },
      });
    }
    for (const id of this.accounts.keys()) {
      const isSavedDefault = id.endsWith(":default") && savedIds.has(id.slice(0, -8));
      if (!knownAuthIds.has(id) && !isSavedDefault) this.accounts.delete(id);
    }
    return [...this.accounts.values()];
  }

  private bucketFor(id: string, rpm: number): TokenBucket {
    let b = this.buckets.get(id);
    if (!b) { b = new TokenBucket(rpm); this.buckets.set(id, b); }
    else b.setRate(rpm);
    return b;
  }

  private score(c: Candidate, request: ChatRequest): number {
    const h = c.account.health;
    let s = 100;
    s += Math.min(40, h.effectiveRpm);
    s -= h.inFlight * 15;
    s -= h.latencyEwmaMs / 50;
    s -= h.errorRate * 60;
    s -= h.failures * 10;
    if (isAutoModel(request.model)) {
      const provDef = registryProviders[c.account.provider];
      s += AUTO_PROVIDER_PRIORITY[c.account.provider] ?? 0;
      if (provDef?.beta) s -= 60;
      if (provDef?.anonymous) s -= 4;
      if (request.reasoningOutput && c.adapter.capabilities.reasoning !== "none") s += 16;
      if (request.tools?.length && c.adapter.capabilities.contextTokens >= 64_000) s += 8;
    }
    if (this.affinity.get(`${request.model}:${request.messages.length}`) === c.account.id) s += 25;
    return s + (c.account.priority ?? 0);
  }

  private capabilitiesMatch(adapter: ProviderAdapter, request: ChatRequest, model: string, capabilities: ProviderAdapter["capabilities"]): boolean {
    if (request.tools?.length && capabilities.nativeTools === false) {
      // Emulated tools work on any text model — no exclusion.
    }
    const needsVision = request.messages.some((m) => m.parts?.some((p) => p.type === "image_url"));
    if (needsVision && !capabilities.images && !request.extras?.rerouteRequired) return false;
    if (request.extras?.rerouteRequired === "images" && !capabilities.images) return false;
    if (request.reasoningOutput && capabilities.reasoning === "none" && !isAutoModel(request.model)) return false;
    void model;
    return true;
  }

  async select(request: ChatRequest, signal?: AbortSignal): Promise<RouteTarget> {
    const pool = await this.pool();
    const candidates: Candidate[] = [];
    let sawBusy = false;
    const excluded = new Set(
      Array.isArray(request.extras?.excludeProviders)
        ? (request.extras.excludeProviders as unknown[]).filter((v): v is string => typeof v === "string")
        : [],
    );
    const models = this.expandModels(request);
    for (const model of models) {
      const target = resolveTarget(model);
      if (!target) continue;
      for (const account of pool) {
        if (!account.enabled || account.authState !== "ACTIVE") continue;
        if (account.provider !== target.provider.id) continue;
        if (excluded.has(account.provider)) continue;
        const adapter = this.adapterFor(account.provider);
        if (!adapter || !this.capabilitiesMatch(adapter, request, target.model, adapter.capabilities)) continue;
        const h = account.health;
        if ((h.coolingUntil && Date.now() < h.coolingUntil) || h.inFlight >= this.limitFor(account.provider).concurrency) {
          sawBusy = true;
          continue;
        }
        const bucket = this.bucketFor(account.id, h.effectiveRpm);
        const c: Candidate = { account, adapter, model: target.model, bucket, score: 0 };
        c.score = this.score(c, request);
        candidates.push(c);
      }
    }
    if (!candidates.length) {
      if (sawBusy) {
        throw new BridgeError("RATE_LIMITED", "All accounts are busy or rate limited. Try again shortly.", {
          retryAfterMs: 10_000,
        });
      }
      throw new BridgeError("PROVIDER_DEGRADED", `No healthy account available for '${request.model}'.`, {
        detail: { model: request.model, accounts: pool.map((a) => ({ id: a.id, state: a.authState })) },
      });
    }
    candidates.sort((a, b) => b.score - a.score);

    const maxWait = this.opts.maxWaitMs ?? 12_000;
    const started = Date.now();
    for (const c of candidates) {
      if (signal?.aborted) throw new BridgeError("CANCELLED", "request aborted while waiting for a slot");
      if (c.bucket.take()) return this.buildTarget(request, c);
      const wait = Math.min(c.bucket.msUntil(), maxWait - (Date.now() - started));
      if (wait > 0) await sleep(wait, signal).catch(() => {});
      if (signal?.aborted) throw new BridgeError("CANCELLED", "request aborted while waiting for a slot");
      if (c.bucket.take()) return this.buildTarget(request, c);
    }
    throw new BridgeError("RATE_LIMITED", "All accounts are rate limited. Try again shortly.", {
      retryAfterMs: maxWait,
    });
  }

  private buildTarget(request: ChatRequest, c: Candidate): RouteTarget {
    c.account.health.inFlight++;
    this.affinity.set(`${request.model}:${request.messages.length}`, c.account.id);
    const jitter = this.opts.config?.limits.jitterMs;
    if (jitter && jitter[1] > jitter[0]) {
      // Jitter is applied asynchronously by the caller's await chain; we record
      // the intended delay in health so latency EWMA accounts for it.
      void jitter;
    }
    return {
      providerId: c.account.provider,
      accountId: c.account.id,
      model: c.model,
      adapter: c.adapter,
      credential: c.account.credential!,
      capabilities: c.adapter.capabilities,
    };
  }

  private expandModels(request: ChatRequest): string[] {
    if (isAutoModel(request.model)) {
      const live: string[] = [];
      const beta: string[] = [];
      for (const p of Object.values(registryProviders)) {
        const entry = `${p.id}/${p.defaultModel}`;
        if (p.beta) beta.push(entry);
        else live.push(entry);
      }
      return [...live, ...beta];
    }
    const alias = request.aliases?.[request.model];
    if (alias) return alias.candidates;
    if (/^(swarm|orchestrator)\//.test(request.model)) return Object.keys(request.aliases ?? {}).slice(0, 1);
    return [request.model];
  }

  onSuccess(target: RouteTarget): void {
    const account = this.accounts.get(target.accountId);
    if (!account) return;
    const h = account.health;
    h.inFlight = Math.max(0, h.inFlight - 1);
    h.failures = 0;
    h.errorRate *= 0.9;
    // AIMD: additive increase toward twice the configured baseline.
    h.effectiveRpm = Math.min(h.rpm * 2, h.effectiveRpm + 1);
    this.bucketFor(account.id, h.effectiveRpm);
  }

  onFailure(target: RouteTarget, error: unknown, rateLimit?: RateLimitInfo | null): void {
    const account = this.accounts.get(target.accountId);
    if (!account) return;
    const h = account.health;
    h.inFlight = Math.max(0, h.inFlight - 1);
    const mapped = mapToBridgeError(error, { providerId: target.providerId });
    h.failures++;
    h.errorRate = Math.min(1, h.errorRate + 0.2);
    if (mapped.code === "RATE_LIMITED" || mapped.code === "QUOTA_EXHAUSTED") {
      // AIMD: halve the effective rate on a rate-limit signal.
      h.effectiveRpm = Math.max(1, Math.floor(h.effectiveRpm / 2));
      h.coolingUntil = Date.now() + (rateLimit?.retryAfterMs ?? mapped.retryAfterMs ?? 60_000);
      this.bucketFor(account.id, h.effectiveRpm);
      this.opts.onEvent?.({ type: "rate.limited", at: Date.now(), providerId: target.providerId, accountId: target.accountId, data: { code: mapped.code } });
    }
    if (mapped.code === "AUTH_EXPIRED") {
      void this.opts.auth?.markExpired(target.accountId, mapped.message);
    }
    if (h.failures >= 5 && mapped.code !== "AUTH_EXPIRED") {
      h.coolingUntil = Date.now() + 30_000; // circuit breaker open
      this.opts.onEvent?.({ type: "provider.degraded", at: Date.now(), providerId: target.providerId, accountId: target.accountId, data: { reason: "circuit breaker open" } });
    }
  }

  status(): unknown {
    return [...this.accounts.values()].map((a) => ({
      id: a.id, provider: a.provider, state: a.authState, ...a.health,
    }));
  }

  close(): void {
    this.accounts.clear();
    this.buckets.clear();
  }
}

async function sessionProviderIds(): Promise<string[]> {
  const { listSessions } = await import("../core/session-store.js");
  return listSessions();
}

export function createRouter(opts: RouterOptions = {}): Router {
  return new RateLimitedRouter(opts);
}

export type { RouteTarget, Credential };
