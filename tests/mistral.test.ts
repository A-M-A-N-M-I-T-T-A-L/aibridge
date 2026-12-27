import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData, ChatChunk, ChatMessage } from "../src/core/types.js";
import type { BrowserFetchOptions, BrowserFetchResult } from "../src/core/browser-http.js";
import {
  MISTRAL_CHAT_URL,
  MISTRAL_DEFAULT_MODEL,
  MISTRAL_ORIGIN,
  MISTRAL_TRPC_URL,
  MISTRAL_WORK_URL,
  applyMistralPatchFrame,
  buildMistralChatBody,
  buildMistralPrompt,
  mistralCsrfToken,
  mistralFramesFromResponse,
  mistralFramesFromText,
  mistralHasSession,
  mistralHeaders,
  mistralProvider,
  parseMistralFrameLine,
  setMistralBrowserTransport,
} from "../src/providers/mistral.js";

const fakeAuth: AuthData = {
  provider: "mistral",
  origin: MISTRAL_ORIGIN,
  cookies: {
    csrftoken: "csrf-test",
    ory_session_abc: "sess-test",
    cf_clearance: "cf-test",
  },
  headers: {},
  capturedAt: "",
};

const frame = (obj: unknown): string => {
  const raw = JSON.stringify(obj);
  return `${raw.length}:${raw}\n`;
};

/** Captured chat.mistral.ai `/api/chat` framing (newline-delimited length-prefixed JSON). */
const SSE_BODY =
  frame({ json: { type: "bootstrap", chat: { id: "chat-1", title: "New chat" } } }) +
  frame({
    json: {
      type: "message",
      messageId: "m1",
      patches: [{ op: "replace", path: "/", value: { role: "assistant", content: "", contentChunks: null } }],
    },
  }) +
  frame({
    json: {
      type: "message",
      messageId: "m1",
      patches: [
        {
          op: "replace",
          path: "/contentChunks",
          value: [{ type: "text", text: "The", _context: { type: "reasoning" } }],
        },
      ],
    },
  }) +
  frame({
    json: {
      type: "message",
      messageId: "m1",
      patches: [
        { op: "append", path: "/contentChunks/0/text", value: " user wants pong." },
        { op: "add", path: "/contentChunks/1", value: { type: "text", text: "pong" } },
      ],
    },
  }) +
  frame({
    json: {
      type: "message",
      messageId: "m1",
      patches: [{ op: "replace", path: "/generationStatus", value: "success" }],
    },
  }) +
  "8:null\n";

let captured: { url: string; headers: Headers; body: Record<string, unknown> | null } | null = null;
let trpcCalls = 0;

const server = setupServer(
  http.get(/\/api\/trpc\/version\.current/, () => {
    trpcCalls += 1;
    return HttpResponse.json([{ result: { data: { json: { version: "1.0.0" } } } }]);
  }),
  http.post(MISTRAL_CHAT_URL, async ({ request }) => {
    captured = {
      url: request.url,
      headers: request.headers,
      body: (await request.json()) as Record<string, unknown>,
    };
    return new HttpResponse(SSE_BODY, { headers: { "content-type": "text/event-stream" } });
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  setMistralBrowserTransport(null);
  captured = null;
  trpcCalls = 0;
});
afterAll(() => server.close());

async function collect(gen: AsyncGenerator<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

function fakeBrowser(
  result: BrowserFetchResult,
  calls: BrowserFetchOptions[] = [],
): (opts: BrowserFetchOptions) => Promise<BrowserFetchResult> {
  return async (opts) => {
    calls.push(opts);
    return result;
  };
}

describe("mistral helpers", () => {
  it("reads csrf token and session state from the cookie jar", () => {
    expect(mistralCsrfToken(fakeAuth)).toBe("csrf-test");
    expect(mistralCsrfToken({ ...fakeAuth, cookies: { csrf_token_1a2b: "alt" } })).toBe("alt");
    expect(mistralCsrfToken({ ...fakeAuth, cookies: {} })).toBe("");
    expect(mistralHasSession(fakeAuth)).toBe(true);
    expect(mistralHasSession({ ...fakeAuth, cookies: { csrftoken: "x" } })).toBe(false);
  });

  it("builds browser headers with x-csrftoken, origin and referer", () => {
    const h = mistralHeaders(fakeAuth, { "content-type": "application/json" });
    expect(h.origin).toBe(MISTRAL_ORIGIN);
    expect(h.referer).toBe(MISTRAL_WORK_URL);
    expect(h["x-csrftoken"]).toBe("csrf-test");
    expect(h["content-type"]).toBe("application/json");
  });

  it("flattens single- and multi-turn prompts", () => {
    expect(buildMistralPrompt([{ role: "user", content: "hi" }])).toBe("hi");
    expect(
      buildMistralPrompt([
        { role: "system", content: "be terse" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "bye" },
      ]),
    ).toBe("[System]\nbe terse\n\n[User]\nhi\n\n[Assistant]\nhello\n\n[User]\nbye");
  });

  it("builds the captured /api/chat body", () => {
    const body = buildMistralChatBody({
      messages: [{ role: "user", content: "hi" }] as ChatMessage[],
      model: "mistral-mini-5-0-2",
      stableAnonymousIdentifier: "anon-1",
      userTimezone: "Europe/Paris",
      currentDate: "2026-12-26",
    });
    expect(body).toEqual({
      content: [{ type: "text", text: "hi" }],
      mode: "create",
      productType: "work",
      model: "mistral-mini-5-0-2",
      stableAnonymousIdentifier: "anon-1",
      features: [],
      incognito: true,
      files: [],
      clientPromptData: { currentDate: "2026-12-26", userTimezone: "Europe/Paris" },
      disabledFeatures: [],
    });
  });

  it("parses length-prefixed JSON frames and rejects junk lines", () => {
    expect(parseMistralFrameLine('15:{"type":"a"}')).toEqual({ type: "a" });
    expect(parseMistralFrameLine("8:null")).toBeNull();
    expect(parseMistralFrameLine("not-a-frame")).toBeUndefined();
    expect(parseMistralFrameLine("")).toBeUndefined();
    expect([...mistralFramesFromText('11:{"type":"a"}\n8:null\n')]).toEqual([{ type: "a" }, null]);
  });

  it("applies contentChunks patches: reasoning vs content, text append, generationStatus", () => {
    const state = {
      chunkChannel: new Map<number, "content" | "reasoning">(),
      chunkText: new Map<number, string>(),
      contentText: "",
      terminal: false,
    };
    const out: ChatChunk[] = [];
    out.push(
      ...applyMistralPatchFrame(state, [
        {
          op: "replace",
          path: "/",
          value: { role: "assistant", content: "", contentChunks: null },
        },
        {
          op: "replace",
          path: "/contentChunks",
          value: [{ type: "text", text: "The", _context: { type: "reasoning" } }],
        },
      ]),
    );
    expect(out).toEqual([{ reasoning: "The" }]);

    out.push(
      ...applyMistralPatchFrame(state, [
        { op: "append", path: "/contentChunks/0/text", value: " plan." },
        { op: "add", path: "/contentChunks/1", value: { type: "text", text: "Hi" } },
      ]),
    );
    expect(out.slice(1)).toEqual([{ reasoning: " plan." }, { content: "Hi" }]);

    // replace with the same snapshot text is a no-op; appended suffix streams.
    out.push(
      ...applyMistralPatchFrame(state, [
        { op: "replace", path: "/contentChunks/1/text", value: "Hi" },
        { op: "append", path: "/contentChunks/1/text", value: " there" },
      ]),
    );
    expect(out.slice(3)).toEqual([{ content: " there" }]);

    out.push(
      ...applyMistralPatchFrame(state, [
        { op: "replace", path: "/contentChunks/1/_context/endTime", value: 123 },
        { op: "replace", path: "/generationStatus", value: "success" },
      ]),
    );
    expect(out).toHaveLength(4);
    expect(state.terminal).toBe(true);

    // Root replace resets chunks so old channel assignments do not leak.
    out.push(
      ...applyMistralPatchFrame(state, [
        { op: "replace", path: "/", value: { role: "assistant", contentChunks: null } },
        { op: "add", path: "/contentChunks/0", value: { type: "text", text: "fresh" } },
      ]),
    );
    expect(out.at(-1)).toEqual({ content: "fresh" });

    // Plain /content fallback
    const out2: ChatChunk[] = [];
    out2.push(...applyMistralPatchFrame(state, [{ op: "replace", path: "/content", value: "ab" }]));
    out2.push(...applyMistralPatchFrame(state, [{ op: "replace", path: "/content", value: "abc" }]));
    out2.push(...applyMistralPatchFrame(state, [{ op: "append", path: "/content", value: "d" }]));
    expect(out2).toEqual([{ content: "ab" }, { content: "c" }, { content: "d" }]);
  });
});

describe("mistral provider (msw)", () => {
  it("validates via tRPC version.current with the session cookie", async () => {
    await expect(mistralProvider.validate(fakeAuth)).resolves.toBeUndefined();
    expect(trpcCalls).toBe(1);
  });

  it("rejects missing csrf/session cookies before any request", async () => {
    await expect(mistralProvider.validate({ ...fakeAuth, cookies: {} })).rejects.toMatchObject({
      name: "AuthExpiredError",
    });
    await expect(
      mistralProvider.validate({ ...fakeAuth, cookies: { csrftoken: "x" } }),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });
    expect(trpcCalls).toBe(0);
  });

  it("maps HTTP 401 on validate to AuthExpiredError", async () => {
    server.use(http.get(/\/api\/trpc\/version\.current/, () => new HttpResponse("expired", { status: 401 })));
    await expect(mistralProvider.validate(fakeAuth)).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("falls back to the browser transport when Node fetch hits a Cloudflare 403 HTML", async () => {
    server.use(
      http.get(
        /\/api\/trpc\/version\.current/,
        () => new HttpResponse("<html>Just a moment...</html>", { status: 403, headers: { "content-type": "text/html" } }),
      ),
    );
    const calls: BrowserFetchOptions[] = [];
    setMistralBrowserTransport(
      fakeBrowser({ status: 200, contentType: "application/json", text: "[{}]" }, calls),
    );
    await expect(mistralProvider.validate(fakeAuth)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.origin).toBe(MISTRAL_ORIGIN);
    expect(calls[0]!.cookies).toEqual(fakeAuth.cookies);
    expect(calls[0]!.request.url).toContain(`${MISTRAL_TRPC_URL}/version.current`);
    expect(calls[0]!.request.headers?.["x-csrftoken"]).toBe("csrf-test");
  });

  it("maps browser-transport 403 on validate to AuthExpiredError", async () => {
    server.use(
      http.get(
        /\/api\/trpc\/version\.current/,
        () => new HttpResponse("<html>Just a moment...</html>", { status: 403, headers: { "content-type": "text/html" } }),
      ),
    );
    setMistralBrowserTransport(fakeBrowser({ status: 403, contentType: "text/html", text: "<html>cf</html>" }));
    await expect(mistralProvider.validate(fakeAuth)).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("streams content + reasoning deltas from /api/chat and sends the captured body", async () => {
    const chunks = await collect(
      mistralProvider.chat(fakeAuth, [{ role: "user", content: "say pong" }], {}),
    );
    expect(chunks.filter((c) => c.reasoning).map((c) => c.reasoning).join("")).toBe("The user wants pong.");
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("pong");
    expect(captured).not.toBeNull();
    expect(captured!.headers.get("x-csrftoken")).toBe("csrf-test");
    expect(captured!.headers.get("cookie")).toContain("ory_session_abc=sess-test");
    expect(captured!.headers.get("referer")).toBe(MISTRAL_WORK_URL);
    expect(captured!.body).toMatchObject({
      content: [{ type: "text", text: "say pong" }],
      mode: "create",
      productType: "work",
      model: MISTRAL_DEFAULT_MODEL,
      incognito: true,
    });
  });

  it("honors the selected model and folds history into one prompt", async () => {
    await collect(
      mistralProvider.chat(
        fakeAuth,
        [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
          { role: "user", content: "bye" },
        ],
        { model: "mistral-mini-5-0-2" },
      ),
    );
    expect(captured!.body?.model).toBe("mistral-mini-5-0-2");
    expect(captured!.body?.content).toEqual([
      { type: "text", text: "[User]\nhi\n\n[Assistant]\nhello\n\n[User]\nbye" },
    ]);
  });

  it("falls back to the browser transport on Cloudflare 403 for /api/chat", async () => {
    server.use(
      http.post(
        MISTRAL_CHAT_URL,
        () => new HttpResponse("<html>Just a moment...</html>", { status: 403, headers: { "content-type": "text/html" } }),
      ),
    );
    const calls: BrowserFetchOptions[] = [];
    setMistralBrowserTransport(
      fakeBrowser({ status: 200, contentType: "text/event-stream", text: SSE_BODY }, calls),
    );
    const chunks = await collect(mistralProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {}));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("pong");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.request.url).toBe(MISTRAL_CHAT_URL);
    expect(calls[0]!.request.method).toBe("POST");
    expect(JSON.parse(calls[0]!.request.body ?? "{}")).toMatchObject({ mode: "create", productType: "work" });
  });

  it("throws ProviderRequestError for rate_limit frames", async () => {
    const wire = frame({ category: "rate_limit", message: "slow down" });
    server.use(
      http.post(MISTRAL_CHAT_URL, () => new HttpResponse(wire, { headers: { "content-type": "text/event-stream" } })),
    );
    await expect(
      collect(mistralProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "ProviderRequestError" });
  });

  it("throws ProviderRequestError for error frames and generationStatus=error", async () => {
    server.use(
      http.post(
        MISTRAL_CHAT_URL,
        () => new HttpResponse(frame({ error: "model overloaded" }), { headers: { "content-type": "text/event-stream" } }),
      ),
    );
    await expect(
      collect(mistralProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "ProviderRequestError", message: expect.stringContaining("model overloaded") });

    server.use(
      http.post(
        MISTRAL_CHAT_URL,
        () =>
          new HttpResponse(
            frame({
              json: {
                type: "message",
                patches: [{ op: "replace", path: "/generationStatus", value: "error" }],
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      ),
    );
    await expect(
      collect(mistralProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "ProviderRequestError" });
  });

  it("maps HTTP 401 and 429 responses to typed errors", async () => {
    server.use(http.post(MISTRAL_CHAT_URL, () => new HttpResponse("expired", { status: 401 })));
    await expect(
      collect(mistralProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });

    server.use(http.post(MISTRAL_CHAT_URL, () => new HttpResponse("slow down", { status: 429 })));
    await expect(
      collect(mistralProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "ProviderRequestError" });
  });

  it("captures the jar and confirms isLoggedIn through the page", async () => {
    const page = {
      url: () => "https://chat.mistral.ai/work",
      goto: async () => undefined,
      evaluate: async (fn: () => unknown) => {
        const src = fn.toString();
        if (src.includes("document.cookie")) return "csrftoken=page-csrf; ory_session_x=page-sess";
        if (src.includes("fetch(")) return true;
        return null;
      },
      waitForTimeout: async () => undefined,
    };
    await expect(mistralProvider.isLoggedIn(page, null)).resolves.toBe(true);
    const auth = await mistralProvider.capture(page, null);
    expect(auth.cookies).toMatchObject({ csrftoken: "page-csrf", ory_session_x: "page-sess" });
  });

  it("cancels the response reader when exiting mistralFramesFromResponse early", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode(frame({ json: { type: "bootstrap" } })));
        controller.enqueue(enc.encode("8:null\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const resp = new Response(stream, { headers: { "content-type": "text/event-stream" } });
    for await (const _ of mistralFramesFromResponse(resp)) {
      break;
    }
    expect(cancelled).toBe(true);
  });
});
