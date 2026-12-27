import { describe, expect, it, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createGateway } from "../src/gateway/server.js";
import { providers, resolveTarget } from "../src/core/registry.js";
import { saveSession, removeSession } from "../src/core/session-store.js";
import type { AuthData, ProviderDefinition } from "../src/core/types.js";

/* Fake provider injected into the registry for gateway-level tests. */
const FAKE: ProviderDefinition = {
  id: "gwx",
  name: "Gateway Test Provider",
  loginUrl: "https://example.com/",
  models: ["m1", "m2"],
  defaultModel: "m1",
  isLoggedIn: async () => true,
  capture: async () => ({ provider: "gwx", origin: "https://example.com", cookies: {}, capturedAt: "" }),
  validate: async () => {},
  chat: async function* (auth, messages, opts) {
    if (messages[0]?.content === "boom") throw new Error("fake upstream boom");
    if (opts.model === "m2") {
      yield { reasoning: "thinking…" };
      yield { content: "hi" };
      yield { content: "", usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } };
      return;
    }
    if (opts.model === "abort-check") {
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          lastAbortSignalAborted = true;
          resolve();
          return;
        }
        const t = setTimeout(resolve, 2000);
        opts.signal?.addEventListener(
          "abort",
          () => {
            lastAbortSignalAborted = true;
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
      yield { content: "late" };
      return;
    }
    yield { content: "hello" };
  },
};

let lastAbortSignalAborted = false;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-gw-"));
const prevHome = process.env["AIBRIDGE_HOME"];
const prevLegacyHome = process.env["WEBSESSION_HOME"];

const AUTH = (): AuthData => ({ provider: "gwx", origin: "https://example.com", cookies: {}, capturedAt: "" });

let logs: string[] = [];
const gw = createGateway({
  port: 0,
  logRequests: true,
  onLog: (l) => logs.push(l),
});

beforeAll(async () => {
  process.env["AIBRIDGE_HOME"] = HOME;
  delete process.env["WEBSESSION_HOME"];
  providers["gwx"] = FAKE;
  await saveSession(AUTH());
});

afterAll(async () => {
  delete providers["gwx"];
  if (prevHome === undefined) delete process.env["AIBRIDGE_HOME"];
  else process.env["AIBRIDGE_HOME"] = prevHome;
  if (prevLegacyHome === undefined) delete process.env["WEBSESSION_HOME"];
  else process.env["WEBSESSION_HOME"] = prevLegacyHome;
  await gw.close();
  fs.rmSync(HOME, { recursive: true, force: true });
});

const post = async (body: unknown, base: string): Promise<{ status: number; json: unknown; text: string }> => {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: res.status, json, text };
};

describe("gateway request log (opt-in)", () => {
  it("logs ok, error and stream outcomes with metadata only — never content", async () => {
    await gw.start();
    const addr = gw.fastify.server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    logs = [];

    // non-stream ok
    const ok = await post({ model: "gwx/m1", messages: [{ role: "user", content: "hi" }] }, base);
    expect(ok.status).toBe(200);
    expect((ok.json as { choices?: unknown[] }).choices).toHaveLength(1);

    // stream ok (SSE)
    const stream = await post({ model: "gwx/m1", messages: [{ role: "user", content: "hi" }], stream: true }, base);
    expect(stream.status).toBe(200);
    expect(stream.text).toContain("data: [DONE]");

    // reasoning chunks are forwarded as reasoning_content
    const r = await post({ model: "gwx/m2", messages: [{ role: "user", content: "hi" }] }, base);
    expect((r.json as { choices: { message: Record<string, unknown> }[] }).choices[0].message.reasoning_content).toBe("thinking…");

    // upstream failure (500)
    const boom = await post({ model: "gwx/m1", messages: [{ role: "user", content: "boom" }] }, base);
    expect([500, 502]).toContain(boom.status);

    // unknown model (404) + no session (401)
    expect((await post({ model: "zzz", messages: [{ role: "user", content: "hi" }] }, base)).status).toBe(404);
    await removeSession("gwx");
    expect((await post({ model: "gwx/m1", messages: [{ role: "user", content: "hi" }] }, base)).status).toBe(401);
    await saveSession(AUTH());

    // log lines: metadata shape, ending in "in <n>ms", no user content leaked
    expect(logs.length).toBeGreaterThanOrEqual(6);
    expect(logs.every((l) => / in \d+ms$/.test(l))).toBe(true);
    expect(logs.some((l) => l.includes("model=gwx/m1 stream=false msgs=1 chars=2 -> 200 ok provider=gwx out=5c"))).toBe(true);
    expect(logs.some((l) => l.includes("model=gwx/m1 stream=true msgs=1 chars=2 -> 200 stream ok provider=gwx out=5c"))).toBe(true);
    expect(logs.some((l) => l.includes("model=zzz") && l.includes("-> 404 unknown_model"))).toBe(true);
    expect(logs.some((l) => l.includes("-> 401 login_required provider=gwx"))).toBe(true);
    expect(logs.some((l) => l.includes("-> 500 internal: fake upstream boom") || l.includes("-> 502 upstream_error"))).toBe(true);
    expect(logs.some((l) => l.includes("hello") || l.includes("thinking"))).toBe(false);
  });

  it("resolveTarget picks up the fake provider via the normal registry path", () => {
    expect(resolveTarget("gwx/m1")?.provider.id).toBe("gwx");
  });
});

describe("gateway browser integration", () => {
  it("reflects loopback origins for CORS, preflights, and streams an OpenAI-shaped first chunk", async () => {
    if (!gw.fastify.server.listening) await gw.start();
    const addr = gw.fastify.server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    const origin = "http://localhost:4322";

    const ok = await fetch(`${base}/v1/models`, { headers: { origin } });
    expect(ok.headers.get("access-control-allow-origin")).toBe(origin);
    expect(ok.headers.get("vary")).toContain("Origin");

    const denied = await fetch(`${base}/v1/models`, { headers: { origin: "https://evil.example" } });
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();

    const pagesOrigin = "https://a-m-a-n-m-i-t-t-a-l.github.io";
    const pagesOk = await fetch(`${base}/v1/models`, { headers: { origin: pagesOrigin } });
    expect(pagesOk.headers.get("access-control-allow-origin")).toBe(pagesOrigin);

    const rootInfo = (await (await fetch(`${base}/`)).json()) as { docs: string };
    expect(rootInfo.docs).toBe("https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge");

    const preflight = await fetch(`${base}/v1/models`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "GET" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);

    const stream = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ model: "gwx/m1", messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    expect(stream.headers.get("access-control-allow-origin")).toBe(origin);
    const first = JSON.parse((await stream.text()).split("\n\n")[0]!.slice(6));
    expect(first.choices[0].delta).toEqual({ role: "assistant" });
    expect(first.created).toBeGreaterThan(1735689600);
  });

  it("propagates client disconnect abort signal to the provider", async () => {
    if (!gw.fastify.server.listening) await gw.start();
    const addr = gw.fastify.server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    lastAbortSignalAborted = false;

    const ac = new AbortController();
    const req = fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gwx/abort-check", messages: [{ role: "user", content: "hi" }], stream: true }),
      signal: ac.signal,
    }).catch(() => null);

    await new Promise((r) => setTimeout(r, 80));
    ac.abort();
    await req;
    await new Promise((r) => setTimeout(r, 120));
    expect(lastAbortSignalAborted).toBe(true);
  });
});
