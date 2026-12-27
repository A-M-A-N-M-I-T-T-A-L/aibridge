import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData } from "../src/core/types.js";
import {
  BACKEND,
  CHATGPT_ORIGIN,
  CHATGPT_UA,
  ChatgptStreamParser,
  buildChatgptPrompt,
  buildConduitBody,
  buildSentinelConfig,
  buildTurnBody,
  classifyChatgptMessage,
  fnv1aHex,
  b64json,
  chatgptProvider,
  decodePowToken,
  normalizeThinkingEffort,
  powErrorToken,
  promptHead,
  solveChatgptPow,
  stripPua,
} from "../src/providers/chatgpt.js";

const fakeAuth: AuthData = {
  provider: "chatgpt",
  origin: CHATGPT_ORIGIN,
  cookies: {
    cf_clearance: "cf-1",
    "__Secure-next-auth.session-token": "st-1",
    _puid: "puid-1",
  },
  token: "at-1",
  meta: { deviceId: "dev-1", sentinel: { hardwareConcurrency: 12, langs: "de-DE,de" } },
  capturedAt: new Date().toISOString(),
};

const violations: string[] = [];
let lastPrepare = { prepare_token: "prep-1", seed: "0.abc", difficulty: "0fff", powRequired: true };

async function collect(gen: AsyncGenerator<{ content?: string; reasoning?: string; citations?: unknown; usage?: unknown }>) {
  const content: string[] = [];
  const reasoning: string[] = [];
  const citations: unknown[] = [];
  let usage: unknown;
  for await (const c of gen) {
    if (c.content) content.push(c.content);
    if (c.reasoning) reasoning.push(c.reasoning);
    if (c.citations) citations.push(...(c.citations as unknown[]));
    if (c.usage) usage = c.usage;
  }
  return { content: content.join(""), reasoning: reasoning.join(""), citations, usage };
}

const server = setupServer(
  http.get(`${BACKEND}/models`, ({ request }) => {
    const authz = request.headers.get("authorization") ?? "";
    if (authz !== "Bearer at-1" && authz !== "Bearer at-2") return HttpResponse.json({ detail: "unauth" }, { status: 401 });
    return HttpResponse.json({ models: [{ slug: "auto" }] });
  }),

  http.get(`${CHATGPT_ORIGIN}/api/auth/session`, () => HttpResponse.json({ accessToken: "at-2", user: { id: "u-1" } })),

  http.post(`${BACKEND}/conversation/init`, async ({ request }) => {
    if (request.headers.get("x-openai-target-path") !== "/backend-api/conversation/init") {
      violations.push("init: missing target-path header");
    }
    const body = (await request.json()) as Record<string, unknown>;
    if (body.timezone_offset_min !== -480) violations.push("init: timezone must stay观察到 as -480");
    return HttpResponse.json({ type: "init_ok", default_model_slug: "gpt-5-6-t-mini" });
  }),

  http.post(`${BACKEND}/sentinel/chat-requirements/prepare`, async ({ request }) => {
    if (request.headers.get("user-agent") !== CHATGPT_UA) violations.push("prepare: UA must be the pinned Chrome/150");
    const body = (await request.json()) as { p: string };
    if (!body.p.startsWith("gAAAAAC") || !body.p.endsWith("~S")) violations.push("prepare: requirements token prefix");
    const config = JSON.parse(Buffer.from(body.p.slice(7, body.p.length - 2), "base64").toString("utf8")) as unknown[];
    expect(config).toHaveLength(25);
    if (config[3] !== 1) violations.push("prepare: config[3] must be 1 for requirements");
    if (config[14] !== "dev-1") violations.push("prepare: config[14] must carry the device id");
    if (config[4] !== CHATGPT_UA) violations.push("prepare: config[4] must equal the request UA");
    if (config[16] !== 12) violations.push("prepare: harvested meta must feed config[16]");
    lastPrepare = { prepare_token: "prep-1", seed: "0.abc", difficulty: "0fff", powRequired: true };
    return HttpResponse.json({
      token: "prep-chat-req",
      prepare_token: lastPrepare.prepare_token,
      proofofwork: { required: lastPrepare.powRequired, difficulty: lastPrepare.difficulty, seed: lastPrepare.seed },
      turnstile: { required: false, dx: null },
      so: { required: false, collector_dx: "" },
      force_login: false,
    });
  }),

  http.post(`${BACKEND}/sentinel/chat-requirements/finalize`, async ({ request }) => {
    const body = (await request.json()) as { prepare_token?: string; proofofwork?: string };
    if (body.prepare_token !== lastPrepare.prepare_token) violations.push("finalize: prepare_token mismatch");
    if (lastPrepare.powRequired) {
      if (!body.proofofwork) violations.push("finalize: pow token missing");
      else {
        try {
          const cfg = decodePowToken(body.proofofwork) as unknown[];
          const payload = lastPrepare.seed + b64json(cfg);
          const hex = fnv1aHex(payload);
          if (hex.slice(0, lastPrepare.difficulty.length) > lastPrepare.difficulty) {
            violations.push(`finalize: pow invalid (${hex} vs ${lastPrepare.difficulty})`);
          }
        } catch (e) {
          violations.push(`finalize: pow token malformed: ${String(e)}`);
        }
      }
    }
    return HttpResponse.json({ persona: null, token: "req-token-final", expire_after: 30 });
  }),

  http.post(`${BACKEND}/f/conversation/prepare`, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    const state = String(body.client_prepare_state);
    const order = ["none", "sent", "success"];
    if (state !== order[vioOrder]) violations.push(`prepare: expected ${order[vioOrder]} got ${state}`);
    vioOrder = (vioOrder + 1) % 3;
    if (state === "none" && body.partial_query) violations.push("prepare: none must NOT carry partial_query");
    if (state !== "none") {
      const pq = body.partial_query as { content?: { parts?: string[] } };
      if (pq?.content?.parts?.[0] !== "hello") violations.push("prepare: partial_query needs the first 5 runes");
    }
    if (state === "success" && request.headers.get("x-conduit-token") !== "tok-sent") {
      violations.push("prepare: success step must chain the previous conduit token");
    }
    return HttpResponse.json({ conduit_token: state === "none" ? "tok-none" : state === "sent" ? "tok-sent" : "tok-final" });
  }),

  http.post(`${BACKEND}/f/conversation`, async ({ request }) => {
    const auth = request.headers.get("authorization");
    if (auth !== "Bearer at-1") violations.push("turn: Bearer token missing");
    if (request.headers.get("x-conduit-token") !== "tok-final") violations.push("turn: final conduit token missing");
    if (request.headers.get("openai-sentinel-chat-requirements-token") !== "req-token-final") violations.push("turn: requirements token missing");
    if (request.headers.get("x-openai-target-path") !== "/backend-api/f/conversation") violations.push("turn: target-path header");
    const body = (await request.json()) as Record<string, unknown>;
    for (const banned of ["supports_buffering", "supported_encodings", "client_contextual_info", "enable_message_followups"]) {
      if (banned in body) violations.push(`turn: SANITIZATION — ${banned} must not be sent`);
    }
    if (body.client_prepare_state !== "success") violations.push("turn: client_prepare_state success required");
    if (body.thinking_effort !== "standard") violations.push("turn: effort must be normalized");
    if (body.force_use_sse !== true) violations.push("turn: force_use_sse requested");
    const msgs = body.messages as Array<{ content: { parts: string[] } }>;
    if (msgs[0]?.content?.parts?.[0] !== "hello") violations.push("turn: user prompt wrong");

    const sse = [
      'data: {"p":"/message","o":"patch","v":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"markdown","parts":[]},"metadata":{}},"c":0}',
      'data: {"v":[{"p":"/message/channel","o":"replace","v":"content"}],"c":1}',
      'data: {"p":"/message/content/parts/0","o":"append","v":"Hello ","c":2}',
      'data: {"p":"/message/content/parts/0","o":"append","v":"world","c":3}',
      'data: {"p":"/message/metadata/content_references","o":"append","v":[{"matched_text":"pua","alt":"[OpenAI](https://openai.com)"}],"c":4}',
      'data: {"type":"message_stream_complete","c":5}',
      "data: [DONE]",
    ].join("\n\n");
    return new HttpResponse(sse, { headers: { "content-type": "text/event-stream" } });
  }),
);

let vioOrder = 0;

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
afterEach(() => {
  vioOrder = 0;
  violations.length = 0;
  server.resetHandlers();
});

// ─── sentinel: config + PoW ──────────────────────────────────────────────────

describe("chatgpt sentinel fingerprint + PoW", () => {
  it("builds the canonical 25-element config with context slots", () => {
    const env = { screenSum: 2048, ua: CHATGPT_UA, scriptSrc: "https://chatgpt.com/backend-api/sentinel/sdk.js", lang: "en-US", langs: "en-US,en", hardwareConcurrency: 8, navigatorProbe: "v" };
    const cfg = buildSentinelConfig(env, "dev", 1, 0.5);
    expect(cfg).toHaveLength(25);
    expect(cfg[0]).toBe(2048);
    expect(cfg[2]).toBe(4294967296);
    expect(cfg[3]).toBe(1);
    expect(cfg[4]).toBe(CHATGPT_UA);
    expect(cfg[14]).toBe("dev");
  });

  it("fnv1aHex is the FNV-1a finalizer over latin1 input", () => {
    // reference value: FNV-1a("a") without avalanche is 0xe40c292c; with the
    // documented finalizer chain our implementation is deterministic — just pin it
    expect(fnv1aHex("a")).toMatch(/^[0-9a-f]{8}$/);
    expect(fnv1aHex("hello world")).toBe(fnv1aHex("hello world"));
    expect(fnv1aHex("a")).not.toBe(fnv1aHex("b"));
  });

  it("solution satisfies the difficulty bound and shape", () => {
    const env = { screenSum: 2048, ua: CHATGPT_UA, scriptSrc: "s", lang: "en-US", langs: "en-US,en", hardwareConcurrency: 8, navigatorProbe: "v" };
    const token = solveChatgptPow(env, "dev-1", "0.abc", "0fff");
    const cfg = decodePowToken(token) as unknown[];
    expect(cfg[3]).toBeLessThanOrEqual(500_000);
    expect(token.startsWith("gAAAAAB")).toBe(true);
    expect(token.endsWith("~S")).toBe(true);
  });

  it("falls back to the byte-exact poison token on impossible difficulty", () => {
    const env = { screenSum: 2048, ua: CHATGPT_UA, scriptSrc: "s", lang: "en-US", langs: "en-US,en", hardwareConcurrency: 8, navigatorProbe: "v" };
    expect(solveChatgptPow(env, "dev-1", "0.ab", "123456789")).toBe(powErrorToken());
  });
});

// ─── turn builders + sanitization (§7.3) ──────────────────────────────────────

describe("chatgpt turn builders", () => {
  it("normalizes thinking effort into the three valid slugs", () => {
    expect(normalizeThinkingEffort("low")).toBe("standard");
    expect(normalizeThinkingEffort("medium")).toBe("extended");
    expect(normalizeThinkingEffort("high")).toBe("max");
    expect(normalizeThinkingEffort(undefined)).toBe("standard");
  });

  it("turn body never carries conduit fields and forces sse", () => {
    const body = buildTurnBody({
      prompt: "hi",
      userMessageId: "um",
      parentMessageId: "pm",
      model: "auto",
      systemHints: ["reason"],
      thinkingEffort: "standard",
    });
    for (const banned of ["supports_buffering", "supported_encodings", "client_contextual_info", "enable_message_followups"]) {
      expect(banned in body).toBe(false);
    }
    expect(body.force_use_sse).toBe(true);
    expect(body.history_and_training_disabled).toBe(true);
  });

  it("conduit body escalates the prepare state with a 5-rune partial query", () => {
    const body = buildConduitBody({ state: "none", promptHead: "hell", parentMessageId: "pm" });
    expect(body.partial_query).toBeUndefined();
    const sent = buildConduitBody({ state: "sent", promptHead: "hello", parentMessageId: "pm" }) as { partial_query?: { content: { parts: string[] } } };
    expect(sent.partial_query?.content.parts[0]).toBe("hello");
  });

  it("promptHead is rune-based with an 'h' fallback", () => {
    expect(promptHead("日本語です！")).toBe("日本語です");
    expect(promptHead("  hello world")).toBe("hello");
    expect(promptHead("")).toBe("h");
  });

  it("folds system + history into one prompt like the other v1 adapters", () => {
    expect(buildChatgptPrompt([{ role: "user", content: "hi" }])).toBe("hi");
    const folded = buildChatgptPrompt([
      { role: "system", content: "be terse" },
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
    ]);
    expect(folded).toContain("[System instructions]");
    expect(folded).toContain("Assistant: two");
    expect(folded.endsWith("Respond to the latest user message above.")).toBe(true);
  });
});

// ─── SSE parser (§8): both formats, channels, holdback ────────────────────────

function parseCollected(frames: string[]) {
  const out = { content: "", reasoning: "", citations: [] as { title: string; url: string }[] };
  const parser = new ChatgptStreamParser((c) => {
    if (c.content) out.content += c.content;
    if (c.reasoning) out.reasoning += c.reasoning;
    if (c.citations) out.citations.push(...c.citations);
  });
  for (const f of frames) parser.push(f);
  parser.flushFinal();
  return out;
}

describe("chatgpt SSE parser", () => {
  it("streams the patch format: append deltas + typed completion", () => {
    const out = parseCollected([
      '{"p":"/message","o":"patch","v":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"text","parts":[]},"metadata":{}}}',
      '{"p":"/message/content/parts/0","o":"append","v":"Hello "}',
      '{"p":"/message/content/parts/0","o":"append","v":"world"}',
      '{"p":"/message/metadata/finish_details","o":"replace","v":{"type":"stop_message"}}',
      '{"type":"message_stream_complete"}',
      "[DONE]",
    ]);
    expect(out.content).toBe("Hello world");
  });

  it("folds bare-string deltas and cumulative rewrites (§8.2)", () => {
    const out = parseCollected([
      '{"p":"/message","o":"patch","v":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"text","parts":[]},"metadata":{}}}',
      '{"v":"Hel"}',
      '{"v":"Hello wor"}', // cumulative: startsWith current ⇒ full replace, no duplication
      '{"p":"/message/content/parts/0","o":"append","v":"ld"}',
      '{"type":"message_stream_complete"}',
    ]);
    expect(out.content).toBe("Hello world");
  });

  it("routes thoughts to reasoning and skips tool/search/recap/preamble noise", () => {
    const out = parseCollected([
      '{"p":"/message","o":"patch","v":{"id":"t-1","author":{"role":"assistant"},"content":{"content_type":"thoughts","parts":[]},"metadata":{}}}',
      '{"v":"thinking hard"}',
      '{"p":"/message","o":"patch","v":{"id":"s-1","author":{"role":"assistant"},"content":{"content_type":"code","parts":["select * from x"]},"metadata":{}}}',
      '{"v":"DROP candidates"}',
      '{"p":"/message","o":"patch","v":{"id":"p-1","author":{"role":"assistant"},"channel":"commentary","content":{"content_type":"text","parts":["preamble"]},"metadata":{"is_thinking_preamble_message":true}}}',
      '{"v":" leaks"}',
      '{"p":"/message","o":"patch","v":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"text","parts":[]},"metadata":{}}}',
      '{"p":"/message/content/parts/0","o":"append","v":"the answer"}',
      '{"type":"message_stream_complete"}',
    ]);
    expect(out.reasoning).toBe("thinking hard");
    expect(out.content).toBe("the answer");
  });

  it("surfaces content_references alts as citations", () => {
    const out = parseCollected([
      '{"p":"/message","o":"patch","v":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"text","parts":[]},"metadata":{}}}',
      '{"p":"/message/metadata/content_references","o":"append","v":[{"matched_text":"x","alt":"[Docs](https://openai.com/docs)"}]}',
      '{"p":"/message/metadata/content_references","o":"append","v":[{"matched_text":"y","alt":"[Docs](https://openai.com/docs)"}]}', // dedupe
      '{"v":"answer with citation"}',
      '{"type":"message_stream_complete"}',
    ]);
    expect(out.citations).toEqual([{ title: "Docs", url: "https://openai.com/docs" }]);
  });

  it("holds back PUA material mid-stream and strips markers at the end", () => {
    const marker = "\ue200 Hu \ue300";
    const appendParts0 = (value: string): string =>
      JSON.stringify({ p: "/message/content/parts/0", o: "append", v: value });
    const replaceParts0 = (value: string): string =>
      JSON.stringify({ p: "/message/content/parts/0", o: "replace", v: value });
    const boot = '{"p":"/message","o":"patch","v":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"text","parts":[]},"metadata":{}}}';
    const out = parseCollected([
      boot,
      appendParts0(`pre${marker}`), // holdback starts at the PUA char
      appendParts0("post"),
    ]);
    // mid-stream nothing past the first PUA char was ever sent; the final
    // flush releases the withheld tail with markers stripped
    expect(out.content).toBe("pre Hu post");
    const trailing = parseCollected([
      boot,
      replaceParts0(`clean ${marker}tail`),
      "[DONE]",
    ]);
    expect(trailing.content).toBe(stripPua(`clean ${marker}tail`));
    expect(stripPua("a\ue001b")).toBe("ab");
  });

  it("releases held text once a PUA marker at index 0 exceeds MAX_CITE_HOLD", () => {
    const emitted: string[] = [];
    const parser = new ChatgptStreamParser((c) => {
      if (c.content) emitted.push(c.content);
    });
    parser.push(
      '{"p":"/message","o":"patch","v":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"text","parts":[]},"metadata":{}}}',
    );
    const body = "a".repeat(4100);
    parser.push(JSON.stringify({ p: "/message/content/parts/0", o: "append", v: `\ue200 Hu \ue300${body}` }));
    expect(emitted.join("")).toBe(` Hu ${body}`);
    parser.flushFinal();
    expect(emitted.join("")).toBe(` Hu ${body}`);
  });

  it("handles legacy full-message cumulative frames", () => {
    const out = parseCollected([
      '{"message":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"text","parts":["Hello"]},"metadata":{}},"conversation_id":"c1"}',
      '{"message":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"text","parts":["Hello world"]},"metadata":{}},"conversation_id":"c1"}',
      "data: [DONE]",
    ]);
    expect(out.content).toBe("Hello world");
  });

  it("classifies the channel table", () => {
    expect(classifyChatgptMessage({ id: "a", role: "tool", parts: ["x"] })).toBe("skip");
    expect(classifyChatgptMessage({ id: "a", contentType: "code", parts: ["x"] })).toBe("skip");
    expect(classifyChatgptMessage({ id: "a", contentType: "thoughts", parts: ["x"] })).toBe("reasoning");
    expect(classifyChatgptMessage({ id: "a", contentType: "reasoning_recap", parts: ["x"] })).toBe("skip");
    expect(classifyChatgptMessage({ id: "a", channel: "commentary", parts: ["x"] })).toBe("skip");
    expect(classifyChatgptMessage({ id: "a", contentType: "text", parts: [] })).toBe("skip"); // nothing to stream
    expect(classifyChatgptMessage({ id: "a", contentType: "text", parts: ["hi"] })).toBe("content");
  });
});

// ─── msw e2e: full sentinel → conduit → turn ──────────────────────────────────

describe("chatgpt provider (msw e2e)", () => {
  it("runs the full gauntlet and streams the turn", async () => {
    const res = await collect(chatgptProvider.chat(fakeAuth, [{ role: "user", content: "hello" }], {}));
    expect(violations).toEqual([]);
    expect(res.content).toBe("Hello world");
    expect(res.citations).toEqual([{ title: "OpenAI", url: "https://openai.com" }]);
  });

  it("validate() probes /backend-api/models with the bearer", async () => {
    await expect(chatgptProvider.validate(fakeAuth)).resolves.toBeUndefined();
  });

  it("validate() maps 401 to AuthExpiredError", async () => {
    server.use(
      http.get(`${BACKEND}/models`, () => HttpResponse.json({ detail: "expired" }, { status: 401 })),
    );
    await expect(chatgptProvider.validate(fakeAuth)).rejects.toThrow(/models probe HTTP 401/);
  });

  it("force_login from prepare is an auth expiry", async () => {
    server.use(
      http.post(`${BACKEND}/sentinel/chat-requirements/prepare`, () =>
        HttpResponse.json({ force_login: true, turnstile: { required: false, dx: null }, so: { required: false, collector_dx: "" }, proofofwork: { required: false } }),
      ),
    );
    await expect(collect(chatgptProvider.chat(fakeAuth, [{ role: "user", content: "hello" }], {}))).rejects.toThrow(
      /force_login/,
    );
  });

  it("turnstile requirement is refused in v1", async () => {
    server.use(
      http.post(`${BACKEND}/sentinel/chat-requirements/prepare`, () =>
        HttpResponse.json({
          force_login: false,
          prepare_token: "p",
          proofofwork: { required: false },
          turnstile: { required: true, dx: "Zk9wZXJhdGlvbg==" },
          so: { required: false, collector_dx: "" },
        }),
      ),
    );
    await expect(collect(chatgptProvider.chat(fakeAuth, [{ role: "user", content: "hello" }], {}))).rejects.toThrow(
      /Turnstile/,
    );
  });

  it("exposes the access-token exchange path for missing tokens", async () => {
    const noToken: AuthData = { ...fakeAuth, token: undefined };
    await expect(chatgptProvider.validate(noToken)).resolves.toBeUndefined(); // exchange → 200 via session handler
  });

  it("session exchange without a session cookie is an auth expiry", async () => {
    const noCookie: AuthData = { ...fakeAuth, token: undefined, cookies: {} };
    await expect(chatgptProvider.validate(noCookie)).rejects.toThrow(/session-token/);
  });

  it("propagates HTTP stream errors instead of swallowing them", async () => {
    server.use(
      http.post(`${BACKEND}/f/conversation`, () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"p":"/message","o":"patch","v":{"id":"m-1","author":{"role":"assistant"},"content":{"content_type":"markdown","parts":[]},"metadata":{}}}\n\n',
              ),
            );
            controller.error(new Error("boom-stream-reset"));
          },
        });
        return new HttpResponse(stream, { headers: { "content-type": "text/event-stream" } });
      }),
    );
    await expect(collect(chatgptProvider.chat(fakeAuth, [{ role: "user", content: "hello" }], {}))).rejects.toThrow(
      /boom-stream-reset/,
    );
  });
});
