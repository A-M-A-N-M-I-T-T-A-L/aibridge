import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemon } from "../src/daemon/index.js";
import { providers } from "../src/core/registry.js";
import { saveSession } from "../src/core/session-store.js";
import type { DaemonHandle } from "../src/daemon/index.js";
import type { ProviderDefinition, ChatChunk } from "../src/core/types.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-control-"));
process.env.AIBRIDGE_HOME = tmp;
process.env.WEBBRIDGE_KEY = "22".repeat(32);

const fake: ProviderDefinition = {
  id: "gwx", name: "Fake", loginUrl: "https://example.invalid",
  models: ["gwx-m"], defaultModel: "gwx-m",
  async isLoggedIn() { return true; },
  async capture() { throw new Error("n/a"); },
  async captureNoBrowser() {
    return { provider: "gwx", origin: "https://example.invalid", cookies: {}, capturedAt: new Date().toISOString() };
  },
  async validate() {},
  async *chat(): AsyncGenerator<ChatChunk> {
    yield { content: "he" };
    yield { content: "llo" };
    yield { reasoning: "thought" };
    yield { content: "", usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } };
  },
};

let daemon: DaemonHandle;
let token: string;

beforeAll(async () => {
  providers["gwx"] = fake;
  await saveSession(await fake.captureNoBrowser!());
  daemon = await createDaemon({ port: 0, host: "127.0.0.1", logLevel: "error" });
  token = daemon.context.sessionToken;
});

describe("daemon control plane", () => {
  it("serves health, models and the dashboard", async () => {
    const health = await daemon.fastify.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().ok).toBe(true);

    const models = await daemon.fastify.inject({ method: "GET", url: "/v1/models" });
    expect(models.statusCode).toBe(200);
    expect(models.json().data.some((m: { id: string }) => m.id.startsWith("longcat/"))).toBe(true);

    const ui = await daemon.fastify.inject({ method: "GET", url: "/ui" });
    expect(ui.statusCode).toBe(200);
    expect(ui.body).toContain("<title>webbridge");
    expect(ui.body).toContain(token);
  });

  it("guards the control API with the session token", async () => {
    const denied = await daemon.fastify.inject({ method: "GET", url: "/api/providers" });
    expect(denied.statusCode).toBe(401);
    const ok = await daemon.fastify.inject({ method: "GET", url: "/api/providers", headers: { "x-webbridge-token": token } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().providers.some((p: { id: string }) => p.id === "longcat")).toBe(true);
  });

  it("manages accounts, sessions, config, logs and metrics", async () => {
    const h = { "x-webbridge-token": token };
    const added = await daemon.fastify.inject({ method: "POST", url: "/api/accounts", headers: h, payload: {
      providerId: "gwx", accountId: "gwx:main", cookies: { sid: "abc" },
    } });
    expect(added.statusCode).toBe(200);
    expect(added.json().state).toBe("ACTIVE");

    const accounts = await daemon.fastify.inject({ method: "GET", url: "/api/accounts", headers: h });
    expect(accounts.json().accounts.length).toBeGreaterThanOrEqual(1);

    const sessions = await daemon.fastify.inject({ method: "GET", url: "/api/sessions", headers: h });
    expect(sessions.statusCode).toBe(200);

    const cfg = await daemon.fastify.inject({ method: "GET", url: "/api/config", headers: h });
    expect(cfg.json().config.server.port).toBe(4141);

    const logs = await daemon.fastify.inject({ method: "GET", url: "/api/logs", headers: h });
    expect(logs.statusCode).toBe(200);
    const metrics = await daemon.fastify.inject({ method: "GET", url: "/api/metrics", headers: h });
    expect(metrics.json().counters).toBeDefined();

    const removed = await daemon.fastify.inject({ method: "DELETE", url: "/api/accounts/gwx%3Amain", headers: h });
    expect(removed.statusCode).toBe(200);
  });

  it("enforces API keys only when configured", async () => {

    const before = await daemon.fastify.inject({ method: "POST", url: "/v1/chat/completions", payload: {
      model: "gwx/gwx-m", messages: [{ role: "user", content: "hi" }], stream: false,
    } });
    expect(before.statusCode).toBe(200);

    const keyResp = await daemon.fastify.inject({ method: "POST", url: "/api/keys", headers: { "x-webbridge-token": token } });
    const key = keyResp.json().key as string;
    expect(key).toMatch(/^wb-local-/);

    const denied = await daemon.fastify.inject({ method: "POST", url: "/v1/chat/completions", payload: {
      model: "gwx/gwx-m", messages: [{ role: "user", content: "hi" }],
    } });
    expect(denied.statusCode).toBe(401);
    const allowed = await daemon.fastify.inject({ method: "POST", url: "/v1/chat/completions", headers: { authorization: `Bearer ${key}` }, payload: {
      model: "gwx/gwx-m", messages: [{ role: "user", content: "hi" }], stream: false,
    } });
    expect(allowed.statusCode).toBe(200);
    daemon.context.config.server.apiKeys = []; // restore for remaining tests
  });

  it("streams SSE chunks with reasoning and usage, then [DONE]", async () => {
    const res = await daemon.fastify.inject({ method: "POST", url: "/v1/chat/completions", payload: {
      model: "gwx/gwx-m", messages: [{ role: "user", content: "hi" }], stream: true, stream_options: { include_usage: true },
    } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.body).toContain('"content":"he"');
    expect(res.body).toContain('"content":"llo"');
    expect(res.body).toContain('"reasoning_content":"thought"');
    expect(res.body).toContain('"total_tokens":3');
    expect(res.body).toContain("data: [DONE]");
  });
});

afterAll(async () => {
  await daemon?.close();
  delete providers["gwx"];
  delete process.env.WEBBRIDGE_KEY;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});
