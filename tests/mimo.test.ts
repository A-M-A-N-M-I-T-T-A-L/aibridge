import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import {
  mimoProvider,
  missingMimoCookies,
  pickMimoCookies,
  normalizeMimoModel,
  flattenMimoTranscript,
  buildMimoChatBody,
  mimoHeaders,
  MIMO_ORIGIN,
  MIMO_STUDIO,
  MIMO_CHAT_URL,
  MIMO_USER_INFO_URL,
  MIMO_COOKIE_SERVICE_TOKEN,
  MIMO_COOKIE_PH,
  MIMO_DEFAULT_MODEL,
  MIMO_UA,
} from "../src/providers/mimo.js";
import type { AuthData, ChatMessage } from "../src/core/types.js";

const AUTH = (): AuthData => ({
  provider: "mimo",
  origin: MIMO_ORIGIN,
  cookies: {
    "mimo-mi-st_serviceToken": "/Qzv9hyEQZi+abc==",
    "mimo-mi-st_ph": "0Fjou2NP2l54M8SRzvNO/g==",
    "mimo-mi-st_slh": "slh-value",
    userId: "3215624450",
  },
  headers: { "user-agent": MIMO_UA },
  capturedAt: "",
});

/** Live Studio SSE shape (id/event/data triples; reasoningContent + content frames). */
const SSE_WIRE =
  'id: ddd63185617bd3c1e0b2a493fc73089a\nevent: dialogId\ndata: {"content":"23893234"}\n\n' +
  'id: ddd63185617bd3c1e0b2a493fc73089a\nevent: message\ndata: {"messageType":"assistant","reasoningContent":"Think first."}\n\n' +
  'id: ddd63185617bd3c1e0b2a493fc73089a\nevent: message\ndata: {"messageType":"assistant","content":"Hel"}\n\n' +
  'id: ddd63185617bd3c1e0b2a493fc73089a\nevent: message\ndata: {"messageType":"assistant","content":"lo\\u0000!"}\n\n' +
  'id: ddd63185617bd3c1e0b2a493fc73089a\nevent: usage\ndata: {"promptTokens":12,"completionTokens":10,"totalTokens":22}\n\n' +
  'id: ddd63185617bd3c1e0b2a493fc73089a\nevent: usage\ndata: {"promptTokens":12,"completionTokens":10,"totalTokens":22}\n\n' +
  'id: ddd63185617bd3c1e0b2a493fc73089a\nevent: finish\ndata: {"content":"[DONE]"}\n\n';

let lastBody: Record<string, unknown> | null = null;
let lastUrl = "";
let lastHeaders: Headers | null = null;
let calls = 0;
let wire = SSE_WIRE;

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  server.use(
    http.post(MIMO_CHAT_URL, async ({ request }) => {
      calls += 1;
      lastUrl = request.url;
      lastHeaders = request.headers;
      const cookie = request.headers.get("cookie") ?? "";
      if (!cookie.includes("mimo-mi-st_serviceToken=/Qzv9hyEQZi+abc==")) {
        return new HttpResponse("no serviceToken", { status: 401 });
      }
      if (!cookie.includes("mimo-mi-st_ph=0Fjou2NP2l54M8SRzvNO/g==")) {
        return new HttpResponse("no ph", { status: 461 });
      }
      lastBody = (await request.json()) as Record<string, unknown>;
      return new HttpResponse(wire, { headers: { "content-type": "text/event-stream" } });
    }),
    http.get(MIMO_USER_INFO_URL, ({ request }) => {
      const cookie = request.headers.get("cookie") ?? "";
      if (!cookie.includes("mimo-mi-st_serviceToken=/Qzv9hyEQZi+abc==")) {
        return HttpResponse.json({ code: 401, msg: "not login" }, { status: 401 });
      }
      return HttpResponse.json({ code: 0, data: { userId: "3215624450", nickname: "tester" } });
    }),
  );
});
afterAll(() => server.close());

async function collect(
  gen: AsyncGenerator<{ content?: string; reasoning?: string; usage?: unknown }>,
): Promise<{ content?: string; reasoning?: string; usage?: unknown }[]> {
  const out: { content?: string; reasoning?: string; usage?: unknown }[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

describe("mimo wire helpers (live-verified shapes)", () => {
  it("requires the serviceToken + ph cookies", () => {
    expect(missingMimoCookies(AUTH().cookies)).toEqual([]);
    expect(missingMimoCookies({ userId: "1" })).toEqual([MIMO_COOKIE_SERVICE_TOKEN, MIMO_COOKIE_PH]);
    expect(missingMimoCookies({ [MIMO_COOKIE_SERVICE_TOKEN]: "t" })).toEqual([MIMO_COOKIE_PH]);
  });

  it("filters the captured jar to Studio cookies", () => {
    const picked = pickMimoCookies({
      ...AUTH().cookies,
      "wide_sensor_web": "junk",
      "theme": "dark",
    });
    expect(Object.keys(picked).sort()).toEqual([
      "mimo-mi-st_ph",
      "mimo-mi-st_serviceToken",
      "mimo-mi-st_slh",
      "userId",
    ]);
  });

  it("normalizes live Studio model ids and aliases", () => {
    expect(normalizeMimoModel("")).toBe(MIMO_DEFAULT_MODEL);
    expect(MIMO_DEFAULT_MODEL).toBe("mimo-v2.6-pro");
    expect(normalizeMimoModel("auto")).toBe("mimo-v2.6-pro");
    expect(normalizeMimoModel("mimo-auto")).toBe("mimo-v2.6-pro");
    expect(normalizeMimoModel("mimo-v2.6-flash")).toBe("mimo-v2.6-flash");
    expect(normalizeMimoModel("mimo-v2.6-pro-ultraspeed-studio")).toBe("mimo-v2.6-pro-ultraspeed-studio");
    expect(normalizeMimoModel("mimo-v2.6-pro-ultraspeed")).toBe("mimo-v2.6-pro-ultraspeed-studio");
    expect(normalizeMimoModel("mimo-v2.5-pro")).toBe("mimo-v2.5-pro");
    expect(normalizeMimoModel("mimo-v2.5")).toBe("mimo-v2.5");
    expect(normalizeMimoModel("mimo-v2.5-omni")).toBe("mimo-v2-omni");
    expect(normalizeMimoModel("something-pro")).toBe("mimo-v2.6-pro");
    expect(normalizeMimoModel("unknown-model")).toBe("mimo-v2.6-flash");
  });

  it("folds transcripts into the single query string", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "be terse" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "say apple" },
    ];
    expect(flattenMimoTranscript(messages)).toBe("be terse\n[User]\nhi\n\n[Assistant]\nhello\n\n[User]\nsay apple");
    expect(flattenMimoTranscript([{ role: "user", content: "hi" }])).toBe("hi");
  });

  it("builds the react/chat body with webSearchStatus + optional enableThinking", () => {
    const plain = buildMimoChatBody({
      msgId: "a".repeat(32),
      conversationId: "b".repeat(32),
      query: "hi",
      model: "mimo-v2.6-pro",
    });
    expect(plain).toEqual({
      msgId: "a".repeat(32),
      conversationId: "b".repeat(32),
      query: "hi",
      isEditedQuery: false,
      modelConfig: { webSearchStatus: "disabled", model: "mimo-v2.6-pro" },
      multiMedias: [],
    });
    const think = buildMimoChatBody({
      msgId: "a".repeat(32),
      conversationId: "b".repeat(32),
      query: "hi",
      model: "mimo-v2.6-pro",
      thinking: true,
      webSearch: true,
    });
    expect(think.modelConfig).toEqual({
      webSearchStatus: "enabled",
      model: "mimo-v2.6-pro",
      enableThinking: true,
    });
  });

  it("sends browser-consistent headers", () => {
    const h = mimoHeaders(AUTH());
    expect(h.origin).toBe(MIMO_ORIGIN);
    expect(h.referer).toBe(`${MIMO_STUDIO}/`);
    expect(h["x-timezone"]).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    expect(h["user-agent"]).toBe(MIMO_UA);
  });
});

describe("mimo Studio web chat (msw)", () => {
  it("validates the session via user/mi/get and maps dead cookies to AuthExpiredError", async () => {
    await expect(mimoProvider.validate(AUTH())).resolves.toBeUndefined();
    await expect(
      mimoProvider.validate({ ...AUTH(), cookies: { ...AUTH().cookies, "mimo-mi-st_serviceToken": "dead" } }),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("streams reasoning + content, strips NULs, reports usage once, finishes on finish", async () => {
    wire = SSE_WIRE;
    lastBody = null;
    calls = 0;
    const chunks = await collect(mimoProvider.chat(AUTH(), [{ role: "user", content: "hi" }], {}));
    expect(chunks.filter((c) => c.reasoning).map((c) => c.reasoning).join("")).toBe("Think first.");
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Hello!");
    const usages = chunks.filter((c) => c.usage);
    expect(usages).toHaveLength(1);
    expect(usages[0]!.usage).toEqual({ prompt_tokens: 12, completion_tokens: 10, total_tokens: 22 });
    expect(calls).toBe(1);
    // wire shape
    expect(lastUrl).toContain(`${MIMO_CHAT_URL}?${MIMO_COOKIE_PH}=0Fjou2NP2l54M8SRzvNO%2Fg%3D%3D`);
    expect(lastBody?.query).toBe("hi");
    expect(lastBody?.msgId).toMatch(/^[0-9a-f]{32}$/);
    expect(lastBody?.conversationId).toMatch(/^[0-9a-f]{32}$/);
    expect(lastBody?.msgId).not.toBe(lastBody?.conversationId);
    expect(lastBody?.isEditedQuery).toBe(false);
    expect(lastBody?.multiMedias).toEqual([]);
    expect(lastBody?.modelConfig).toEqual({
      webSearchStatus: "disabled",
      model: "mimo-v2.6-pro",
    });
    expect(lastHeaders?.get("origin")).toBe(MIMO_ORIGIN);
    expect(lastHeaders?.get("referer")).toBe(`${MIMO_STUDIO}/`);
  });

  it("enables thinking and forwards the normalized model", async () => {
    wire = SSE_WIRE;
    lastBody = null;
    const chunks = await collect(
      mimoProvider.chat(AUTH(), [{ role: "user", content: "say the word apple" }], {
        thinking: true,
        webSearch: true,
        model: "mimo-v2.5",
      }),
    );
    expect(chunks.length).toBeGreaterThan(0);
    expect(lastBody?.modelConfig).toEqual({
      webSearchStatus: "enabled",
      model: "mimo-v2.5",
      enableThinking: true,
    });
  });

  it("surfaces stream error events as ProviderRequestError", async () => {
    wire = 'event: error\ndata: {"content":"rate limited"}\n\n';
    await expect(
      collect(mimoProvider.chat(AUTH(), [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "ProviderRequestError", message: expect.stringContaining("rate limited") });
    wire = SSE_WIRE;
  });

  it("fails early with guidance when the ph cookie is missing (no network call)", async () => {
    calls = 0;
    const partial = {
      ...AUTH(),
      cookies: { userId: "1", [MIMO_COOKIE_SERVICE_TOKEN]: "t" },
    };
    await expect(collect(mimoProvider.chat(partial, [{ role: "user", content: "hi" }], {}))).rejects.toMatchObject({
      name: "ProviderRequestError",
    });
    expect(calls).toBe(0);
  });

  it("maps a missing serviceToken to AuthExpiredError before any request", async () => {
    calls = 0;
    const partial = { ...AUTH(), cookies: { userId: "1", [MIMO_COOKIE_PH]: "p" } };
    await expect(collect(mimoProvider.chat(partial, [{ role: "user", content: "hi" }], {}))).rejects.toMatchObject({
      name: "AuthExpiredError",
    });
    expect(calls).toBe(0);
  });
});
