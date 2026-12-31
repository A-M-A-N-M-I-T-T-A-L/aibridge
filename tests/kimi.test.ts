import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import {
  kimiProvider,
  detectTokenType,
  normalizeRefreshToken,
  generateCookie,
  fakeLegacyHeaders,
  messagesPrepare,
  wrapUrlsToTags,
  connectPrepare,
  encodeConnectFrame,
  kimiJwtPayload,
  kimiPhase,
  extractKimiDelta,
  splitTokenPool,
  isRotatable,
  clearKimiTokenCache,
  KIMI_LEGACY_ORIGIN,
  KIMI_CONNECT_URL,
} from "../src/providers/kimi.js";
import type { AuthData, ChatChunk, ChatMessage } from "../src/core/types.js";
import type { ConnectMessage } from "../src/providers/kimi.js";
import { AuthExpiredError, ProviderRequestError } from "../src/core/errors.js";

const REFRESH = ["eyJhbGciOiJub25lIn0", Buffer.from(JSON.stringify({ app_id: "kimi", typ: "refresh" })).toString("base64url"), "r"].join(".");
const ACCESS = "access-token-1";
const CONV = "c0123456789abcdefghij"; // 20 chars
let deletes = 0;

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const KIMI_JWT = `eyJhbGciOiJIUzI1NiJ9.${b64url({ app_id: "kimi", typ: "access", sub: "u1", device_id: "d1", ssid: "s1" })}.sig`;

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  server.use(
    // --- legacy REST ---
    http.get(`${KIMI_LEGACY_ORIGIN}/api/auth/token/refresh`, ({ request }) => {
      if (request.headers.get("authorization") !== `Bearer ${REFRESH}`) {
        return HttpResponse.json({ error_type: "auth.token.invalid", message: "bad token" }, { status: 401 });
      }
      return HttpResponse.json({ access_token: ACCESS, refresh_token: REFRESH });
    }),
    http.get(`${KIMI_LEGACY_ORIGIN}/api/user`, ({ request }) => {
      if (request.headers.get("authorization") !== `Bearer ${ACCESS}`) {
        return HttpResponse.json({ error_type: "auth.token.invalid" }, { status: 401 });
      }
      return HttpResponse.json({ id: "uid42" });
    }),
    http.post(`${KIMI_LEGACY_ORIGIN}/api/chat`, async () => HttpResponse.json({ id: CONV })),
    http.post(`${KIMI_LEGACY_ORIGIN}/api/chat/:conv/completion/stream`, async ({ request }) => {
      if (request.headers.get("authorization") !== `Bearer ${ACCESS}`) {
        return HttpResponse.json({ error_type: "auth.token.invalid" }, { status: 401 });
      }
      if (request.headers.get("x-traffic-id") !== "uid42") return new HttpResponse("traffic", { status: 400 });
      const cookie = request.headers.get("cookie") ?? "";
      if (!cookie.startsWith("Hm_lvt_")) return new HttpResponse("cookie", { status: 400 });
      const body = (await request.json()) as {
        kimiplus_id?: string;
        messages?: { role: string; content: string }[];
        refs?: unknown[];
        use_math?: boolean;
        use_research?: boolean;
        use_search?: boolean;
        extend?: { sidebar?: boolean };
      };
      expect(body.kimiplus_id).toBe("kimi");
      expect(body.refs).toEqual([]);
      expect(body.extend?.sidebar).toBe(true);
      expect(body.messages).toHaveLength(1);
      expect(body.messages?.[0].role).toBe("user");
      expect(body.messages?.[0].content).toContain("user:hi\n");
      expect(body.messages?.[0].content).toContain("system:Focus on the user's latest message\n");
      const sse =
        `data: {"event":"req","id":"cmpl-abc123x"}\n\n` +
        `data: {"event":"cmpl","text":"你好"}\n\n` +
        `data: {"event":"search_plus","msg":{"type":"get_res","title":"Example","url":"https://example.com/a"}}\n\n` +
        `data: {"event":"cmpl","text":"！"}` +
        `\n\n` +
        `data: {"event":"all_done"}\n\n`;
      return new HttpResponse(sse, { headers: { "content-type": "text/event-stream" } });
    }),
    http.delete(`${KIMI_LEGACY_ORIGIN}/api/chat/:conv`, () => {
      deletes += 1;
      return HttpResponse.json({});
    }),
    // --- camouflage catch-alls (verified sponsor-style calls) ---
    http.post(/\/api\/(suggestion|user\/usage|kimiplus\/history|kimiplus\/search|chat\/list|chat\/[^/]+\/pre-n2s|chat\/[^/]+\/token_size)$/, () => HttpResponse.json({})),
    http.get(/\/api\/(user|chat_1m\/user\/status|kimi_mv\/user\/status)$/, () => HttpResponse.json({})),
    // --- Connect RPC ---
    http.post(KIMI_CONNECT_URL, async ({ request }) => {
      const authz = request.headers.get("authorization");
      if (authz !== `Bearer ${KIMI_JWT}`) return new HttpResponse("bad auth", { status: 401 });
      if (request.headers.get("content-type") !== "application/connect+json") {
        return new HttpResponse("bad ct", { status: 400 });
      }
      if (request.headers.get("connect-protocol-version") !== "1") return new HttpResponse("proto", { status: 400 });
      if (request.headers.get("x-traffic-id") !== "u1") return new HttpResponse("traffic", { status: 400 });
      if (request.headers.get("x-msh-device-id") !== "d1") return new HttpResponse("device", { status: 400 });
      expect(request.headers.get("accept-language")).toBe("en-US,en;q=0.9");
      expect(request.headers.get("x-language")).toBe("en-US");
      expect(request.headers.get("r-timezone")).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
      const bytes = new Uint8Array(await request.arrayBuffer());
      const len = bytes[1] << 24 | bytes[2] << 16 | bytes[3] << 8 | bytes[4];
      const reqFrame = JSON.parse(new TextDecoder().decode(bytes.slice(5, 5 + len))) as {
        scenario?: string;
        options?: { thinking?: boolean };
        message?: { blocks?: { text?: { content?: string } }[] };
      };
      expect(reqFrame.scenario).toBe("SCENARIO_K2");
      expect(reqFrame.options?.thinking).toBe(false);
      expect(reqFrame.message?.blocks?.[0]?.text?.content).toBe("hi");
      const frames = [
        { op: "set", chat: { id: "c1", name: "Hi" }, message: { id: "m0", role: "assistant", status: "in-progress" } },
        { op: "append", block: { id: "b1", text: { content: "hello" } } },
        { op: "append", block: { id: "b1", text: { content: " world" } } },
        { done: {} },
      ];
      const out = Buffer.concat(frames.map((f) => Buffer.from(encodeConnectFrame(f))));
      return new HttpResponse(out, { headers: { "content-type": "application/connect+json" } });
    }),
  );
});
afterAll(() => server.close());

const legacyAuth = (): AuthData => ({ provider: "kimi", origin: KIMI_LEGACY_ORIGIN, cookies: {}, token: REFRESH, capturedAt: "" });
const jwtAuth = (): AuthData => ({
  provider: "kimi",
  origin: "https://www.kimi.com",
  cookies: {},
  token: KIMI_JWT,
  capturedAt: "",
});

async function collect(gen: AsyncGenerator<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

/** Concatenate Connect frames into a binary response body (module-level helper). */
const connectResponse = (frames: (ConnectMessage | { raw: Uint8Array })[]): HttpResponse => {
  const parts: Uint8Array[] = frames.map((f) =>
    "raw" in f ? f.raw : Uint8Array.from(encodeConnectFrame(f as Record<string, unknown>)),
  );
  const out = Buffer.concat(parts.map((p) => Buffer.from(p)));
  return new HttpResponse(out, { headers: { "content-type": "application/connect+json" } });
};

/** Frame with the compression bit set in the header flag (payload skipped). */
const compressedFrame = (o: unknown): { raw: Uint8Array } => {
  const b = Buffer.from(JSON.stringify(o), "utf8");
  const f = Buffer.alloc(5 + b.length);
  f.writeUInt8(0x80, 0);
  f.writeUInt32BE(b.length, 1);
  b.copy(f, 5);
  return { raw: Uint8Array.from(f) };
};

describe("kimi token handling", () => {
  it("routes tokens by payload type (verified discriminator)", () => {
    expect(detectTokenType(REFRESH)).toBe("refresh");
    expect(detectTokenType(KIMI_JWT)).toBe("jwt");
    expect(detectTokenType(`x.${b64url({ app_id: "kimi", typ: "refresh" })}.y`)).toBe("refresh");
    expect(kimiJwtPayload(KIMI_JWT)).toMatchObject({ app_id: "kimi", typ: "access", sub: "u1" });
  });

  it("joins array-shaped refresh tokens with '.'", () => {
    expect(normalizeRefreshToken('["a","b","c"]')).toBe("a.b.c");
    expect(normalizeRefreshToken("plain.jwt.value")).toBe("plain.jwt.value");
  });

  it("builds analytics junk cookies and 19-digit msh ids", () => {
    const c = generateCookie();
    expect(c.startsWith("Hm_lvt_358cae4815e85d48f7e8ab7f3680a74b=")).toBe(true);
    expect(c).toContain("_ga=GA1.1.");
    expect(c).toMatch(/_ga_YXD8W70SZP=GS1\.1\.\d+\.1\.1\.\d+\.0\.0\.0/);
    expect(c.split("; ")).toHaveLength(4);
  });

  it("uses en-US accept-language and local/UTC timezone instead of hardcoded zh-CN/Asia/Shanghai", () => {
    const h = fakeLegacyHeaders();
    expect(h["accept-language"]).toBe("en-US,en;q=0.9");
    expect(h["r-timezone"]).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  });
});

describe("kimi message preparation (verified shapes)", () => {
  it("passes single rounds through transparently", () => {
    const out = messagesPrepare([{ role: "user", content: "hi" }]);
    expect(out).toEqual([{ role: "user", content: "hi\n" }]);
  });

  it("merges rounds with role prefixes + injected attention message before the last", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hey" },
      { role: "user", content: "more" },
    ];
    const out = messagesPrepare(messages);
    expect(out[0].role).toBe("user");
    expect(out[0].content).toBe("user:hi\nassistant:hey\nsystem:Focus on the user's latest message\nuser:more\n");
  });

  it("wraps user URLs like the web client", () => {
    expect(wrapUrlsToTags("see https://example.com/x now")).toBe(
      'see <url id="" type="url" status="" title="" wc="">https://example.com/x</url> now',
    );
  });

  it("connect prepare keeps multi-round context in one message", () => {
    expect(connectPrepare([{ role: "user", content: "q" }])).toBe("q");
    expect(connectPrepare([{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }])).toBe(
      "user:a\n\nassistant:b\n\nsystem:Focus on the user's latest message\n\nuser:c",
    );
  });
});

describe("kimi legacy REST path (msw)", () => {
  it("exchanges refresh → access, streams cmpl events, cites search, fabricates usage, deletes conv", async () => {
    clearKimiTokenCache();
    deletes = 0;
    const chunks = await collect(kimiProvider.chat(legacyAuth(), [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hey" },
      { role: "user", content: "more" },
    ], {}));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("你好【检索 1】 [Example](https://example.com/a)\n\n！");
    // fabricated char-based usage (prompt = merged transcript, completion = emitted text)
    const merged = "user:hi\nassistant:hey\nsystem:Focus on the user's latest message\nuser:more\n";
    const emitted = "你好【检索 1】 [Example](https://example.com/a)\n\n！";
    expect(chunks.at(-1)?.usage).toEqual({
      prompt_tokens: merged.length,
      completion_tokens: emitted.length,
      total_tokens: merged.length + emitted.length,
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(deletes).toBe(1); // throwaway conversation hidden
  });

  it("flags dead refresh tokens as AuthExpiredError", async () => {
    clearKimiTokenCache();
    await expect(kimiProvider.validate({ ...legacyAuth(), token: "eyJx.${b64url({typ:'refresh'})}.x" })).rejects.toMatchObject({
      name: "AuthExpiredError",
    });
  });

  it("deletes temporary conversation in finally even when completion stream fails", async () => {
    clearKimiTokenCache();
    deletes = 0;
    server.use(
      http.post(
        `${KIMI_LEGACY_ORIGIN}/api/chat/:conv/completion/stream`,
        () => HttpResponse.json({ error_type: "rate_limit", message: "slow down" }, { status: 429 }),
        { once: true },
      ),
    );
    await expect(
      collect(
        kimiProvider.chat(
          legacyAuth(),
          [
            { role: "user", content: "hi" },
            { role: "assistant", content: "hey" },
            { role: "user", content: "more" },
          ],
          {},
        ),
      ),
    ).rejects.toMatchObject({ name: "ProviderRequestError", status: 429 });
    await new Promise((r) => setTimeout(r, 60));
    expect(deletes).toBe(1);
  });

  it("maps HTTP 403 on legacy token refresh to AuthExpiredError", async () => {
    clearKimiTokenCache();
    server.use(
      http.get(
        `${KIMI_LEGACY_ORIGIN}/api/auth/token/refresh`,
        () => HttpResponse.json({ message: "forbidden" }, { status: 403 }),
        { once: true },
      ),
    );
    await expect(kimiProvider.validate(legacyAuth())).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("does not abort concurrent callers when the first acquireToken caller aborts", async () => {
    clearKimiTokenCache();
    let refreshCalls = 0;
    server.use(
      http.get(
        `${KIMI_LEGACY_ORIGIN}/api/auth/token/refresh`,
        async () => {
          refreshCalls += 1;
          await new Promise((r) => setTimeout(r, 40));
          return HttpResponse.json({ access_token: ACCESS, refresh_token: REFRESH });
        },
        { once: true },
      ),
    );
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const msgs: ChatMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hey" },
      { role: "user", content: "more" },
    ];
    const p1 = collect(kimiProvider.chat(legacyAuth(), msgs, { signal: ac1.signal }));
    const p2 = collect(kimiProvider.chat(legacyAuth(), msgs, { signal: ac2.signal }));
    setTimeout(() => ac1.abort(new Error("caller1-cancelled")), 5);
    await expect(p1).rejects.toThrow(/caller1-cancelled/);
    const res2 = await p2;
    expect(refreshCalls).toBe(1);
    expect(res2.map((c) => c.content ?? "").join("")).toContain("你好");
  });

  it("supports legacy native session reuse: keeps Turn 1, skips create/delete and sends only latest turn on Turn 2", async () => {
    clearKimiTokenCache();
    deletes = 0;
    let createCalls = 0;
    const seenPrompts: string[] = [];
    const seenUrls: string[] = [];
    const completionHandler = async ({ request }: { request: Request }) => {
      seenUrls.push(request.url);
      const body = (await request.json()) as { messages?: { content: string }[] };
      seenPrompts.push(body.messages?.[0]?.content ?? "");
      const sse =
        `data: {"event":"req","id":"seg-1"}\n\n` +
        `data: {"event":"cmpl","text":"ok"}\n\n` +
        `data: {"event":"all_done"}\n\n`;
      return new HttpResponse(sse, { headers: { "content-type": "text/event-stream" } });
    };
    server.use(
      http.post(
        `${KIMI_LEGACY_ORIGIN}/api/chat`,
        () => {
          createCalls += 1;
          return HttpResponse.json({ id: CONV });
        },
        { once: true },
      ),
      http.post(`${KIMI_LEGACY_ORIGIN}/api/chat/:conv/completion/stream`, completionHandler, { once: true }),
      http.post(`${KIMI_LEGACY_ORIGIN}/api/chat/:conv/completion/stream`, completionHandler, { once: true }),
    );

    const t1 = await collect(
      kimiProvider.chat(legacyAuth(), [{ role: "user", content: "Remember Barnaby." }], {
        keepConversation: true,
      }),
    );
    expect(createCalls).toBe(1);
    expect(t1.at(-1)).toEqual({
      content: "",
      session: { conversationId: CONV, parentMessageId: "seg-1" },
    });

    const t2 = await collect(
      kimiProvider.chat(
        legacyAuth(),
        [
          { role: "user", content: "Remember Barnaby." },
          { role: "assistant", content: "ok" },
          { role: "user", content: "Name?" },
        ],
        { conversationId: CONV, keepConversation: true },
      ),
    );
    expect(createCalls).toBe(1);
    expect(seenUrls[1]).toContain(`/api/chat/${CONV}/completion/stream`);
    expect(seenPrompts[1]).toBe("Name?\n");
    expect(t2.at(-1)).toEqual({
      content: "",
      session: { conversationId: CONV, parentMessageId: "seg-1" },
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(deletes).toBe(0);
  });
});

describe("kimi Connect RPC path (msw)", () => {
  it("parses binary frames into deltas + fabricated usage", async () => {
    clearKimiTokenCache();
    const chunks = await collect(kimiProvider.chat(jwtAuth(), [{ role: "user", content: "hi" }], {}));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("hello world");
    expect(chunks.at(-1)?.usage).toEqual({ prompt_tokens: 2, completion_tokens: 11, total_tokens: 13 });
  });

  it("maps route words to scenarios and thinking", async () => {
    clearKimiTokenCache();
    let seen = "";
    server.use(
      http.post(KIMI_CONNECT_URL, async ({ request }) => {
        const bytes = new Uint8Array(await request.arrayBuffer());
        const len = bytes[1] << 24 | bytes[2] << 16 | bytes[3] << 8 | bytes[4];
        seen = new TextDecoder().decode(bytes.slice(5, 5 + len));
        return new HttpResponse(Buffer.from(encodeConnectFrame({ done: {} })), {
          headers: { "content-type": "application/connect+json" },
        });
      }),
    );
    await collect(kimiProvider.chat(jwtAuth(), [{ role: "user", content: "q" }], { model: "kimi-k2-thinking" }));
    const frame = JSON.parse(seen) as { scenario?: string; options?: { thinking?: boolean } };
    expect(frame.scenario).toBe("SCENARIO_K2"); // 'k2' not in scenario map keys
    expect(frame.options?.thinking).toBe(true);
  });
});

describe("kimi Connect reasoning channel (extraction per XxxXTeam/kimi2api)",
() => {
  it("delta extractor: mask block.think → reasoning; flags/multiStage phase rules", () => {
    // masked think block
    expect(
      extractKimiDelta({ op: "append", mask: "block.think", block: { think: { content: "plan" } } }, "answer"),
    ).toEqual({ phase: "answer", reasoning: "plan" });
    // flags override
    expect(
      extractKimiDelta({ op: "append", block: { text: { content: "hmm", flags: "thinking" } } }, undefined),
    ).toEqual({ phase: "thinking", reasoning: "hmm" });
    expect(
      extractKimiDelta({ op: "append", block: { text: { content: "hi", flags: "answer" } } }, "thinking"),
    ).toEqual({ phase: "answer", content: "hi" });
    // multiStage stage flips phase and next frames inherit it
    const stage = { block: { multiStage: { stages: [{ name: "STAGE_NAME_THINKING", status: "in-progress" }] } } };
    expect(kimiPhase(stage, undefined)).toBe("thinking");
    const stageDone = { block: { multiStage: { stages: [{ name: "STAGE_NAME_THINKING", status: "completed" }] } } };
    expect(kimiPhase(stageDone, "thinking")).toBe("answer");
    // unmasked text inherits current phase (thinking → reasoning)
    expect(
      extractKimiDelta({ op: "append", block: { text: { content: "carry" } } }, "thinking"),
    ).toEqual({ phase: "thinking", reasoning: "carry" });
    // heartbeat/checkpoint frames carry phase only
    expect(extractKimiDelta({ heartbeat: {} }, "thinking")).toEqual({ phase: "thinking" });
  });

  it("streams masked thinking frames as reasoning, text frames as content", async () => {
    clearKimiTokenCache();
    server.use(
      http.post(KIMI_CONNECT_URL, () =>
        connectResponse([
          { op: "set", chat: { id: "c1" }, message: { id: "m0", role: "assistant", status: "in-progress" } },
          { op: "append", mask: "block.think", block: { id: "t1", think: { content: "Let me" } } },
          { op: "append", mask: "block.think", block: { id: "t1", think: { content: " think." } } },
          { op: "append", block: { id: "b1", text: { content: "Answer:" } } },
          { done: {} },
        ]),
      ),
    );
    const chunks = await collect(kimiProvider.chat(jwtAuth(), [{ role: "user", content: "hi" }], { model: "kimi-k2-thinking" }));
    expect(chunks.filter((c) => c.reasoning).map((c) => c.reasoning).join("")).toBe("Let me think.");
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Answer:");
    expect(chunks.at(-1)?.usage).toMatchObject({ completion_tokens: 7 });
  });

  it("phase-tracking: text deltas in thinking phase become reasoning until an answer flag", async () => {
    clearKimiTokenCache();
    server.use(
      http.post(KIMI_CONNECT_URL, () =>
        connectResponse([
          { op: "append", block: { id: "b1", text: { content: "plan…", flags: "thinking" } } },
          { op: "append", block: { id: "b1", text: { content: "more planning" } } }, // inherits thinking
          { op: "append", block: { id: "b2", text: { content: "final", flags: "answer" } } },
          { done: {} },
        ]),
      ),
    );
    const chunks = await collect(kimiProvider.chat(jwtAuth(), [{ role: "user", content: "hi" }], {}));
    expect(chunks.filter((c) => c.reasoning).map((c) => c.reasoning).join("")).toBe("plan…more planning");
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("final");
  });

  it("skips compressed frames between normal frames", async () => {
    clearKimiTokenCache();
    server.use(
      http.post(KIMI_CONNECT_URL, () =>
        connectResponse([
          compressedFrame({ noise: true }), // flag byte 0x80 — must be skipped, not decoded
          { op: "append", block: { id: "b1", text: { content: "ok" } } },
          { done: {} },
        ]),
      ),
    );
    const chunks = await collect(kimiProvider.chat(jwtAuth(), [{ role: "user", content: "hi" }], {}));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("ok");
  });

  it("surfaces upstream error frames as ProviderRequestError", async () => {
    clearKimiTokenCache();
    server.use(
      http.post(KIMI_CONNECT_URL, () =>
        connectResponse([
          { error: { message: "chat.user_stream_pushing: another stream is active" } },
          { done: {} },
        ]),
      ),
    );
    await expect(
      collect(kimiProvider.chat(jwtAuth(), [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "ProviderRequestError" });
  });
});

describe("kimi multi-account pool (reference tokenSplit behavior)", () => {
  it("splits comma-separated tokens and classifies rotatable failures", () => {
    expect(splitTokenPool("a, b ,,c")).toEqual(["a", "b", "c"]);
    expect(splitTokenPool("solo")).toEqual(["solo"]);
    expect(splitTokenPool("  ")).toEqual([]);
    expect(isRotatable(new AuthExpiredError("kimi", "x"))).toBe(true);
    expect(isRotatable(new ProviderRequestError("kimi", "rate", 429))).toBe(true);
    expect(isRotatable(new ProviderRequestError("kimi", "bad request", 400))).toBe(false);
    expect(isRotatable(new Error("random"))).toBe(false);
  });

  it("rotates past a 429 member to a working one", async () => {
    clearKimiTokenCache();
    const A = `eyJhbGciOiJIUzI1NiJ9.${b64url({ app_id: "kimi", typ: "access", sub: "a", device_id: "d", ssid: "s" })}.sig`;
    const B = `eyJhbGciOiJIUzI1NiJ9.${b64url({ app_id: "kimi", typ: "access", sub: "b", device_id: "d", ssid: "s" })}.sig`;
    server.use(
      http.post(KIMI_CONNECT_URL, ({ request }) => {
        if (request.headers.get("authorization") === `Bearer ${A}`) {
          return new HttpResponse("rate limited", { status: 429 });
        }
        return connectResponse([
          { op: "append", block: { id: "b1", text: { content: "pooled" } } },
          { done: {} },
        ]);
      }),
    );
    const pooled: AuthData = { ...jwtAuth(), token: `${A},${B}` };
    const chunks = await collect(kimiProvider.chat(pooled, [{ role: "user", content: "hi" }], {}));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("pooled");
  });

  it("prefers legacy members in a mixed pool (refresh_token beats kimi-auth)", async () => {
    clearKimiTokenCache();
    // both tokens valid, but only the legacy path is asked for content —
    // the multi-round input goes through messagesPrepare (legacy) and would
    // never pass connectPrepare's assertions if the wrong path were taken
    const pooled: AuthData = { ...jwtAuth(), token: `${KIMI_JWT},${REFRESH}` };
    const chunks = await collect(
      kimiProvider.chat(pooled, [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hey" },
        { role: "user", content: "more" },
      ], {}),
    );
    expect(chunks.map((c) => c.content ?? "").join("")).toContain("你好");
  });

  it("rethrows the last error when every member is rotatable-dead", async () => {
    clearKimiTokenCache();
    const A = `eyJhbGciOiJIUzI1NiJ9.${b64url({ app_id: "kimi", typ: "access", sub: "a" })}.sig`;
    const B = `eyJhbGciOiJIUzI1NiJ9.${b64url({ app_id: "kimi", typ: "access", sub: "b" })}.sig`;
    server.use(
      http.post(KIMI_CONNECT_URL, () => new HttpResponse("rate limited", { status: 429 })),
    );
    const pooled: AuthData = { ...jwtAuth(), token: `${A},${B}` };
    await expect(
      collect(kimiProvider.chat(pooled, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "ProviderRequestError", status: 429 });
  });

  it("cancels the Connect response reader when exiting early", async () => {
    const { connectFrames } = await import("../src/providers/kimi.js");
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encodeConnectFrame({ op: "append", block: { text: { content: "one" } } }));
        controller.enqueue(encodeConnectFrame({ op: "append", block: { text: { content: "two" } } }));
      },
      cancel() {
        cancelled = true;
      },
    });
    const resp = new Response(stream, { headers: { "content-type": "application/connect+json" } });
    for await (const frame of connectFrames(resp)) {
      expect(frame.block?.text?.content).toBe("one");
      break;
    }
    expect(cancelled).toBe(true);
  });
});
