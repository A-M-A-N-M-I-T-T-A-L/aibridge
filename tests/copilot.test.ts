import { describe, expect, it, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData } from "../src/core/types.js";
import {
  buildCopilotHeaders,
  COPILOT_ORIGIN,
  copilotProvider,
  exchangeCopilotToken,
  foldCopilotPrompt,
  pollDeviceToken,
  requestDeviceCode,
  setCopilotPromptSink,
  type DeviceCodeResponse,
} from "../src/providers/copilot.js";

let modelCalls = 0;
let exchangeCalls = 0;
let chatCalls = 0;
let pendingPolls = 0; // access_token returns authorization_pending N times first

const violations: string[] = [];

function freshAuth(token: string | null, expiresAt?: number): AuthData {
  return {
    provider: "copilot",
    origin: COPILOT_ORIGIN,
    cookies: {},
    token,
    meta: {
      githubToken: "gho_t1",
      ...(expiresAt ? { copilotExpiresAt: expiresAt } : {}),
      copilotApi: COPILOT_ORIGIN,
    },
    capturedAt: new Date().toISOString(),
  };
}

const server = setupServer(
  http.post("https://github.com/login/device/code", () =>
    HttpResponse.json({
      device_code: "dev-1",
      user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device",
      interval: 0,
      expires_in: 600,
    }),
  ),

  http.post("https://github.com/login/oauth/access_token", () => {
    if (pendingPolls > 0) {
      pendingPolls--;
      return HttpResponse.json({ error: "authorization_pending" });
    }
    return HttpResponse.json({ access_token: "gho_t1", token_type: "bearer", scope: "" });
  }),

  http.get("https://api.github.com/copilot_internal/v2/token", ({ request }) => {
    exchangeCalls++;
    if (request.headers.get("authorization") !== "Bearer gho_t1") return HttpResponse.json({}, { status: 401 });
    if (request.headers.get("copilot-integration-id") !== "vscode-chat") violations.push("exchange: missing integration id");
    if (!request.headers.get("editor-version")) violations.push("exchange: missing editor-version");
    return HttpResponse.json({
      token: `ct-${exchangeCalls}`,
      expires_at: Math.floor(Date.now() / 1000) + 1800,
      refresh_in_seconds: 1800,
      endpoints: { api: COPILOT_ORIGIN },
    });
  }),

  http.get(`${COPILOT_ORIGIN}/models`, ({ request }) => {
    modelCalls++;
    if (request.headers.get("authorization") === "Bearer ct-1" || request.headers.get("authorization") === "Bearer ct-2") {
      return HttpResponse.json({ data: [{ id: "gpt-5" }, { id: "claude-sonnet-4-5" }] });
    }
    return HttpResponse.json({ message: "Unauthorized" }, { status: 401 });
  }),

  http.post(`${COPILOT_ORIGIN}/chat/completions`, async ({ request }) => {
    chatCalls++;
    const authz = request.headers.get("authorization") ?? "";
    if (authz !== "Bearer ct-1" && authz !== "Bearer ct-2") {
      return HttpResponse.json({ message: "Unauthorized" }, { status: 401 });
    }
    if (request.headers.get("copilot-integration-id") !== "vscode-chat") violations.push("chat: missing integration id");
    if (request.headers.get("openai-intent") !== "conversation-panel") violations.push("chat: missing intent");
    if (request.headers.get("openai-organization") !== "github-copilot") violations.push("chat: missing org");
    const body = (await request.json()) as Record<string, unknown>;
    if (body.stream !== true) violations.push("chat: stream must be on");
    if (body.model !== "gpt-5") violations.push(`chat: model pass-through got ${body.model}`);
    const msgs = body.messages as Array<{ role: string; content: string }>;
    if (msgs.length === 1 && msgs[0]?.content !== "hello") violations.push("chat: fold mismatch");
    if ("max_tokens" in body) violations.push("chat: legacy max_tokens sent");
    if (body.max_tokens_ok === 1 && body.max_completion_tokens !== 256) violations.push("chat: tokens not remapped");

    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi there" } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking" } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: " — world" }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 } })}`,
      "data: [DONE]",
    ].join("\n\n");
    return new HttpResponse(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
beforeEach(() => {
  modelCalls = 0;
  exchangeCalls = 0;
  chatCalls = 0;
  pendingPolls = 0;
  violations.length = 0;
});
afterEach(() => {
  setCopilotPromptSink(null);
  server.resetHandlers();
});

async function collect(gen: AsyncGenerator<{ content?: string; reasoning?: string; usage?: unknown }>) {
  const content: string[] = [];
  const reasoning: string[] = [];
  let usage: unknown;
  for await (const c of gen) {
    if (c.content) content.push(c.content);
    if (c.reasoning) reasoning.push(c.reasoning);
    if (c.usage) usage = c.usage;
  }
  return { content: content.join(""), reasoning: reasoning.join(""), usage };
}

describe("copilot device flow primitives", () => {
  it("requests a device code", async () => {
    const device = await requestDeviceCode();
    expect(device.user_code).toBe("ABCD-1234");
    expect(device.verification_uri).toBe("https://github.com/login/device");
  });

  it("polls past authorization_pending and succeeds", async () => {
    const sleeps: number[] = [];
    pendingPolls = 1;
    const lot = await pollDeviceToken(
      { device_code: "dev-1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 1, expires_in: 600 },
      { sleepFn: (ms) => (sleeps.push(ms), Promise.resolve()) },
    );
    expect(lot.access_token).toBe("gho_t1");
    expect(sleeps).toEqual([1000]);
  });

  it("bumps the interval on slow_down (RFC 8628)", async () => {
    const sleeps: number[] = [];
    let slow = false;
    server.use(
      http.post("https://github.com/login/oauth/access_token", () => {
        if (!slow) {
          slow = true;
          return HttpResponse.json({ error: "slow_down" });
        }
        return HttpResponse.json({ access_token: "gho_t1", token_type: "bearer" });
      }),
    );
    const lot = await pollDeviceToken(
      { device_code: "dev-1", user_code: "u", verification_uri: "https://github.com", interval: 2, expires_in: 600 },
      { sleepFn: (ms) => (sleeps.push(ms), Promise.resolve()) },
    );
    expect(lot.access_token).toBe("gho_t1");
    expect(sleeps).toEqual([7000]); // (2 + 5) * 1000
  });

  it("maps expired_token to an auth expiry", async () => {
    server.use(
      http.post("https://github.com/login/oauth/access_token", () => HttpResponse.json({ error: "expired_token" })),
    );
    const device: DeviceCodeResponse = { device_code: "d", user_code: "u", verification_uri: "https://github.com", interval: 0, expires_in: 600 };
    await expect(pollDeviceToken(device, { sleepFn: () => Promise.resolve() })).rejects.toThrow(/expired/);
  });

  it("gives up when the authorization window elapses", async () => {
    pendingPolls = 999;
    const device: DeviceCodeResponse = { device_code: "d", user_code: "u", verification_uri: "https://github.com", interval: 0, expires_in: 6 };
    await expect(pollDeviceToken(device, { maxPolls: 3, sleepFn: () => Promise.resolve() })).rejects.toThrow(/window elapsed|elapsed/);
  });

  it("aborts polling promptly when signal is aborted", async () => {
    pendingPolls = 999;
    const ac = new AbortController();
    const device: DeviceCodeResponse = { device_code: "d", user_code: "u", verification_uri: "https://github.com", interval: 10, expires_in: 600 };
    setTimeout(() => ac.abort(new Error("copilot-poll-aborted")), 20);
    await expect(pollDeviceToken(device, { signal: ac.signal })).rejects.toThrow(/copilot-poll-aborted/);
  });
});

describe("copilot token exchange", () => {
  it("exchanges the GitHub token for a Copilot token and endpoint", async () => {
    const lot = await exchangeCopilotToken("gho_t1");
    expect(lot.token).toBe("ct-1");
    expect(lot.expires_at).toBeGreaterThan(Date.now() / 1000);
    expect(lot.endpoints?.api).toContain("https://");
  });

  it("maps a rejected GitHub token to AuthExpiredError", async () => {
    await expect(exchangeCopilotToken("gho_bad")).rejects.toThrow(/rejected by copilot_internal/);
  });
});

describe("copilot provider", () => {
  it("captureNoBrowser runs the whole terminal flow into AuthData", async () => {
    const lines: string[] = [];
    setCopilotPromptSink((l) => lines.push(l));
    const auth = await copilotProvider.captureNoBrowser();
    expect(auth.token).toBe("ct-1");
    expect(auth.meta?.githubToken).toBe("gho_t1");
    expect(auth.meta?.copilotExpiresAt).toBeGreaterThan(Date.now() / 1000);
    expect(lines.some((l) => l.includes("github.com/login/device"))).toBe(true);
    expect(lines.some((l) => l.includes("ABCD-1234"))).toBe(true);
    expect(violations).toEqual([]);
  });

  it("validate probes /models and refreshes nothing when fresh", async () => {
    const auth = freshAuth("ct-1", Math.floor(Date.now() / 1000) + 1800);
    await expect(copilotProvider.validate(auth)).resolves.toBeUndefined();
    expect(exchangeCalls).toBe(0);
    expect(modelCalls).toBe(1);
  });

  it("validate refreshes a stale token first", async () => {
    const auth = freshAuth("ct-1", Math.floor(Date.now() / 1000) - 10); // expired
    await expect(copilotProvider.validate(auth)).resolves.toBeUndefined();
    expect(exchangeCalls).toBe(1);
    expect(auth.token).toBe("ct-1"); // exchange #1 in this test run
  });

  it("chat streams content + reasoning + usage with the required headers", async () => {
    const auth = freshAuth("ct-1", Math.floor(Date.now() / 1000) + 1800);
    const res = await collect(copilotProvider.chat(auth, [{ role: "user", content: "hello" }], { model: "gpt-5" }));
    expect(violations).toEqual([]);
    expect(res.content).toBe("Hi there — world");
    expect(res.reasoning).toBe("thinking");
    expect(res.usage).toEqual({ prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 });
  });

  it("chat retries once on a revoked bearer via token refresh", async () => {
    // chat handler demands ct-1|ct-2 but the session's bearer is STALE
    const auth = freshAuth("ct-stale", Math.floor(Date.now() / 1000) + 1800);
    const res = await collect(copilotProvider.chat(auth, [{ role: "user", content: "hello" }], { model: "gpt-5" }));
    // ensure/refresh: exchange #1; retry: exchange #2
    expect(exchangeCalls).toBeGreaterThanOrEqual(1);
    expect(res.content).toBe("Hi there — world");
    expect(chatCalls).toBeGreaterThanOrEqual(2);
  });

  it("max_tokens is remapped to max_completion_tokens", async () => {
    const seen: Array<Record<string, unknown>> = [];
    server.use(
      http.post(`${COPILOT_ORIGIN}/chat/completions`, async ({ request }) => {
        seen.push((await request.json()) as Record<string, unknown>);
        const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]`;
        return new HttpResponse(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }),
    );
    const auth = freshAuth("ct-1", Math.floor(Date.now() / 1000) + 1800);
    await collect(copilotProvider.chat(auth, [{ role: "user", content: "hello" }], { model: "gpt-5", max_tokens: 256 }));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.max_completion_tokens).toBe(256);
    expect(seen[0]).not.toHaveProperty("max_tokens");
  });

  it("foldCopilotPrompt nests history into one user turn", () => {
    expect(foldCopilotPrompt([{ role: "user", content: "hi" }])).toEqual([{ role: "user", content: "hi" }]);
    const folded = foldCopilotPrompt([
      { role: "system", content: "be terse" },
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
    ]);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.content).toContain("be terse");
    expect(folded[0]?.content).toContain("Assistant: two");
    expect(folded[0]?.content.endsWith("three")).toBe(true);
  });

  it("buildCopilotHeaders stays integration-shaped without a token", () => {
    const h = buildCopilotHeaders({ provider: "copilot", origin: COPILOT_ORIGIN, cookies: {}, meta: {}, capturedAt: new Date().toISOString() });
    expect(h["copilot-integration-id"]).toBe("vscode-chat");
    expect(h["openai-intent"]).toBe("conversation-panel");
    expect(h.authorization).toBeUndefined();
  });
});
