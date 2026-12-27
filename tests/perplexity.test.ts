import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData, ChatChunk } from "../src/core/types.js";
import type { BrowserFetchOptions, BrowserFetchResult } from "../src/core/browser-http.js";
import {
  PERPLEXITY_ASK_URL,
  PERPLEXITY_DEFAULT_MODEL,
  PERPLEXITY_ORIGIN,
  PERPLEXITY_SESSION_URL,
  applyJsonPatch,
  buildPerplexityAskBody,
  buildPerplexityQueryStr,
  normalizePerplexityTier,
  parsePerplexityEvents,
  perplexityHasSession,
  perplexityHeaders,
  perplexityProvider,
  sseTextEvents,
  setPerplexityBrowserTransport,
  stripPerplexityCitations,
} from "../src/providers/perplexity.js";

const fakeAuth: AuthData = {
  provider: "perplexity",
  origin: PERPLEXITY_ORIGIN,
  cookies: {
    "__Secure-next-auth.session-token": "sess-test",
    "next-auth.csrf-token": "csrf-test",
    __cf_bm: "cf-bm",
  },
  headers: {},
  meta: { tier: "pro" },
  capturedAt: "",
};

/** Coherent composite SSE stream from research/providers/perplexity.md §6.5. */
const SSE_BODY = [
  "event: message",
  'data: {"backend_uuid":"6b1c6d2e-0000-4000-8000-000000000001","read_write_token":"rw-token","blocks":[{"intended_usage":"workflow_root","workflow_block":{"status":"WORKFLOW_EXECUTING_STEPS","steps":[{"items":[{"payload":{"text_payload":{"text":"","chunks":["Pong!"]}}}]}]}}],"text_completed":false,"final_sse_message":false}',
  "",
  "event: message",
  'data: {"blocks":[{"intended_usage":"pro_search_steps","plan_block":{"steps":[{"step_type":"SEARCH_WEB","search_web_content":{"queries":[{"query":"Berlin Wall fall 1989"}]}}]}}]}',
  "",
  "event: message",
  'data: {"blocks":[{"intended_usage":"web_results","web_result_block":{"progress":"IN_PROGRESS","web_results":[{"name":"Fall of the Berlin Wall - Wikipedia","url":"https://en.wikipedia.org/wiki/Fall_of_the_Berlin_Wall","snippet":"The Berlin Wall fell on 9 November 1989."}]}}]}',
  "",
  "event: message",
  'data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"IN_PROGRESS","chunks":["Pong!"],"chunk_starting_offset":0}}],"text_completed":false}',
  "",
  "event: message",
  'data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"DONE","chunks":["Pong!"],"chunk_starting_offset":0,"answer":"Pong!"}}],"display_model":"pplx_pro","text_completed":true,"final":true}',
  "",
  "event: message",
  'data: {"final":true,"text_completed":true}',
  "",
  "event: end_of_stream",
  "data: [DONE]",
  "",
  "",
].join("\n");

/** A stream that only answers through ask_text (the pinned markdown block). */
function sseAnswer(answerChunks: string[]): string {
  const lines: string[] = [];
  let answer = "";
  answerChunks.forEach((piece, i) => {
    answer += piece;
    lines.push(
      "event: message",
      `data: ${JSON.stringify({
        blocks: [
          {
            intended_usage: "ask_text",
            markdown_block: { progress: "IN_PROGRESS", chunks: [answer], chunk_starting_offset: i },
          },
        ],
        final_sse_message: false,
      })}`,
      "",
    );
  });
  lines.push(
    "event: message",
    `data: ${JSON.stringify({
      blocks: [
        {
          intended_usage: "ask_text",
          markdown_block: { progress: "DONE", chunks: [answer], chunk_starting_offset: 0, answer },
        },
      ],
      text_completed: true,
      final: true,
    })}`,
    "",
    "event: end_of_stream",
    "data: [DONE]",
    "",
    "",
  );
  return lines.join("\n");
}

let captured: { headers: Headers; body: Record<string, unknown> | null } | null = null;
let sessionResponse: Record<string, unknown> = { user: { id: "u-1", subscription_tier: "pro" } };
let askCalls = 0;
let warmups = 0;

const server = setupServer(
  http.get(PERPLEXITY_SESSION_URL, () => HttpResponse.json(sessionResponse)),
  http.get(/\/search\/new/, () => {
    warmups += 1;
    return HttpResponse.json({ ok: true });
  }),
  http.post(PERPLEXITY_ASK_URL, async ({ request }) => {
    askCalls += 1;
    captured = {
      headers: request.headers,
      body: (await request.json()) as Record<string, unknown>,
    };
    return new HttpResponse(SSE_BODY, { headers: { "content-type": "text/event-stream" } });
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  setPerplexityBrowserTransport(null);
  captured = null;
  sessionResponse = { user: { id: "u-1", subscription_tier: "pro" } };
  askCalls = 0;
  warmups = 0;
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

describe("perplexity helpers", () => {
  it("normalizes account tiers", () => {
    expect(normalizePerplexityTier(null)).toBe("unknown");
    expect(normalizePerplexityTier({ subscription_tier: "max" })).toBe("max");
    expect(normalizePerplexityTier({ payment_tier: "max" })).toBe("max");
    expect(normalizePerplexityTier({ subscription_tier: "pro" })).toBe("pro");
    expect(normalizePerplexityTier({ subscription_status: "active", payment_tier: "pro-1" })).toBe("pro");
    expect(normalizePerplexityTier({ subscription_status: "active", payment_tier: "free-1" })).toBe("free");
    expect(normalizePerplexityTier({ subscription_tier: "free" })).toBe("free");
    expect(normalizePerplexityTier({ subscription_status: "none" })).toBe("free");
    expect(normalizePerplexityTier({ foo: "bar" })).toBe("unknown");
  });

  it("checks the __Secure-next-auth cookie name strictly", () => {
    expect(perplexityHasSession(fakeAuth)).toBe(true);
    expect(
      perplexityHasSession({ ...fakeAuth, cookies: { "next-auth.session-token": "wrong-name" } }),
    ).toBe(false);
  });

  it("builds the query_str JSON blob from OpenAI messages", () => {
    const raw = buildPerplexityQueryStr([
      { role: "system", content: "be terse" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "what year?" },
    ]);
    expect(JSON.parse(raw)).toEqual({
      instructions: ["be terse"],
      history: [
        ["user", "hi"],
        ["assistant", "hello"],
      ],
      query: "what year?",
    });
  });

  it("builds the ask body with model_preference + schematized API flags", () => {
    const body = buildPerplexityAskBody({
      messages: [{ role: "user", content: "hello" }],
      model: "pplx_alpha",
      timezone: "Asia/Taipei",
      webSearch: false,
    });
    const params = body.params as Record<string, unknown>;
    expect(params.model_preference).toBe("pplx_alpha");
    expect(params.mode).toBe("research");
    expect(params.search_focus).toBe("internet");
    expect(params.use_schematized_api).toBe(true);
    expect(params.skip_search_enabled).toBe(true);
    expect(params.source).toBe("default");
    expect(params.sources).toEqual(["web"]);
    expect(params.timezone).toBe("Asia/Taipei");
    expect(typeof body.query_str).toBe("string");

    const copilot = buildPerplexityAskBody({ messages: [{ role: "user", content: "x" }], model: "pplx_pro" });
    expect((copilot.params as Record<string, unknown>).mode).toBe("copilot");
    expect((copilot.params as Record<string, unknown>).model_preference).toBe(PERPLEXITY_DEFAULT_MODEL);
    expect((copilot.params as Record<string, unknown>).skip_search_enabled).toBe(false);
  });

  it("strips numeric citation markers", () => {
    expect(stripPerplexityCitations("The wall fell in 1989[1][2]. Done[12].")).toBe("The wall fell in 1989. Done.");
    expect(stripPerplexityCitations("plain")).toBe("plain");
  });

  it("applies RFC 6902 add/replace/remove patches", () => {
    const doc = { a: 1, arr: ["x"], nested: { b: "old" } };
    const out = applyJsonPatch(doc, [
      { op: "replace", path: "/a", value: 2 },
      { op: "add", path: "/arr/1", value: "y" },
      { op: "remove", path: "/nested/b" },
      { op: "add", path: "/nested/c", value: true },
    ]) as Record<string, unknown>;
    expect(out).toEqual({ a: 2, arr: ["x", "y"], nested: { c: true } });
    expect(doc).toEqual({ a: 1, arr: ["x"], nested: { b: "old" } }); // not mutated
    expect(applyJsonPatch(doc, [{ op: "replace", path: "/", value: { root: true } }])).toEqual({ root: true });
    expect(applyJsonPatch(doc, [{ op: "replace", path: "/arr/-", value: "nope" }])).toEqual(doc);
    expect(applyJsonPatch(doc, [{ op: "add", path: "/arr/-", value: "z" }])).toMatchObject({ arr: ["x", "z"] });
  });

  it("parses SSE events (multiline framing tolerant)", () => {
    const evs = [...sseTextEvents("event: message\ndata: {\"a\":1}\n\nevent: end_of_stream\ndata: [DONE]\n\n")];
    expect(evs).toEqual([
      { data: '{"a":1}', event: "message" },
      { data: "[DONE]", event: "end_of_stream" },
    ]);
  });
});

describe("perplexity SSE parser", () => {
  it("streams workflow text, reasoning steps, citations and synthesized usage", async () => {
    const chunks = await collect(parsePerplexityEvents(sseTextEvents(SSE_BODY), 42));
    const content = chunks.map((c) => c.content ?? "").join("");
    expect(content).toBe("Pong!");
    expect(chunks.filter((c) => c.reasoning).map((c) => c.reasoning).join("")).toContain("Searching: Berlin Wall fall 1989");
    const citations = chunks.flatMap((c) => c.citations ?? []);
    expect(citations).toEqual([
      { title: "Fall of the Berlin Wall - Wikipedia", url: "https://en.wikipedia.org/wiki/Fall_of_the_Berlin_Wall" },
    ]);
    const usage = chunks.find((c) => c.usage)?.usage;
    expect(usage).toEqual({
      prompt_tokens: 42,
      completion_tokens: 5,
      total_tokens: 47,
    });
  });

  it("pins the first answer block (ask_text_0_markdown) and ignores the mirror", async () => {
    const wire = [
      "event: message",
      'data: {"blocks":[{"intended_usage":"ask_text_0_markdown","markdown_block":{"progress":"IN_PROGRESS","chunks":["Hel"],"chunk_starting_offset":0}}]}',
      "",
      "event: message",
      'data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"IN_PROGRESS","chunks":["MIRROR"],"chunk_starting_offset":0}}]}',
      "",
      "event: message",
      'data: {"blocks":[{"intended_usage":"ask_text_0_markdown","markdown_block":{"progress":"DONE","chunks":["Hello[1] world"],"chunk_starting_offset":0,"answer":"Hello[1] world"}}],"final":true}',
      "",
      "event: end_of_stream",
      "data: [DONE]",
      "",
    ].join("\n");
    const chunks = await collect(parsePerplexityEvents(sseTextEvents(wire)));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Hello world");
    expect(chunks.map((c) => c.content ?? "").join("")).not.toContain("MIRROR");
    expect(chunks.map((c) => c.content).filter(Boolean)).toEqual(["Hel", "lo world"]);
  });

  it("accumulates sparse markdown chunks by chunk_starting_offset", async () => {
    const wire = [
      "event: message",
      'data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"IN_PROGRESS","chunks":["Hello"],"chunk_starting_offset":0}}]}',
      "",
      "event: message",
      'data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"IN_PROGRESS","chunks":[" world"],"chunk_starting_offset":1}}]}',
      "",
      "event: message",
      'data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"DONE","chunks":["Hello"," world"],"chunk_starting_offset":0}}],"final":true}',
      "",
      "event: end_of_stream",
      "data: [DONE]",
      "",
    ].join("\n");
    const chunks = await collect(parsePerplexityEvents(sseTextEvents(wire)));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Hello world");
  });

  it("applies diff_block JSON patches to the live workflow_block", async () => {
    const wire = [
      "event: message",
      `data: ${JSON.stringify({
        blocks: [
          {
            intended_usage: "workflow_root",
            workflow_block: {
              status: "WORKFLOW_EXECUTING_STEPS",
              steps: [{ items: [{ payload: { text_payload: { text: "", chunks: ["Hi"] } } }] }],
            },
          },
        ],
      })}`,
      "",
      "event: message",
      `data: ${JSON.stringify({
        blocks: [
          {
            diff_block: {
              field: "workflow_block",
              patches: [{ op: "replace", path: "/steps/0/items/0/payload/text_payload/text", value: "Hi there" }],
            },
          },
        ],
      })}`,
      "",
      "event: message",
      `data: ${JSON.stringify({
        blocks: [{ diff_block: { field: "workflow_block", patches: [{ op: "replace", path: "/status", value: "WORKFLOW_COMPLETED" }] } }],
        final: true,
      })}`,
      "",
      "event: end_of_stream",
      "data: [DONE]",
      "",
    ].join("\n");
    const chunks = await collect(parsePerplexityEvents(sseTextEvents(wire)));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Hi there");
  });

  it("maps plan goals and READ_RESULTS steps into reasoning", async () => {
    const wire = [
      "event: message",
      `data: ${JSON.stringify({
        blocks: [
          {
            intended_usage: "pro_search_steps",
            plan_block: {
              steps: [
                { step_type: "READ_RESULTS", read_results_content: { urls: [{ url: "https://a.example" }, "https://b.example"] } },
              ],
            },
          },
        ],
      })}`,
      "",
      "event: message",
      `data: ${JSON.stringify({
        blocks: [{ intended_usage: "plan", plan_block: { goals: [{ description: "Find the date" }] } }],
      })}`,
      "",
      "event: message",
      `data: ${JSON.stringify({
        blocks: [{ intended_usage: "ask_text", markdown_block: { progress: "DONE", chunks: ["1989"], chunk_starting_offset: 0 } }],
        final: true,
      })}`,
      "",
      "event: end_of_stream",
      "data: [DONE]",
      "",
    ].join("\n");
    const chunks = await collect(parsePerplexityEvents(sseTextEvents(wire)));
    const reasoning = chunks.filter((c) => c.reasoning).map((c) => c.reasoning ?? "").join("");
    expect(reasoning).toContain("Reading: https://a.example");
    expect(reasoning).toContain("Reading: https://b.example");
    expect(reasoning).toContain("Plan: Find the date");
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("1989");
  });

  it("dedupes repeated web_results citations", async () => {
    const results = [{ name: "A", url: "https://a.example" }];
    const wire = [
      "event: message",
      `data: ${JSON.stringify({
        blocks: [
          { intended_usage: "web_results", web_result_block: { web_results: results } },
          { intended_usage: "web_results", web_result_block: { web_results: results } },
        ],
      })}`,
      "",
      "event: message",
      `data: ${JSON.stringify({
        blocks: [{ intended_usage: "ask_text", markdown_block: { progress: "DONE", chunks: ["ok"], chunk_starting_offset: 0 } }],
        final: true,
      })}`,
      "",
      "event: end_of_stream",
      "data: [DONE]",
      "",
    ].join("\n");
    const chunks = await collect(parsePerplexityEvents(sseTextEvents(wire)));
    expect(chunks.flatMap((c) => c.citations ?? [])).toEqual([{ title: "A", url: "https://a.example" }]);
  });

  it("handles legacy JSON-step text payloads", async () => {
    const legacy = JSON.stringify([
      { step_type: "SEARCH", content: "berlin wall" },
      {
        step_type: "FINAL",
        content: JSON.stringify({ answer: JSON.stringify({ answer: "1989[1]", web_results: [{ name: "W", url: "https://w.example" }] }) }),
      },
    ]);
    const wire = [
      "event: message",
      `data: ${JSON.stringify({ text: legacy, final: true })}`,
      "",
      "event: end_of_stream",
      "data: [DONE]",
      "",
    ].join("\n");
    const chunks = await collect(parsePerplexityEvents(sseTextEvents(wire)));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("1989");
    expect(chunks.filter((c) => c.reasoning).map((c) => c.reasoning ?? "").join("")).toContain("Searching: berlin wall");
    expect(chunks.flatMap((c) => c.citations ?? [])).toEqual([{ title: "W", url: "https://w.example" }]);
  });

  it("maps FREE_TIER_RATE_LIMITED to a 429 ProviderRequestError", async () => {
    const wire = [
      "event: message",
      'data: {"error_code":"FREE_TIER_RATE_LIMITED","experience":"upgrade","status":"failed","final_sse_message":true}',
      "",
      "event: end_of_stream",
      "data: [DONE]",
      "",
    ].join("\n");
    await expect(collect(parsePerplexityEvents(sseTextEvents(wire)))).rejects.toMatchObject({
      name: "ProviderRequestError",
      status: 429,
    });
  });

  it("maps failed status and event:error to ProviderRequestError", async () => {
    const failed = [
      "event: message",
      'data: {"status":"failed","text":"Error in processing query."}',
      "",
    ].join("\n");
    await expect(collect(parsePerplexityEvents(sseTextEvents(failed)))).rejects.toMatchObject({
      name: "ProviderRequestError",
      message: expect.stringContaining("Error in processing query."),
    });

    const errEv = ["event: error", 'data: {"message":"upstream boom"}', ""].join("\n");
    await expect(collect(parsePerplexityEvents(sseTextEvents(errEv)))).rejects.toMatchObject({
      name: "ProviderRequestError",
      message: expect.stringContaining("upstream boom"),
    });
  });

  it("rejects truncated streams, empty answers and rewrites of sent text", async () => {
    const truncated = [
      "event: message",
      'data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"DONE","chunks":["ok"],"chunk_starting_offset":0}}],"text_completed":false}',
      "",
    ].join("\n");
    await expect(collect(parsePerplexityEvents(sseTextEvents(truncated)))).rejects.toMatchObject({
      name: "ProviderRequestError",
      message: expect.stringContaining("before end_of_stream"),
    });

    const empty = ["event: end_of_stream", "data: [DONE]", ""].join("\n");
    await expect(collect(parsePerplexityEvents(sseTextEvents(empty)))).rejects.toMatchObject({
      name: "ProviderRequestError",
      message: expect.stringContaining("empty answer"),
    });

    const rewritten = [
      "event: message",
      'data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"IN_PROGRESS","chunks":["Hello world"],"chunk_starting_offset":0}}]}',
      "",
      "event: message",
      'data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"DONE","chunks":["Goodbye"],"chunk_starting_offset":0}}],"final":true}',
      "",
      "event: end_of_stream",
      "data: [DONE]",
      "",
    ].join("\n");
    await expect(collect(parsePerplexityEvents(sseTextEvents(rewritten)))).rejects.toMatchObject({
      name: "ProviderRequestError",
      message: expect.stringContaining("rewrote text"),
    });
  });
});

describe("perplexity provider (msw)", () => {
  it("validates via /api/auth/session user object", async () => {
    await expect(perplexityProvider.validate(fakeAuth)).resolves.toBeUndefined();
  });

  it("maps signed-out / 401 / 403 and missing cookie to AuthExpiredError", async () => {
    await expect(
      perplexityProvider.validate({ ...fakeAuth, cookies: { "next-auth.session-token": "wrong" } }),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });

    sessionResponse = {};
    await expect(perplexityProvider.validate(fakeAuth)).rejects.toMatchObject({ name: "AuthExpiredError" });

    server.use(http.get(PERPLEXITY_SESSION_URL, () => new HttpResponse("expired", { status: 401 })));
    await expect(perplexityProvider.validate(fakeAuth)).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("warms up /search/new, posts the ask body and streams the parsed answer", async () => {
    const chunks = await collect(
      perplexityProvider.chat(fakeAuth, [{ role: "user", content: "When did the Berlin Wall fall?" }], {}),
    );
    expect(warmups).toBe(1);
    expect(askCalls).toBe(1);
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Pong!");
    expect(chunks.flatMap((c) => c.citations ?? [])).toHaveLength(1);
    expect(captured!.headers.get("cookie")).toContain("__Secure-next-auth.session-token=sess-test");
    expect(captured!.headers.get("origin")).toBe(PERPLEXITY_ORIGIN);
    expect(captured!.headers.get("referer")).toBe(`${PERPLEXITY_ORIGIN}/`);
    const body = captured!.body!;
    expect(JSON.parse(String(body.query_str))).toEqual({ instructions: [], history: [], query: "When did the Berlin Wall fall?" });
    const params = body.params as Record<string, unknown>;
    expect(params.model_preference).toBe("pplx_pro");
    expect(params.search_focus).toBe("internet");
    expect(params.use_schematized_api).toBe(true);
    expect(params.mode).toBe("copilot");
  });

  it("forwards the requested model and webSearch flag", async () => {
    await collect(
      perplexityProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {
        model: "pplx_alpha",
        webSearch: false,
      }),
    );
    const params = captured!.body!.params as Record<string, unknown>;
    expect(params.model_preference).toBe("pplx_alpha");
    expect(params.mode).toBe("research");
    expect(params.skip_search_enabled).toBe(true);
  });

  it("still answers when warmup fails", async () => {
    server.use(http.get(/\/search\/new/, () => new HttpResponse("nope", { status: 500 })));
    const chunks = await collect(perplexityProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {}));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Pong!");
  });

  it("fails before any request when the session cookie is missing", async () => {
    warmups = 0;
    await expect(
      collect(
        perplexityProvider.chat(
          { ...fakeAuth, cookies: { "next-auth.csrf-token": "csrf" } },
          [{ role: "user", content: "hi" }],
          {},
        ),
      ),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });
    expect(warmups).toBe(0);
    expect(askCalls).toBe(0);
  });

  it("falls back to the browser transport on Cloudflare 403 HTML", async () => {
    server.use(
      http.post(
        PERPLEXITY_ASK_URL,
        () => new HttpResponse("<html>Just a moment...</html>", { status: 403, headers: { "content-type": "text/html" } }),
      ),
    );
    const calls: BrowserFetchOptions[] = [];
    setPerplexityBrowserTransport(
      fakeBrowser({ status: 200, contentType: "text/event-stream", text: SSE_BODY }, calls),
    );
    const chunks = await collect(perplexityProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {}));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Pong!");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.request.url).toBe(PERPLEXITY_ASK_URL);
    expect(calls[0]!.request.method).toBe("POST");
    expect(JSON.parse(calls[0]!.request.body ?? "{}")).toHaveProperty("query_str");
  });

  it("falls back to the browser transport on Cloudflare 403 HTML during validate", async () => {
    server.use(
      http.get(
        PERPLEXITY_SESSION_URL,
        () => new HttpResponse("<html>Just a moment...</html>", { status: 403, headers: { "content-type": "text/html" } }),
      ),
    );
    const calls: BrowserFetchOptions[] = [];
    setPerplexityBrowserTransport(
      fakeBrowser({ status: 200, contentType: "application/json", text: JSON.stringify({ user: { id: "u-cf" } }) }, calls),
    );
    await expect(perplexityProvider.validate(fakeAuth)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.request.url).toBe(PERPLEXITY_SESSION_URL);
    expect(calls[0]!.request.method).toBe("GET");

    setPerplexityBrowserTransport(
      fakeBrowser({ status: 200, contentType: "application/json", text: "{}" }),
    );
    await expect(perplexityProvider.validate(fakeAuth)).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("aborts browser fallback cleanly when opts.signal aborts", async () => {
    server.use(
      http.post(
        PERPLEXITY_ASK_URL,
        () => new HttpResponse("<html>Just a moment...</html>", { status: 403, headers: { "content-type": "text/html" } }),
      ),
    );
    const ac = new AbortController();
    setPerplexityBrowserTransport(async () => {
      await new Promise((r) => setTimeout(r, 500));
      return { status: 200, contentType: "text/event-stream", text: SSE_BODY };
    });
    setTimeout(() => ac.abort(new Error("pplx-aborted")), 15);
    await expect(
      collect(perplexityProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], { signal: ac.signal })),
    ).rejects.toThrow(/pplx-aborted/);
  });

  it("maps HTTP 401/429 and browser-transport failures to typed errors", async () => {
    server.use(http.post(PERPLEXITY_ASK_URL, () => new HttpResponse("expired", { status: 401 })));
    await expect(
      collect(perplexityProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });

    server.use(http.post(PERPLEXITY_ASK_URL, () => new HttpResponse("slow", { status: 429 })));
    await expect(
      collect(perplexityProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "ProviderRequestError" });

    server.use(
      http.post(
        PERPLEXITY_ASK_URL,
        () => new HttpResponse("<html>Just a moment...</html>", { status: 403, headers: { "content-type": "text/html" } }),
      ),
    );
    setPerplexityBrowserTransport(fakeBrowser({ status: 403, contentType: "text/html", text: "<html>cf</html>" }));
    await expect(
      collect(perplexityProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("captures the jar, user id and normalized tier; isLoggedIn checks /api/auth/session", async () => {
    const page = {
      url: () => "https://www.perplexity.ai/",
      goto: async () => undefined,
      evaluate: async (fn: () => unknown) => {
        const src = fn.toString();
        if (src.includes("document.cookie")) {
          return "__Secure-next-auth.session-token=page-sess; next-auth.csrf-token=page-csrf";
        }
        if (src.includes("Boolean(j?.user)")) return true;
        if (src.includes("auth/session")) {
          return { user: { id: "u-42", subscription_tier: "max" } };
        }
        return null;
      },
      waitForTimeout: async () => undefined,
    };
    await expect(perplexityProvider.isLoggedIn(page, null)).resolves.toBe(true);
    const auth = await perplexityProvider.capture(page, null);
    expect(auth.cookies).toMatchObject({
      "__Secure-next-auth.session-token": "page-sess",
      "next-auth.csrf-token": "page-csrf",
    });
    expect(auth.meta).toMatchObject({ userId: "u-42", tier: "max" });

    const signedOut = {
      ...page,
      evaluate: async (fn: () => unknown) => {
        if (fn.toString().includes("document.cookie")) return "";
        return {};
      },
    };
    await expect(perplexityProvider.isLoggedIn(signedOut, null)).resolves.toBe(false);
  });
});
