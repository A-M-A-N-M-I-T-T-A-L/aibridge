import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import {
  longcatProvider,
  flattenTranscript,
  buildScaffold,
  LONGCAT_CHAT_URL,
  LONGCAT_HEADERS,
} from "../src/providers/longcat.js";
import type { AuthData, ChatMessage } from "../src/core/types.js";

/** Frames exactly as captured live 2026-10-26 (see research/providers/longcat.md §2). */
const frame = (event: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  `data:${JSON.stringify({
    id: null,
    chunkIdx: null,
    conversationId: "5786469f-fc7f-4152-a305-2791d2108573",
    messageId: 1,
    parentId: 0,
    object: "chat.completion.chunk",
    created: 0,
    model: "LongCat-2.5-Preview-Agent",
    choices: null,
    content: null,
    reasonContent: null,
    searchEnabled: false,
    reasonEnabled: false,
    title: null,
    reasonStatus: null,
    searchStatus: null,
    contentStatus: null,
    searchResults: null,
    tokenInfo: null,
    collectLocation: null,
    clarify: null,
    taskId: null,
    loadingStatus: false,
    event,
    events: null,
    chatType: "chat",
    querySensitive: false,
    delta: null,
    toolName: null,
    toolCallId: null,
    lastOne: false,
    sensitive: false,
    ...extra,
  })}`;

const APPLE_SSE = [
  frame({ eventId: "e1", type: "create", responseId: "resp_abc", timestamp: 1793025479000000 }),
  frame({ eventId: "e2", type: "content", content: "apple", status: "PROCESSING", timestamp: 1793025479481000 }),
  frame({ eventId: "e3", type: "content", content: "", status: "FINISHED", timestamp: 1793025479482000 }),
  frame(
    {
      eventId: "e4",
      type: "finish",
      finishType: "system",
      usage: { inputTokens: 450, outputTokens: 2, totalTokens: 452 },
      finalContentX: "apple",
      timestamp: 1793025479513000,
    },
    { lastOne: true },
  ),
  "",
].join("\n\n");

const THINKING_SSE = [
  frame({ eventId: "r1", type: "reason", content: "The user wants one word." }),
  frame({ eventId: "c1", type: "content", content: "Preamble run: " }),
  frame({ eventId: "c2", type: "content", content: "apple", status: "PROCESSING" }),
  frame(
    {
      eventId: "f1",
      type: "finish",
      finishType: "system",
      usage: { inputTokens: 30, outputTokens: 1, totalTokens: 31 },
      finalContentX: "apple",
    },
    { lastOne: true },
  ),
  "",
].join("\n\n");

let lastBody: Record<string, unknown> | null = null;

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  server.use(
    http.post(LONGCAT_CHAT_URL, async ({ request }) => {
      for (const [k, v] of Object.entries(LONGCAT_HEADERS)) {
        if (k === "cookie") continue;
        if (request.headers.get(k) !== v) {
          return new HttpResponse(`bad header ${k}: ${request.headers.get(k)}`, { status: 400 });
        }
      }
      lastBody = (await request.json()) as Record<string, unknown>;
      if (lastBody.agentId !== "1") return new HttpResponse("agentId", { status: 400 });
      if (lastBody.reasonEnabled !== 0 && lastBody.reasonEnabled !== 1) return new HttpResponse("reason", { status: 400 });
      if (lastBody.regenerate !== 0) return new HttpResponse("regenerate", { status: 400 });
      const scaffold = lastBody.messages as unknown[];
      if (!Array.isArray(scaffold) || scaffold.length !== 2) return new HttpResponse("scaffold", { status: 400 });
      if (JSON.stringify(scaffold) !== JSON.stringify(buildScaffold(lastBody.content as string))) {
        return new HttpResponse("scaffold shape", { status: 400 });
      }
      if (lastBody.reasonEnabled === 1) return new HttpResponse(THINKING_SSE, { headers: { "content-type": "text/event-stream" } });
      return new HttpResponse(APPLE_SSE, { headers: { "content-type": "text/event-stream" } });
    }),
  );
});
afterAll(() => server.close());

describe("longcat transcript folding", () => {
  it("flattens history into labelled sections", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "be terse" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "say apple" },
    ];
    expect(flattenTranscript(messages)).toBe(
      "[System]\nbe terse\n\n[User]\nhi\n\n[Assistant]\nhello\n\n[User]\nsay apple",
    );
  });

  it("builds the fixed 2-entry display scaffold", () => {
    const s = buildScaffold("hi") as Array<{ role: string; events: unknown[]; messageId: number; idType: string }>;
    expect(s).toHaveLength(2);
    expect(s[0].role).toBe("user");
    expect(s[0].messageId).toBe(1);
    expect(s[0].idType).toBe("custom");
    expect(s[0].events[0]).toEqual({ type: "userMsg", content: "hi", status: "FINISHED" });
    expect(s[1]).toMatchObject({ role: "assistant", events: [], chatStatus: "LOADING", messageId: 2, idType: "custom" });
  });
});

describe("longcat (msw)", () => {
  it("captures an anonymous session without any browser or network call", async () => {
    const auth = await longcatProvider.captureNoBrowser();
    expect(auth.provider).toBe("longcat");
    expect(auth.origin).toBe("https://longcat.chat");
    expect(auth.headers?.["x-requested-with"]).toBe("XMLHttpRequest");
    await expect(longcatProvider.validate(auth)).resolves.toBeUndefined();
  });

  it("streams the wire-format SSE and reports real usage", async () => {
    const auth = await longcatProvider.captureNoBrowser();
    const chunks = [];
    for await (const c of longcatProvider.chat(auth, [{ role: "user", content: "say the word apple" }], {})) {
      chunks.push(c);
    }
    const text = chunks.map((c) => c.content ?? "").join("");
    expect(text).toBe("apple");
    expect(lastBody?.content).toBe("[User]\nsay the word apple");
    expect(lastBody?.reasonEnabled).toBe(0);
    const usage = chunks.find((c) => c.usage)?.usage;
    expect(usage).toEqual({ prompt_tokens: 450, completion_tokens: 2, total_tokens: 452 });
  });

  it("thinking mode streams reason deltas and emits finalContentX once (held deltas can't retract)", async () => {
    const auth = await longcatProvider.captureNoBrowser();
    const chunks = [];
    for await (const c of longcatProvider.chat(
      auth,
      [{ role: "user", content: "say the word apple" }],
      { model: "longcat-thinking" },
    )) {
      chunks.push(c);
    }
    expect(lastBody?.reasonEnabled).toBe(1);
    expect(chunks.filter((c) => c.reasoning).map((c) => c.reasoning).join("")).toBe("The user wants one word.");
    // preamble run "Preamble run: " must NOT leak; single authoritative content
    expect(chunks.filter((c) => c.content && c.content !== "").map((c) => c.content)).toEqual(["apple"]);
  });

  it("retries with a fresh HTTP request when the first SSE response is empty", async () => {
    const auth = await longcatProvider.captureNoBrowser();
    let calls = 0;
    server.use(
      http.post(
        LONGCAT_CHAT_URL,
        () => {
          calls += 1;
          if (calls === 1) {
            return new HttpResponse("", { headers: { "content-type": "text/event-stream" } });
          }
          return new HttpResponse(APPLE_SSE, { headers: { "content-type": "text/event-stream" } });
        },
      ),
    );
    const chunks = [];
    for await (const c of longcatProvider.chat(auth, [{ role: "user", content: "say apple" }], {})) {
      chunks.push(c);
    }
    expect(calls).toBe(2);
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("apple");
  });

  it("raises a typed rate-limit error on body-code 429 inside HTTP 200", async () => {
    const auth = await longcatProvider.captureNoBrowser();
    // the limited URL returns the same JSON shape; exercise through the provider
    // by pointing the session origin at a stub — instead assert via direct parsing
    // semantics through a second msw handler bound to the real endpoint:
    server.use(
      http.post(LONGCAT_CHAT_URL, () =>
        HttpResponse.json({ code: 429, message: "操作太快啦，请稍后再试～", data: null }),
      ),
    );
    await expect(
      (async () => {
        for await (const _ of longcatProvider.chat(auth, [{ role: "user", content: "x" }], {})) void _;
      })(),
    ).rejects.toMatchObject({ status: 429, name: "ProviderRequestError" });
  });
});
