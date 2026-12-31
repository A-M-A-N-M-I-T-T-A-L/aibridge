import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData } from "../src/core/types.js";
import {
  QWEN_ORIGIN,
  QWEN_AUTH_REFRESH_URL,
  qwenProvider,
  foldHistory,
  extractThinkTagged,
  isQwenWafText,
  isVisibleQwenCaptchaElement,
  parseQwenCredentialToken,
  isQwenJwtExpired,
  ensureFreshQwenAuth,
  clearQwenRefreshCache,
  resolveQwenModel,
  resolveQwenThinking,
  qwenCookieParams,
  qwenSnapshotChunks,
  setQwenBrowserTransport,
} from "../src/providers/qwen.js";
import { ProviderRequestError } from "../src/core/errors.js";

function makeJwt(expOffsetSec: number): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const pay = Buffer.from(
    JSON.stringify({ id: "u1", exp: Math.floor(Date.now() / 1000) + expOffsetSec }),
  ).toString("base64url");
  return `${hdr}.${pay}.sig`;
}

const validJwt = makeJwt(600);
const expiredJwt = makeJwt(-60);
const refreshedJwt = makeJwt(900);

const QWEN_SSE = `data: {"response.created":{"chat_id":"abc","parent_id":"p1","response_id":"r1","response_index":"0"}}
data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","extra":{"summary_title":{"content":["Reasoning"]},"summary_thought":{"content":["First thought","Second thought"]}}}}]}
data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","status":"finished"}}]}
data: {"response_id":"r2","choices":[{"delta":{"role":"assistant","content":"WRONG CANDIDATE","phase":"answer"}}]}
data: {"response_id":"r1","choices":[{"delta":{"role":"assistant","content":"Hello, ","phase":"answer","status":"typing"}}]}
data: {"response_id":"r1","choices":[{"delta":{"role":"assistant","content":"world!","phase":"answer"}}]}
data: {"choices":[{"delta":{"content":"","role":"assistant","status":"finished","phase":"answer"}}]}
data: true
`;

const fakeQwenAuth: AuthData = {
  provider: "qwen",
  origin: QWEN_ORIGIN,
  cookies: { token: validJwt },
  token: validJwt,
  meta: { spaVersion: "0.3.82" },
  capturedAt: new Date().toISOString(),
};

async function collect(
  gen: AsyncGenerator<{
    content?: string;
    reasoning?: string;
    session?: { conversationId: string; parentMessageId?: string | number | null };
  }>,
) {
  const content: string[] = [];
  const reasoning: string[] = [];
  const sessions: Array<{ conversationId: string; parentMessageId?: string | number | null }> = [];
  let usage: unknown;
  for await (const c of gen) {
    if (c.content) content.push(c.content);
    if (c.reasoning) reasoning.push(c.reasoning);
    if (c.session) sessions.push(c.session);
    if ((c as { usage?: unknown }).usage) usage = (c as { usage?: unknown }).usage;
  }
  return { content: content.join(""), reasoning, sessions, usage };
}

const deletedChatIds: string[] = [];
const createdChats: unknown[] = [];
let refreshCalls = 0;
let lastCompletionBody: Record<string, unknown> | null = null;
const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  server.use(
    http.get(QWEN_AUTH_REFRESH_URL, ({ request }) => {
      refreshCalls += 1;
      const cookie = request.headers.get("cookie") ?? "";
      if (!cookie.includes("refresh_token=good-rt")) {
        return HttpResponse.json(
          { success: false, data: { code: "Unauthorized", details: "bad rt" } },
          { status: 401 },
        );
      }
      return HttpResponse.json({
        success: true,
        data: { access_token: refreshedJwt, refresh_token: "rotated-rt" },
      });
    }),
    http.post(`${QWEN_ORIGIN}/api/v2/chats/new`, async ({ request }) => {
      createdChats.push(await request.json().catch(() => ({})));
      return HttpResponse.json({ success: true, data: { id: "chat-1" } });
    }),
    http.delete(`${QWEN_ORIGIN}/api/v2/chats/:id`, ({ params }) => {
      deletedChatIds.push(String(params.id));
      return HttpResponse.json({ success: true });
    }),
    http.post(`${QWEN_ORIGIN}/api/v2/chat/completions`, async ({ request }) => {
      const url = new URL(request.url);
      const cid = url.searchParams.get("chat_id");
      if (cid !== "chat-1" && cid !== "existing-chat") {
        return new HttpResponse("missing chat_id", { status: 500 });
      }
      const ver = request.headers.get("version");
      if (ver !== "0.3.82") return new HttpResponse("bad version header", { status: 400 });
      const body = (await request.json().catch(() => ({}))) as {
        model?: string;
        parent_id?: string | null;
        messages?: {
          content?: string;
          feature_config?: { thinking_enabled?: boolean; thinking_mode?: string };
        }[];
      };
      lastCompletionBody = body as Record<string, unknown>;
      if (body.model === "waf-test") {
        return HttpResponse.json({
          ret: ["FAIL_SYS_USER_VALIDATE", "RGV587_ERROR::SM::blocked"],
          data: {},
        });
      }
      if (body.model === "waf-html") {
        return new HttpResponse("<html><title>Verification</title>Access Verification</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (body.model === "check-thinking") {
        const fc = body.messages?.[0]?.feature_config;
        return new HttpResponse(
          `data: {"choices":[{"delta":{"role":"assistant","content":"${fc?.thinking_enabled}:${fc?.thinking_mode}","phase":"answer","status":"finished"}}]}\ndata: true\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (body.model === "check-model") {
        return new HttpResponse(
          `data: {"choices":[{"delta":{"role":"assistant","content":"${body.model}","phase":"answer","status":"finished"}}]}\ndata: true\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new HttpResponse(QWEN_SSE, {
        headers: { "content-type": "text/event-stream" },
      });
    }),
    http.get(`${QWEN_ORIGIN}/api/v1/auths/`, ({ request }) => {
      const auth = request.headers.get("authorization") ?? "";
      if (auth.includes("bad.jwt.token") || auth.includes(expiredJwt)) {
        return HttpResponse.json({ success: false, data: { code: "Unauthorized" } });
      }
      return HttpResponse.json({ email: "me@x.com" });
    }),
  );
});

afterEach(() => {
  deletedChatIds.length = 0;
  createdChats.length = 0;
  refreshCalls = 0;
  lastCompletionBody = null;
  clearQwenRefreshCache();
  setQwenBrowserTransport(null);
});
afterAll(() => server.close());

describe("qwen provider (msw e2e)", () => {
  it("streams content + reasoning, emits session metadata, locks response_id, and deletes temp chat", async () => {
    const res = await collect(
      qwenProvider.chat({ ...fakeQwenAuth }, [{ role: "user", content: "hi" }], {
        model: "qwen3.8-max",
      }),
    );
    expect(res.content).toBe("Hello, world!");
    expect(res.content).not.toContain("WRONG CANDIDATE");
    expect(res.reasoning).toContain("First thought");
    expect(res.reasoning.join("")).toContain("Second thought");
    expect(res.sessions).toEqual([{ conversationId: "abc", parentMessageId: "r1" }]);
    expect(deletedChatIds).toEqual(["chat-1"]);
  });

  it("reuses caller-supplied conversationId without creating or deleting a chat", async () => {
    const res = await collect(
      qwenProvider.chat(
        { ...fakeQwenAuth },
        [
          { role: "user", content: "first" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "follow up" },
        ],
        {
          model: "qwen3.8-max",
          conversationId: "existing-chat",
          parentMessageId: "r0",
        },
      ),
    );
    expect(res.content).toBe("Hello, world!");
    expect(createdChats).toHaveLength(0);
    expect(deletedChatIds).toHaveLength(0);
    expect(lastCompletionBody?.parent_id).toBe("r0");
    const msgs = lastCompletionBody?.messages as Array<{ content?: string }>;
    expect(msgs[0]?.content).toBe("follow up");
  });

  it("maps retired alias qwen3-coder-plus to qwen3.7-plus upstream", async () => {
    expect(resolveQwenModel("qwen3-coder-plus")).toBe("qwen3.7-plus");
    expect(resolveQwenModel("qwen4-max")).toBe("qwen4-max");
    await collect(
      qwenProvider.chat({ ...fakeQwenAuth }, [{ role: "user", content: "hi" }], {
        model: "qwen3-coder-plus",
      }),
    );
    expect(lastCompletionBody?.model).toBe("qwen3.7-plus");
  });

  it("sets thinking_enabled and thinking_mode from thinking, reasoning_effort, and thinking_mode", async () => {
    const off = await collect(
      qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], {
        model: "check-thinking",
        thinking: false,
      }),
    );
    expect(off.content).toBe("false:Auto");

    const on = await collect(
      qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], {
        model: "check-thinking",
        thinking: true,
      }),
    );
    expect(on.content).toBe("true:Thinking");

    const fast = await collect(
      qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], {
        model: "check-thinking",
        reasoning_effort: "none",
      }),
    );
    expect(fast.content).toBe("false:Fast");

    const high = await collect(
      qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], {
        model: "check-thinking",
        reasoning_effort: "high",
      }),
    );
    expect(high.content).toBe("true:Thinking");
  });

  it("validates sessions via /api/v1/auths/ and auto-refreshes expired JWT via auth.qwen.ai", async () => {
    await expect(qwenProvider.validate(fakeQwenAuth)).resolves.toBeUndefined();
    expect(refreshCalls).toBe(0);

    await expect(
      qwenProvider.validate({
        ...fakeQwenAuth,
        token: expiredJwt,
        cookies: { refresh_token: "good-rt" },
      }),
    ).resolves.toBeUndefined();
    expect(refreshCalls).toBe(1);
  });

  it("rejects an auths envelope that says the session is unauthorized when no refresh token works", async () => {
    await expect(
      qwenProvider.validate({ ...fakeQwenAuth, token: "bad.jwt.token", cookies: {} }),
    ).rejects.toThrow(/Unauthorized/);
  });

  it("surfaces HTTP 200 WAF rejection with captcha_required and cleans up temp chat", async () => {
    await expect(
      collect(
        qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], { model: "waf-test" }),
      ),
    ).rejects.toThrow(/captcha_required.*FAIL_SYS_USER_VALIDATE/);
    expect(deletedChatIds).toEqual(["chat-1"]);
  });

  it("falls back to injected browser transport on WAF JSON or HTML", async () => {
    const seen: { prompt: string; model?: string; token?: string; thinking?: boolean }[] = [];
    setQwenBrowserTransport({
      async *chat(opts) {
        seen.push({
          prompt: opts.prompt,
          model: opts.model,
          token: opts.token,
          thinking: opts.thinking,
        });
        yield { reasoning: "pondering" };
        yield { content: "pong" };
      },
    });
    const res = await collect(
      qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "ping" }], {
        model: "waf-test",
        thinking: true,
      }),
    );
    expect(res.content).toBe("pong");
    expect(res.reasoning).toEqual(["pondering"]);
    expect(seen).toEqual([{ prompt: "ping", model: "waf-test", token: validJwt, thinking: true }]);

    const htmlRes = await collect(
      qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "ping2" }], { model: "waf-html" }),
    );
    expect(htmlRes.content).toBe("pong");
    expect(seen).toHaveLength(2);
  });

  it("propagates browser challenge error cleanly", async () => {
    setQwenBrowserTransport({
      async *chat() {
        throw new ProviderRequestError(
          "qwen",
          "Qwen verification challenge (captcha_required: Access Verification)",
          403,
        );
      },
    });
    await expect(
      collect(
        qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], { model: "waf-test" }),
      ),
    ).rejects.toThrow(/Access Verification/);
  });

  it("bails immediately when signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await collect(
      qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], {
        model: "qwen3.8-max",
        signal: ac.signal,
      }),
    );
    expect(res.content).toBe("");
    expect(deletedChatIds).toEqual([]);
  });
});

describe("qwen auth helpers (encryptarun/qwen-api formats)", () => {
  it("parses base64(access|refresh), raw pair, plain JWT, and plain refresh token", () => {
    const encoded = Buffer.from(`${validJwt}|rt_123`).toString("base64");
    expect(parseQwenCredentialToken(encoded)).toEqual({
      accessToken: validJwt,
      refreshToken: "rt_123",
    });
    expect(parseQwenCredentialToken(`${validJwt}|rt_456`)).toEqual({
      accessToken: validJwt,
      refreshToken: "rt_456",
    });
    expect(parseQwenCredentialToken(validJwt)).toEqual({ accessToken: validJwt });
    expect(parseQwenCredentialToken("plain-refresh-token")).toEqual({
      refreshToken: "plain-refresh-token",
    });
    expect(parseQwenCredentialToken(`Bearer ${validJwt}`)).toEqual({ accessToken: validJwt });
  });

  it("checks JWT expiration accurately", () => {
    expect(isQwenJwtExpired(validJwt)).toBe(false);
    expect(isQwenJwtExpired(expiredJwt)).toBe(true);
    expect(isQwenJwtExpired(undefined)).toBe(true);
  });

  it("refreshes expired token, caches result, and mirrors access JWT into cookies.token", async () => {
    const baseAuth: AuthData = {
      ...fakeQwenAuth,
      token: Buffer.from(`${expiredJwt}|good-rt`).toString("base64"),
      cookies: {},
    };
    const first = await ensureFreshQwenAuth(baseAuth, "0.3.82", "UA");
    expect(first.refreshed).toBe(true);
    expect(first.auth.token).toBe(refreshedJwt);
    expect(first.auth.cookies.token).toBe(refreshedJwt);
    expect(first.auth.cookies.refresh_token).toBe("rotated-rt");
    expect(refreshCalls).toBe(1);

    const second = await ensureFreshQwenAuth(baseAuth, "0.3.82", "UA");
    expect(second.auth.token).toBe(refreshedJwt);
    expect(refreshCalls).toBe(1); // served from cache
  });

  it("resolves thinking_mode precedence cleanly", () => {
    expect(resolveQwenThinking({ thinking_mode: "fast", reasoning_effort: "high", thinking: true })).toEqual({
      thinkingEnabled: false,
      thinkingMode: "Fast",
    });
    expect(resolveQwenThinking({ reasoning_effort: "medium", thinking: true })).toEqual({
      thinkingEnabled: false,
      thinkingMode: "Auto",
    });
    expect(resolveQwenThinking({ reasoning_effort: "max" })).toEqual({
      thinkingEnabled: true,
      thinkingMode: "Thinking",
    });
  });
});

describe("qwen browser helpers", () => {
  it("scopes cookies to origin URL to avoid duplicate host/domain cookies", () => {
    const params = qwenCookieParams({ token: "abc", empty: "", refresh_token: "r1" });
    expect(params).toEqual([
      { name: "token", value: "abc", url: QWEN_ORIGIN, sameSite: "Lax" },
      { name: "refresh_token", value: "r1", url: QWEN_ORIGIN, sameSite: "Lax" },
    ]);
  });

  it("ignores invisible script/style tags like <script id='aplus-baxia'>", () => {
    expect(isVisibleQwenCaptchaElement({ tagName: "SCRIPT", width: 0, height: 0 })).toBe(false);
    expect(isVisibleQwenCaptchaElement({ tagName: "SCRIPT", width: 200, height: 200 })).toBe(false);
    expect(isVisibleQwenCaptchaElement({ tagName: "IFRAME", width: 320, height: 240 })).toBe(true);
    expect(isVisibleQwenCaptchaElement({ tagName: "DIV", width: 0, height: 0 })).toBe(false);
  });

  it("folds streaming DOM snapshots into append-only chunks", () => {
    const state = { answer: "", reasoning: "" };
    expect(qwenSnapshotChunks(state, { reasoning: "Think 1", answer: "" })).toEqual([
      { reasoning: "Think 1" },
    ]);
    expect(qwenSnapshotChunks(state, { reasoning: "Think 1\nStep 2", answer: "po" })).toEqual([
      { reasoning: "\nStep 2" },
      { content: "po" },
    ]);
    expect(qwenSnapshotChunks(state, { reasoning: "Think 1", answer: "pong" })).toEqual([
      { content: "ng" },
    ]);
  });

  it("detects Aliyun WAF, Access Verification, and captcha_required text", () => {
    expect(isQwenWafText('{"ret":["FAIL_SYS_USER_VALIDATE"]}')).toBe(true);
    expect(isQwenWafText("Access Verification — Drag to complete the puzzle")).toBe(true);
    expect(isQwenWafText('{"error":{"code":"captcha_required"}}')).toBe(true);
    expect(isQwenWafText("Hello world")).toBe(false);
  });
});

describe("qwen history folding & think tags", () => {
  it("handles empty message list", () => {
    expect(foldHistory([])).toBe("");
  });
  it("keeps single message untouched", () => {
    expect(foldHistory([{ role: "user", content: "hi" }])).toBe("hi");
  });
  it("folds multi-turn into JSONL envelope", () => {
    const out = foldHistory([
      { role: "system", content: "be terse" },
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
    ]);
    expect(out).toContain("# Conversation history (JSONL)");
    expect(out).toContain("# Current message");
    expect(out.endsWith("three")).toBe(true);
  });
  it("splits inline Ӈ...Ӊ reasoning blocks", () => {
    expect(extractThinkTagged("aӇthoughtӉb")).toEqual([
      { type: "content", text: "a" },
      { type: "reasoning", text: "thought" },
      { type: "content", text: "b" },
    ]);
  });
});
