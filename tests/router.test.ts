import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RateLimitedRouter } from "../src/router/router.js";
import { normalizeRequest } from "../src/core/normalizer.js";
import { authToCredential, capabilitiesFor } from "../src/providers/adapter-bridge.js";
import type { AuthManager, AccountState } from "../src/auth/manager.js";
import type { ProviderAdapter, ProviderEvent, ControlEvent } from "../src/core/architecture-types.js";
import { ProviderRequestError } from "../src/core/errors.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-router-"));
process.env.AIBRIDGE_HOME = tmp;

function adapter(id: string): ProviderAdapter {
  return {
    id, displayName: id, capabilities: capabilitiesFor(id),
    auth: { loginSpec: { startUrl: "x", successWhen: [] }, validate: async () => ({ state: "ACTIVE" as const, valid: true }) },
    listModels: async () => [],
    createConversation: async () => ({ id: "c", providerId: id, accountId: "a" }),
    sendMessage: async function* (): AsyncIterable<ProviderEvent> {},
  };
}

function fakeAuth(accounts: Array<{ id: string; provider: string }>): AuthManager {
  const states: AccountState[] = accounts.map((a) => ({
    accountId: a.id, providerId: a.provider, state: "ACTIVE", lastChecked: Date.now(),
    credential: authToCredential({ provider: a.provider, origin: "x", cookies: {}, capturedAt: new Date().toISOString() }),
  }));
  return {
    list: () => states,
    markExpired: async () => true,
  } as unknown as AuthManager;
}

describe("router + limiter", () => {
  beforeAll(() => {
    fs.mkdirSync(tmp, { recursive: true });
    // Router tests use injected fake accounts only; keep the session-store
    // fallback out of the pool so bucket/circuit assertions are deterministic.
    fs.writeFileSync(path.join(tmp, "sessions.json"), JSON.stringify({ version: 1, sessions: {} }));
  });

  it("selects an account and decrements in-flight on success", async () => {
    const events: ControlEvent[] = [];
    const router = new RateLimitedRouter({
      auth: fakeAuth([{ id: "qwen:work", provider: "qwen" }, { id: "qwen:alt", provider: "qwen" }]),
      config: { limits: { default: { rpm: 20, concurrency: 1 }, providers: {}, jitterMs: [0, 0] } } as never,
      getAdapter: (id) => adapter(id),
      onEvent: (e) => events.push(e),
    });
    const req = normalizeRequest({ model: "qwen/qwen3-max", messages: [{ role: "user", content: "hi" }] });
    const t1 = await router.select(req);
    expect(t1.providerId).toBe("qwen");
    expect(["qwen:work", "qwen:alt"]).toContain(t1.accountId);
    expect((router.status() as Array<{ id: string; inFlight: number }>).find((a) => a.id === t1.accountId)?.inFlight).toBe(1);
    router.onSuccess(t1);
    expect((router.status() as Array<{ id: string; inFlight: number }>).find((a) => a.id === t1.accountId)?.inFlight).toBe(0);
  });

  it("halves effective RPM and cools down on a 429 (AIMD)", async () => {
    const events: ControlEvent[] = [];
    const router = new RateLimitedRouter({
      auth: fakeAuth([{ id: "qwen:only", provider: "qwen" }]),
      config: { limits: { default: { rpm: 10, concurrency: 2 }, providers: {}, jitterMs: [0, 0] } } as never,
      getAdapter: (id) => adapter(id),
      onEvent: (e) => events.push(e),
    });
    const t = await router.select(normalizeRequest({ model: "qwen/qwen3-max", messages: [{ role: "user", content: "hi" }] }));
    router.onFailure(t, new ProviderRequestError("qwen", "429 too many requests", 429));
    const status = (router.status() as Array<{ id: string; effectiveRpm: number; coolingUntil?: number }>)[0]!;
    expect(status.effectiveRpm).toBe(5);
    expect(status.coolingUntil).toBeGreaterThan(Date.now());
    expect(events.some((e) => e.type === "rate.limited")).toBe(true);
  });

  it("opens the circuit after repeated failures and fails over aliases", async () => {
    const router = new RateLimitedRouter({
      auth: fakeAuth([{ id: "qwen:only", provider: "qwen" }, { id: "longcat:main", provider: "longcat" }]),
      config: { limits: { default: { rpm: 20, concurrency: 4 }, providers: {}, jitterMs: [0, 0] } } as never,
      getAdapter: (id) => adapter(id),
    });
    const req = normalizeRequest({ model: "coder", messages: [{ role: "user", content: "hi" }] });
    req.aliases = { coder: { strategy: "fastest-available", candidates: ["qwen/qwen3-max", "longcat/longcat-chat"] } };
    const first = await router.select(req);
    expect(first.providerId).toBe("qwen");
    for (let i = 0; i < 5; i++) router.onFailure({ ...first, accountId: "qwen:only" }, new Error("5xx upstream"));
    const next = await router.select(req);
    expect(next.providerId).toBe("longcat");
    router.close();
  });

  it("throws RATE_LIMITED when the pool is exhausted", async () => {
    const router = new RateLimitedRouter({
      auth: fakeAuth([{ id: "qwen:only", provider: "qwen" }]),
      config: { limits: { default: { rpm: 1, concurrency: 1 }, providers: {}, jitterMs: [0, 0] } } as never,
      getAdapter: (id) => adapter(id),
      maxWaitMs: 50,
    });
    const req = () => normalizeRequest({ model: "qwen/qwen3-max", messages: [{ role: "user", content: "hi" }] });
    await router.select(req()); // consumes the single token
    await expect(router.select(req())).rejects.toThrow(/rate limited/i);
  });

  it("throws CANCELLED when aborted while waiting for a rate-limit slot", async () => {
    const router = new RateLimitedRouter({
      auth: fakeAuth([{ id: "qwen:only", provider: "qwen" }]),
      config: { limits: { default: { rpm: 1, concurrency: 2 }, providers: {}, jitterMs: [0, 0] } } as never,
      getAdapter: (id) => adapter(id),
      maxWaitMs: 5_000,
    });
    const req = () => normalizeRequest({ model: "qwen/qwen3-max", messages: [{ role: "user", content: "hi" }] });
    await router.select(req());
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 20);
    await expect(router.select(req(), ctrl.signal)).rejects.toThrow(/aborted/i);
  });

  it("auto-routes to best healthy live provider, skipping beta and cooling accounts", async () => {
    const router = new RateLimitedRouter({
      auth: fakeAuth([
        { id: "qwen:main", provider: "qwen" },
        { id: "longcat:main", provider: "longcat" },
        { id: "deepseek:main", provider: "deepseek" },
        { id: "claude:main", provider: "claude" },
      ]),
      config: { limits: { default: { rpm: 20, concurrency: 2 }, providers: {}, jitterMs: [0, 0] } } as never,
      getAdapter: (id) => adapter(id),
    });
    const first = await router.select(normalizeRequest({ model: "auto", messages: [{ role: "user", content: "hi" }] }));
    expect(first.providerId).toBe("claude");
    router.onFailure(first, new ProviderRequestError("claude", "429", 429));
    const second = await router.select(normalizeRequest({ model: "auto", messages: [{ role: "user", content: "hi" }] }));
    expect(second.providerId).toBe("deepseek");
    router.close();
  });

  it("normalizes reasoning_effort none/low/medium/high/max into explicit thinking flags", () => {
    expect(normalizeRequest({ model: "auto", reasoning_effort: "none", messages: [{ role: "user", content: "hi" }] }).extras?.thinking).toBe(false);
    expect(normalizeRequest({ model: "auto", reasoning_effort: "low", messages: [{ role: "user", content: "hi" }] }).extras?.thinking).toBe(true);
    expect(normalizeRequest({ model: "auto", reasoning_effort: "max", messages: [{ role: "user", content: "hi" }] }).extras?.reasoningEffort).toBe("max");
  });

  it("skips providers listed in extras.excludeProviders during auto selection", async () => {
    const router = new RateLimitedRouter({
      auth: fakeAuth([
        { id: "claude:main", provider: "claude" },
        { id: "deepseek:main", provider: "deepseek" },
        { id: "kimi:main", provider: "kimi" },
      ]),
      config: { limits: { default: { rpm: 20, concurrency: 2 }, providers: {}, jitterMs: [0, 0] } } as never,
      getAdapter: (id) => adapter(id),
    });
    const req = normalizeRequest({ model: "auto", messages: [{ role: "user", content: "hi" }] });
    req.extras = { ...(req.extras ?? {}), excludeProviders: ["claude", "deepseek"] };
    const picked = await router.select(req);
    expect(picked.providerId).toBe("kimi");
    router.close();
  });
});

afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
