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
    expect(ui.body).toContain(token);
    if (!fs.existsSync(path.resolve("dist", "ui", "index.html"))) {
      expect(ui.body).toContain("<title>aibridge");
      expect(ui.body).toContain("x-aibridge-token");
      expect(ui.body).not.toMatch(/webbridge/i);
      expect(ui.body).toContain("raw.split(/;\\s*/)");
    } else {
      expect(ui.body).toContain("__AIBRIDGE_TOKEN__");
    }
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
    const keyId = keyResp.json().record.id as string;
    expect(key).toMatch(/^ab-local-/);
    expect(keyId).toMatch(/^key_/);

    const denied = await daemon.fastify.inject({ method: "POST", url: "/v1/chat/completions", payload: {
      model: "gwx/gwx-m", messages: [{ role: "user", content: "hi" }],
    } });
    expect(denied.statusCode).toBe(401);
    const allowed = await daemon.fastify.inject({ method: "POST", url: "/v1/chat/completions", headers: { authorization: `Bearer ${key}` }, payload: {
      model: "gwx/gwx-m", messages: [{ role: "user", content: "hi" }], stream: false,
    } });
    expect(allowed.statusCode).toBe(200);
    const delKey = await daemon.fastify.inject({ method: "DELETE", url: `/api/keys/${keyId}`, headers: { "x-aibridge-token": token } });
    expect(delKey.statusCode).toBe(200);
    daemon.context.config.server.apiKeys = [];
    daemon.context.config.server.apiKeyRecords = []; // restore for remaining tests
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

  it("surfaces sessions.json in /api/accounts, /api/providers, and /api/overview with telemetry", async () => {
    const h = { "x-aibridge-token": token };
    const accounts = await daemon.fastify.inject({ method: "GET", url: "/api/accounts", headers: h });
    expect(accounts.statusCode).toBe(200);
    expect(accounts.json().accounts.some((a: { id: string }) => a.id === "gwx:default")).toBe(true);

    const provs = await daemon.fastify.inject({ method: "GET", url: "/api/providers", headers: h });
    expect(provs.statusCode).toBe(200);
    const gwxRow = provs.json().providers.find((p: { id: string }) => p.id === "gwx");
    expect(gwxRow).toMatchObject({ id: "gwx", defaultModel: "gwx-m", saved: true, accountState: "ACTIVE" });
    expect(gwxRow.requests).toBeGreaterThanOrEqual(1);

    const overview = await daemon.fastify.inject({ method: "GET", url: "/api/overview", headers: h });
    expect(overview.statusCode).toBe(200);
    const body = overview.json();
    expect(body.counts.saved).toBeGreaterThanOrEqual(1);
    expect(body.counts.requests).toBeGreaterThanOrEqual(1);
    expect(body.workspaceRoot).toBeTruthy();
    expect(body.chart.timeline.length).toBeGreaterThanOrEqual(1);
    expect(body.chart.byProvider.some((b: { provider: string }) => b.provider === "gwx")).toBe(true);

    // Non-stream usage normalization check.
    const ns = await daemon.fastify.inject({ method: "POST", url: "/v1/chat/completions", payload: {
      model: "gwx/gwx-m", messages: [{ role: "user", content: "hi" }], stream: false,
    } });
    expect(ns.statusCode).toBe(200);
    expect(ns.json().usage.total_tokens).toBe(3);
  });

  it("supports anonymous login, session removal, workspace file tools, and background tasks API", async () => {
    const h = { "x-aibridge-token": token };
    const prevWs = (await daemon.fastify.inject({ method: "GET", url: "/api/workspace", headers: h })).json().root as string;
    const wsDir = fs.mkdtempSync(path.join(tmp, "ws-"));

    const putWs = await daemon.fastify.inject({ method: "PUT", url: "/api/workspace", headers: h, payload: { root: wsDir } });
    expect(putWs.statusCode).toBe(200);
    expect(putWs.json().root).toBe(path.resolve(wsDir));

    const toolsRes = await daemon.fastify.inject({ method: "GET", url: "/api/agent/tools", headers: h });
    expect(toolsRes.statusCode).toBe(200);
    expect(toolsRes.json().tools.length).toBe(24);
    expect(toolsRes.json().toolMeta.length).toBe(24);

    const writeRes = await daemon.fastify.inject({
      method: "PUT", url: "/api/agent/file", headers: h,
      payload: { path: "demo.txt", content: "hello dashboard\n" },
    });
    expect(writeRes.statusCode).toBe(200);
    expect(writeRes.json().diffPreview).toContain("+hello dashboard");

    const readRes = await daemon.fastify.inject({ method: "GET", url: "/api/agent/file?path=demo.txt", headers: h });
    expect(readRes.statusCode).toBe(200);
    expect(readRes.json().content).toBe("hello dashboard\n");

    const listRes = await daemon.fastify.inject({ method: "GET", url: "/api/agent/files", headers: h });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().entries.some((e: { path: string }) => e.path === "demo.txt")).toBe(true);

    const searchRes = await daemon.fastify.inject({ method: "GET", url: "/api/agent/search?q=dashboard", headers: h });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().matches.length).toBe(1);

    const blocked = await daemon.fastify.inject({ method: "GET", url: "/api/agent/file?path=../escape.txt", headers: h });
    expect(blocked.statusCode).toBe(403);

    const toolCall = await daemon.fastify.inject({
      method: "POST", url: "/api/agent/tool", headers: h,
      payload: { name: "edit_file", arguments: { path: "demo.txt", target: "dashboard", replacement: "aibridge" } },
    });
    expect(toolCall.statusCode).toBe(200);
    expect(toolCall.json().replacements).toBe(1);

    const cmd = process.platform === "win32" ? "Write-Output 'task-ok'; Start-Sleep -Seconds 10" : "echo 'task-ok'; sleep 10";
    const startTask = await daemon.fastify.inject({
      method: "POST", url: "/api/tasks", headers: h,
      payload: { command: cmd, label: "api-task" },
    });
    expect(startTask.statusCode).toBe(200);
    const taskId = startTask.json().id as string;
    expect(taskId).toMatch(/^task_/);

    const tasksList = await daemon.fastify.inject({ method: "GET", url: "/api/tasks", headers: h });
    expect(tasksList.json().tasks.some((t: { id: string }) => t.id === taskId)).toBe(true);

    const detail = await daemon.fastify.inject({ method: "GET", url: `/api/tasks/${taskId}`, headers: h });
    expect(detail.statusCode).toBe(200);

    const killed = await daemon.fastify.inject({ method: "POST", url: `/api/tasks/${taskId}/kill`, headers: h });
    expect(killed.statusCode).toBe(200);

    // Anonymous login + DELETE /api/providers/:id/session (100% offline via fake provider)
    fake.anonymous = true;
    try {
      const anonLogin = await daemon.fastify.inject({ method: "POST", url: "/api/providers/gwx/login", headers: h });
      expect(anonLogin.statusCode).toBe(200);
      expect(anonLogin.json()).toMatchObject({ ok: true, mode: "anonymous", cookieCount: 0, port: null });
    } finally {
      fake.anonymous = false;
    }
    const delGwx = await daemon.fastify.inject({ method: "DELETE", url: "/api/providers/gwx/session", headers: h });
    expect(delGwx.statusCode).toBe(200);
    expect(delGwx.json().removedAccounts).toBeGreaterThanOrEqual(1);
    const accountsAfter = await daemon.fastify.inject({ method: "GET", url: "/api/accounts", headers: h });
    expect(accountsAfter.json().accounts.some((a: { id: string }) => a.id === "gwx:default")).toBe(false);

    await daemon.fastify.inject({ method: "PUT", url: "/api/workspace", headers: h, payload: { root: prevWs } });
  });

  it("fails over in auto mode (stream + non-stream) when the first provider throws AUTH_EXPIRED before any delta", async () => {
    const { AuthExpiredError } = await import("../src/core/errors.js");
    const { authToCredential } = await import("../src/providers/adapter-bridge.js");
    let deadCalls = 0;
    const deadProv: ProviderDefinition = {
      id: "gwxdead", name: "Dead", loginUrl: "https://dead.invalid",
      models: ["dead-m"], defaultModel: "dead-m",
      async isLoggedIn() { return true; },
      async capture() { throw new Error("n/a"); },
      async validate() { throw new AuthExpiredError("gwxdead", "session expired"); },
      async *chat(): AsyncGenerator<ChatChunk> {
        deadCalls += 1;
        throw new AuthExpiredError("gwxdead", "HTTP 401 expired");
      },
    };
    const okProv: ProviderDefinition = {
      id: "gwxok", name: "Ok", loginUrl: "https://ok.invalid",
      models: ["ok-m"], defaultModel: "ok-m",
      async isLoggedIn() { return true; },
      async capture() { throw new Error("n/a"); },
      async validate() {},
      async *chat(): AsyncGenerator<ChatChunk> {
        yield { content: "recovered" };
      },
    };
    providers["gwxdead"] = deadProv;
    providers["gwxok"] = okProv;
    try {
      await daemon.context.auth.register(
        authToCredential({ provider: "gwxdead", origin: "https://dead.invalid", cookies: {}, capturedAt: new Date().toISOString() }, "gwxdead:default"),
        false,
      );
      await daemon.context.auth.register(
        authToCredential({ provider: "gwxok", origin: "https://ok.invalid", cookies: {}, capturedAt: new Date().toISOString() }, "gwxok:default"),
        false,
      );

      // Non-stream failover
      const ns = await daemon.fastify.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "auto", messages: [{ role: "user", content: "hi" }], stream: false },
      });
      expect(ns.statusCode).toBe(200);
      expect(ns.json().choices[0].message.content).toBe("recovered");
      expect(ns.json().x_aibridge.routed_to).toBe("gwxok/ok-m");
      expect(ns.json().x_aibridge.failed_attempts).toEqual([
        expect.objectContaining({ provider: "gwxdead", code: "AUTH_EXPIRED" }),
      ]);
      expect(deadCalls).toBe(1);

      // Fresh daemon verifies SSE stream failover before any delta with clean router health
      const ssDaemon = await createDaemon({ port: 0, host: "127.0.0.1", logLevel: "error" });
      try {
        await ssDaemon.context.auth.register(
          authToCredential({ provider: "gwxdead", origin: "https://dead.invalid", cookies: {}, capturedAt: new Date().toISOString() }, "gwxdead:default"),
          false,
        );
        await ssDaemon.context.auth.register(
          authToCredential({ provider: "gwxok", origin: "https://ok.invalid", cookies: {}, capturedAt: new Date().toISOString() }, "gwxok:default"),
          false,
        );
        const ss = await ssDaemon.fastify.inject({
          method: "POST",
          url: "/v1/chat/completions",
          payload: { model: "auto", messages: [{ role: "user", content: "hi" }], stream: true },
        });
        expect(ss.statusCode).toBe(200);
        expect(ss.body).toContain('"content":"recovered"');
        expect(ss.body).toContain('"routed_to":"gwxok/ok-m"');
        expect(ss.body).toContain('"failed_attempts":[{"provider":"gwxdead"');
        expect(ss.body).toContain("data: [DONE]");
        expect(deadCalls).toBe(2);
      } finally {
        await ssDaemon.close();
      }
    } finally {
      await daemon.context.auth.remove("gwxdead:default");
      await daemon.context.auth.remove("gwxok:default");
      delete providers["gwxdead"];
      delete providers["gwxok"];
    }
  });

  it("imports, strips Bearer prefix, validates, and optionally saves provider tokens via /api/providers/:id/token", async () => {
    const h = { "x-aibridge-token": token };
    const seenTokens: string[] = [];
    providers["gwxtok"] = {
      id: "gwxtok",
      name: "Token Test",
      loginUrl: "https://gwxtok.invalid/",
      models: ["m1"],
      defaultModel: "m1",
      async isLoggedIn() { return true; },
      async capture() {
        return { provider: "gwxtok", origin: "https://gwxtok.invalid", cookies: {}, capturedAt: new Date().toISOString() };
      },
      async validate(auth) {
        seenTokens.push(auth.token ?? "");
        if (auth.token !== "good-secret") throw new Error("unauthorized");
      },
      async *chat() {
        yield { content: "PONG" };
      },
    };
    try {
      const empty = await daemon.fastify.inject({ method: "POST", url: "/api/providers/gwxtok/token", headers: h, payload: {} });
      expect(empty.statusCode).toBe(400);

      const testOnly = await daemon.fastify.inject({
        method: "POST",
        url: "/api/providers/gwxtok/token",
        headers: h,
        payload: { token: "Bearer good-secret", save: false, testChat: true },
      });
      expect(testOnly.statusCode).toBe(200);
      expect(testOnly.json()).toMatchObject({ ok: true, validated: true, saved: false, chatOk: true, chatDetail: "PONG" });
      expect(seenTokens[0]).toBe("good-secret");
      expect(daemon.context.auth.get("gwxtok:default")).toBeUndefined();

      const saved = await daemon.fastify.inject({
        method: "POST",
        url: "/api/providers/gwxtok/token",
        headers: h,
        payload: { token: "Bearer good-secret", save: true },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ ok: true, validated: true, saved: true });
      expect(daemon.context.auth.get("gwxtok:default")?.state).toBe("ACTIVE");

      const bad = await daemon.fastify.inject({
        method: "POST",
        url: "/api/providers/gwxtok/token",
        headers: h,
        payload: { token: "Bearer wrong", save: false },
      });
      expect(bad.statusCode).toBe(200);
      expect(bad.json()).toMatchObject({ ok: false, validated: false, reason: "unauthorized" });
    } finally {
      await daemon.context.auth.remove("gwxtok:default");
      delete providers["gwxtok"];
    }
  });
});

afterAll(async () => {
  await daemon?.close();
  delete providers["gwx"];
  delete providers["gwxlogin"];
  delete process.env.AIBRIDGE_KEY;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});
