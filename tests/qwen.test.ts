import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData } from "../src/core/types.js";
import {
  QWEN_ORIGIN,
  qwenProvider,
  foldHistory,
  extractThinkTagged,
  isQwenWafText,
  qwenCookieParams,
  qwenSnapshotChunks,
  setQwenBrowserTransport,
} from "../src/providers/qwen.js";
import { ProviderRequestError } from "../src/core/errors.js";

/**
 * Verbatim SSE sample from research/providers/qwen.md §3
 * (angyedz/QwenFreeApi offline-sse-test.js, "real format 0.2.83").
 */
const QWEN_SSE = `data: {"response.created":{"chat_id":"abc","parent_id":"p1","response_id":"r1","response_index":"0"}}
data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","extra":{"summary_title":{"content":["Reasoning"]},"summary_thought":{"content":["First thought","Second thought"]}}}}]}
data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","status":"finished"}}]}
data: {"choices":[{"delta":{"role":"assistant","content":"Hello, ","phase":"answer","status":"typing"}}]}
data: {"choices":[{"delta":{"role":"assistant","content":"world!","phase":"answer"}}]}
data: {"choices":[{"delta":{"content":"","role":"assistant","status":"finished","phase":"answer"}}]}
data: true
`;

const fakeQwenAuth: AuthData = {
  provider: "qwen",
  origin: QWEN_ORIGIN,
  cookies: { token: "fake.jwt.value" },
  token: "fake.jwt.value",
  meta: { spaVersion: "0.2.91" },
  capturedAt: new Date().toISOString(),
};

async function collect(gen: AsyncGenerator<{ content?: string; reasoning?: string }>) {
  const content: string[] = [];
  const reasoning: string[] = [];
  let usage: unknown;
  for await (const c of gen) {
    if (c.content) content.push(c.content);
    if (c.reasoning) reasoning.push(c.reasoning);
    if ((c as { usage?: unknown }).usage) usage = (c as { usage?: unknown }).usage;
  }
  return { content: content.join(""), reasoning, usage };
}

const deletedChatIds: string[] = [];
const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  server.use(
    http.post(`${QWEN_ORIGIN}/api/v2/chats/new`, () =>
      HttpResponse.json({ success: true, data: { id: "chat-1" } }),
    ),
    http.delete(`${QWEN_ORIGIN}/api/v2/chats/:id`, ({ params }) => {
      deletedChatIds.push(String(params.id));
      return HttpResponse.json({ success: true });
    }),
    http.post(`${QWEN_ORIGIN}/api/v2/chat/completions`, async ({ request }) => {
      const url = new URL(request.url);
      if (url.searchParams.get("chat_id") !== "chat-1") {
        return new HttpResponse("missing chat_id", { status: 500 });
      }
      const ct = request.headers.get("version");
      if (ct !== "0.2.91") return new HttpResponse("bad version header", { status: 400 });
      const body = (await request.json().catch(() => ({}))) as {
        model?: string;
        messages?: { feature_config?: { thinking_enabled?: boolean; thinking_mode?: string } }[];
      };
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
      return new HttpResponse(QWEN_SSE, {
        headers: { "content-type": "text/event-stream" },
      });
    }),
    http.get(`${QWEN_ORIGIN}/api/v1/auths/`, ({ request }) => {
      if ((request.headers.get("authorization") ?? "").includes("bad.jwt.token")) {
        return HttpResponse.json({ success: false, data: { code: "Unauthorized" } });
      }
      return HttpResponse.json({ email: "me@x.com" });
    }),
  );
});

afterEach(() => {
  deletedChatIds.length = 0;
  setQwenBrowserTransport(null);
});
afterAll(() => server.close());

describe("qwen provider (msw e2e)", () => {
  it("streams content + reasoning from live-format SSE and deletes temp chat", async () => {
    const res = await collect(
      qwenProvider.chat({ ...fakeQwenAuth }, [{ role: "user", content: "hi" }], {
        model: "qwen3.8-max",
      }),
    );
    expect(res.content).toBe("Hello, world!");
    expect(res.reasoning).toContain("First thought");
    expect(res.reasoning.join("")).toContain("Second thought");
    expect(deletedChatIds).toEqual(["chat-1"]);
  });

  it("sets thinking_enabled and thinking_mode according to opts.thinking", async () => {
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
  });

  it("validates sessions via /api/v1/auths/", async () => {
    await expect(qwenProvider.validate(fakeQwenAuth)).resolves.toBeUndefined();
  });

  it("rejects an auths envelope that says the session is unauthorized", async () => {
    await expect(
      qwenProvider.validate({ ...fakeQwenAuth, token: "bad.jwt.token" }),
    ).rejects.toThrow(/Unauthorized/);
  });

  it("surfaces an HTTP 200 WAF JSON rejection and still cleans up temp chat", async () => {
    await expect(
      collect(qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], { model: "waf-test" })),
    ).rejects.toThrow(/FAIL_SYS_USER_VALIDATE/);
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
    expect(seen).toEqual([{ prompt: "ping", model: "waf-test", token: "fake.jwt.value", thinking: true }]);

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
          "Qwen anti-bot verification challenge (Access Verification)",
          403,
        );
      },
    });
    await expect(
      collect(qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], { model: "waf-test" })),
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

describe("qwen browser helpers", () => {
  it("scopes cookies to origin URL to avoid duplicate host/domain cookies", () => {
    const params = qwenCookieParams({ token: "abc", empty: "", refresh_token: "r1" });
    expect(params).toEqual([
      { name: "token", value: "abc", url: QWEN_ORIGIN, sameSite: "Lax" },
      { name: "refresh_token", value: "r1", url: QWEN_ORIGIN, sameSite: "Lax" },
    ]);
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

  it("detects Aliyun WAF and Access Verification text", () => {
    expect(isQwenWafText('{"ret":["FAIL_SYS_USER_VALIDATE"]}')).toBe(true);
    expect(isQwenWafText("Access Verification — Drag to complete the puzzle")).toBe(true);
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
