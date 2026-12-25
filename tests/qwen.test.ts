import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData } from "../src/core/types.js";
import { qwenProvider, foldHistory } from "../src/providers/qwen.js";
import { QWEN_ORIGIN } from "../src/providers/qwen.js";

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

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  server.use(
    http.post(`${QWEN_ORIGIN}/api/v2/chats/new`, () =>
      HttpResponse.json({ success: true, data: { id: "chat-1" } }),
    ),
    http.post(`${QWEN_ORIGIN}/api/v2/chat/completions`, async ({ request }) => {
      const url = new URL(request.url);
      if (url.searchParams.get("chat_id") !== "chat-1") {
        return new HttpResponse("missing chat_id", { status: 500 });
      }
      const ct = request.headers.get("version");
      if (ct !== "0.2.91") return new HttpResponse("bad version header", { status: 400 });
      const body = (await request.json().catch(() => ({}))) as { model?: string };
      if (body.model === "waf-test") {
        return HttpResponse.json({
          ret: ["FAIL_SYS_USER_VALIDATE", "RGV587_ERROR::SM::blocked"],
          data: {},
        });
      }
      return new HttpResponse(QWEN_SSE, {
        headers: { "content-type": "text/event-stream" },
      });
    }),
    http.post(`${QWEN_ORIGIN}/api/v2/chat/completionsRatelimited`, () =>
      HttpResponse.json(
        { success: false, data: { code: "RateLimited", num: 7 } },
        { status: 200 },
      ),
    ),
    http.get(`${QWEN_ORIGIN}/api/v1/auths/`, ({ request }) => {
      if ((request.headers.get("authorization") ?? "").includes("bad.jwt.token")) {
        return HttpResponse.json({ success: false, data: { code: "Unauthorized" } });
      }
      return HttpResponse.json({ email: "me@x.com" });
    }),
  );
});
afterAll(() => server.close());

describe("qwen provider (msw e2e)", () => {
  it("streams content + reasoning from live-format SSE", async () => {
    const auth = { ...fakeQwenAuth };
    const res = await collect(
      qwenProvider.chat(auth, [{ role: "user", content: "hi" }], { model: "qwen3.8-max" }),
    );
    expect(res.content).toBe("Hello, world!");
    expect(res.reasoning).toContain("First thought");
    expect(res.reasoning.join("")).toContain("Second thought");
  });

  it("validates sessions via /api/v1/auths/", async () => {
    await expect(qwenProvider.validate(fakeQwenAuth)).resolves.toBeUndefined();
  });

  it("rejects an auths envelope that says the session is unauthorized", async () => {
    await expect(qwenProvider.validate({ ...fakeQwenAuth, token: "bad.jwt.token" })).rejects.toThrow(/Unauthorized/);
  });

  it("surfaces an HTTP 200 WAF JSON rejection instead of an empty stream", async () => {
    await expect(
      collect(qwenProvider.chat(fakeQwenAuth, [{ role: "user", content: "hi" }], { model: "waf-test" })),
    ).rejects.toThrow(/FAIL_SYS_USER_VALIDATE/);
  });
});

describe("qwen history folding", () => {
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
});
