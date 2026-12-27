import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemon } from "../src/daemon/index.js";
import { providers } from "../src/core/registry.js";
import { saveSession } from "../src/core/session-store.js";
import { mutateState } from "../src/sessions/store.js";
import type { DaemonHandle } from "../src/daemon/index.js";
import type { ProviderDefinition, ChatChunk } from "../src/core/types.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-control-"));
process.env.AIBRIDGE_HOME = tmp;
process.env.AIBRIDGE_KEY = "22".repeat(32);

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

let loginOrigin: string | undefined;
const fakeLogin: ProviderDefinition = {
  id: "gwxlogin", name: "Fake Login", loginUrl: "https://login.example.test/sign-in?x=1",
  models: ["gwx-m"], defaultModel: "gwx-m",
  async isLoggedIn() { return true; },
  async capture() { throw new Error("n/a"); },
  async validate(auth) { loginOrigin = auth.origin; },
  async *chat(): AsyncGenerator<ChatChunk> {},
};

let daemon: DaemonHandle;
let token: string;

beforeAll(async () => {
  providers["gwx"] = fake;
  providers["gwxlogin"] = fakeLogin;
  await saveSession(await fake.captureNoBrowser!());
  daemon = await createDaemon({ port: 0, host: "127.0.0.1", logLevel: "error" });
  token = daemon.context.sessionToken;
});

describe("daemon control plane", () => {
  it("serves health, models and the dashboard", async () => {
    const root = await daemon.fastify.inject({ method: "GET", url: "/" });
    expect(root.statusCode).toBe(200);
    expect(root.json().name).toBe("aibridge daemon");

    const health = await daemon.fastify.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().ok).toBe(true);

    const models = await daemon.fastify.inject({ method: "GET", url: "/v1/models" });
    expect(models.statusCode).toBe(200);
    const longcat = models.json().data.find((m: { id: string }) => m.id.startsWith("longcat/"));
    expect(longcat).toBeDefined();
    expect(longcat.owned_by).toBe("aibridge:longcat");

    const ui = await daemon.fastify.inject({ method: "GET", url: "/ui" });
    expect(ui.statusCode).toBe(200);
    expect(ui.body).toContain("<title>aibridge");
    expect(ui.body).toContain("x-aibridge-token");
    expect(ui.body).not.toMatch(/webbridge/i);
    expect(ui.body).toContain("raw.split(/;\\s*/)");
    expect(ui.body).toContain(token);
  });

  it("allows GitHub Pages CORS origin and x-aibridge-token", async () => {
    const res = await daemon.fastify.inject({
      method: "OPTIONS",
      url: "/v1/models",
      headers: { origin: "https://a-m-a-n-m-i-t-t-a-l.github.io" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("https://a-m-a-n-m-i-t-t-a-l.github.io");
    expect(String(res.headers["access-control-allow-headers"])).toContain("x-aibridge-token");
  });

  it("guards the control API with the session token", async () => {
    const denied = await daemon.fastify.inject({ method: "GET", url: "/api/providers" });
    expect(denied.statusCode).toBe(401);
    const legacyDenied = await daemon.fastify.inject({ method: "GET", url: "/api/providers", headers: { "x-webbridge-token": token } });
    expect(legacyDenied.statusCode).toBe(401);
    const ok = await daemon.fastify.inject({ method: "GET", url: "/api/providers", headers: { "x-aibridge-token": token } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().providers.some((p: { id: string }) => p.id === "longcat")).toBe(true);
    const ipv6 = await daemon.fastify.inject({
      method: "GET",
      url: "/api/providers",
      headers: { host: "[::1]:8787", "x-aibridge-token": token },
    });
    expect(ipv6.statusCode).toBe(200);
  });

  it("rejects unknown providers and derives origins for account capture", async () => {
    const h = { "x-aibridge-token": token };
    const invalid = await daemon.fastify.inject({ method: "POST", url: "/api/accounts", headers: h, payload: {
      providerId: 123,
    } });
    expect(invalid.statusCode).toBe(400);
    const unknown = await daemon.fastify.inject({ method: "POST", url: "/api/accounts", headers: h, payload: {
      providerId: "nope",
    } });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toBe("unknown provider");

    // Anonymous provider with no credentials: captureNoBrowser() supplies the session shape.
    const anon = await daemon.fastify.inject({ method: "POST", url: "/api/accounts", headers: h, payload: {
      providerId: "gwx", accountId: "gwx:anon",
    } });
    expect(anon.statusCode).toBe(200);
    expect(anon.json().state).toBe("ACTIVE");
    await daemon.fastify.inject({ method: "DELETE", url: "/api/accounts/gwx%3Aanon", headers: h });

    // Cookie-only capture derives origin from the provider's loginUrl.
    loginOrigin = undefined;
    const withCookies = await daemon.fastify.inject({ method: "POST", url: "/api/accounts", headers: h, payload: {
      providerId: "gwxlogin", accountId: "gwxlogin:main", cookies: { sid: "abc" },
    } });
    expect(withCookies.statusCode).toBe(200);
    expect(withCookies.json().state).toBe("ACTIVE");
    expect(loginOrigin).toBe("https://login.example.test");
    await daemon.fastify.inject({ method: "DELETE", url: "/api/accounts/gwxlogin%3Amain", headers: h });
  });

  it("exports a stateful session over GET (dashboard link) and POST", async () => {
    await mutateState((state) => {
      state.sessions["s_demo"] = {
        id: "s_demo", provider: "gwx", accountId: "gwx:main", conversationId: "c1",
        prefixHash: "abc", tokenEstimate: 12, lastUsed: Date.now(), status: "ACTIVE",
        label: "[aibridge] demo", turns: [
          { idx: 0, role: "user", content: "hi", contentHash: "h1", cumulativeHash: "c1" },
          { idx: 1, role: "assistant", content: "hello", contentHash: "h2", cumulativeHash: "c2" },
        ],
      };
    });
    const h = { "x-aibridge-token": token };

    // The dashboard opens this URL in a new tab with ?token= (no header).
    const viaGet = await daemon.fastify.inject({ method: "GET", url: `/api/sessions/s_demo/export?token=${token}` });
    expect(viaGet.statusCode).toBe(200);
    expect(viaGet.headers["content-type"]).toContain("application/json");
    expect(viaGet.json().id).toBe("s_demo");

    const md = await daemon.fastify.inject({ method: "GET", url: `/api/sessions/s_demo/export?token=${token}&format=markdown` });
    expect(md.statusCode).toBe(200);
    expect(md.headers["content-type"]).toContain("text/markdown");
    expect(md.body).toContain("**assistant**");

    const viaPost = await daemon.fastify.inject({ method: "POST", url: "/api/sessions/s_demo/export", headers: h, payload: { format: "markdown" } });
    expect(viaPost.statusCode).toBe(200);
    expect(viaPost.body).toContain("**user**");

    const missing = await daemon.fastify.inject({ method: "GET", url: `/api/sessions/nope/export?token=${token}` });
    expect(missing.statusCode).toBe(404);

    await daemon.fastify.inject({ method: "DELETE", url: "/api/sessions/s_demo", headers: h });
  });

  it("hides /ui when created headless", async () => {
    const headless = await createDaemon({ port: 0, host: "127.0.0.1", logLevel: "error", noUi: true });
    try {
      const ui = await headless.fastify.inject({ method: "GET", url: "/ui" });
      expect(ui.statusCode).toBe(404);
      const health = await headless.fastify.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
    } finally {
      await headless.close();
    }
  });

  it("manages accounts, sessions, config, logs and metrics", async () => {
    const h = { "x-aibridge-token": token };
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
    expect(cfg.json().config.server.port).toBe(8787);

    const logs = await daemon.fastify.inject({ method: "GET", url: "/api/logs", headers: h });
    expect(logs.statusCode).toBe(200);
    const metrics = await daemon.fastify.inject({ method: "GET", url: "/api/metrics", headers: h });
    expect(metrics.json().counters).toBeDefined();
    const prom = await daemon.fastify.inject({ method: "GET", url: "/api/metrics?format=prom", headers: h });
    expect(prom.headers["content-type"]).toContain("text/plain");

    const removed = await daemon.fastify.inject({ method: "DELETE", url: "/api/accounts/gwx%3Amain", headers: h });
    expect(removed.statusCode).toBe(200);
  });

  it("persists config updates to custom configPath and applies live reasoning output", async () => {
    const customPath = path.join(tmp, "custom-config.yaml");
    const custom = await createDaemon({ port: 0, host: "127.0.0.1", logLevel: "error", configPath: customPath });
    try {
      const ch = { "x-aibridge-token": custom.context.sessionToken };
      const put = await custom.fastify.inject({
        method: "PUT",
        url: "/api/config",
        headers: ch,
        payload: { reasoning: { output: "hidden" } },
      });
      expect(put.statusCode).toBe(200);
      expect(fs.existsSync(customPath)).toBe(true);
      const chat = await custom.fastify.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "gwx/gwx-m", messages: [{ role: "user", content: "hi" }], stream: false },
      });
      expect(chat.statusCode).toBe(200);
      expect(chat.json().choices[0].message.reasoning_content).toBeUndefined();
    } finally {
      await custom.close();
    }
  });

  it("enforces API keys only when configured", async () => {

    const before = await daemon.fastify.inject({ method: "POST", url: "/v1/chat/completions", payload: {
      model: "gwx/gwx-m", messages: [{ role: "user", content: "hi" }], stream: false,
    } });
    expect(before.statusCode).toBe(200);

    const keyResp = await daemon.fastify.inject({ method: "POST", url: "/api/keys", headers: { "x-aibridge-token": token } });
    const key = keyResp.json().key as string;
    expect(key).toMatch(/^ab-local-/);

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
  delete providers["gwxlogin"];
  delete process.env.AIBRIDGE_KEY;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});
