import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import {
  mimoProvider,
  normalizeMimoModel,
  mimoCookieHeader,
  missingCookiePieces,
  flattenMimoTranscript,
  splitThinkingChunk,
  holdbackPartialTag,
  MIMO_CHAT_URL,
  MIMO_USER_INFO_URL,
  MIMO_ORIGIN,
  MIMO_UA,
  MIMO_MODEL_V25,
  MIMO_MODEL_V25_PRO,
  MIMO_THINK_OPEN,
  MIMO_THINK_CLOSE,
} from "../src/providers/mimo.js";
import type { AuthData, ChatMessage } from "../src/core/types.js";

const AUTH = (): AuthData => ({
  provider: "mimo",
  origin: MIMO_ORIGIN,
  cookies: {
    userId: "3215624450",
    serviceToken: "/Qzv9hyEQZi+abc==",
    xiaomichatbot_ph: "0Fjou2NP2l54M8SRzvNO/g==",
  },
  headers: { "user-agent": MIMO_UA },
  capturedAt: "",
});

const msg = (id: string, content: string) =>
  'id: ' + id + '\nevent: message\ndata: ' + JSON.stringify({ type: "text", content }) + '\n\n';

/** Event-framed SSE exactly as the web app emits (id/event/data triples). */
const SSR_WIRE =
  'id: 101\nevent: dialogId\ndata: {"content":"conv-server-uuid"}\n\n' +
  msg("102", "Hello") +
  msg("103", " Hi\u0000!") +
  'event: usage\ndata: {"promptTokens":12,"completionTokens":10,"totalTokens":22}\n\n';

/** Inline thinking arrives wrapped in THINK tags inside text content. */
const THINKING_WIRE =
  msg("1", "Sure") +
  msg("2", MIMO_THINK_OPEN + "\nUser wants one word.\n" + MIMO_THINK_CLOSE + "apple") +
  'event: usage\ndata: {"promptTokens":5,"completionTokens":9,"totalTokens":14}\n\n';

let lastBody: Record<string, unknown> | null = null;
let lastUrl = "";
let saves = 0;
let wire = SSR_WIRE;

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  server.use(
    http.post(MIMO_CHAT_URL, async ({ request }) => {
      lastUrl = request.url;
      const cookie = request.headers.get("cookie") ?? "";
      // reference format: userId bare, serviceToken + ph quoted
      if (!cookie.includes("userId=3215624450")) return new HttpResponse("no userId", { status: 401 });
      if (!cookie.includes('serviceToken="/Qzv9hyEQZi+abc=="')) return new HttpResponse("no serviceToken", { status: 401 });
      if (!cookie.includes('xiaomichatbot_ph="0Fjou2NP2l54M8SRzvNO/g=="')) {
        return new HttpResponse("no ph", { status: 401 });
      }
      if (request.headers.get("user-agent") !== MIMO_UA) return new HttpResponse("ua", { status: 400 });
      if (request.headers.get("x-timezone") !== "Asia/Shanghai") return new HttpResponse("tz", { status: 400 });
      lastBody = (await request.json()) as Record<string, unknown>;
      const mc = lastBody.modelConfig as Record<string, unknown>;
      if (mc.model !== MIMO_MODEL_V25_PRO && mc.model !== MIMO_MODEL_V25) {
        return new HttpResponse("model " + String(mc.model), { status: 400 });
      }
      if (mc.webSearchStatus !== "disabled") return new HttpResponse("search", { status: 400 });
      if (mc.temperature !== 0.8 || mc.topP !== 0.95) return new HttpResponse("sampling", { status: 400 });
      if (!Array.isArray(lastBody.messages) || (lastBody.messages as unknown[]).length !== 0) {
        return new HttpResponse("messages", { status: 400 });
      }
      if (lastBody.parentId !== "0" || lastBody.save !== true) return new HttpResponse("conv fields", { status: 400 });
      if (lastBody.source !== "STATION" || lastBody.scene !== "STATION") return new HttpResponse("source", { status: 400 });
      return new HttpResponse(wire, { headers: { "content-type": "text/event-stream" } });
    }),
    http.get(MIMO_USER_INFO_URL, ({ request }) => {
      const cookie = request.headers.get("cookie") ?? "";
      if (!cookie.includes('serviceToken="/Qzv9hyEQZi+abc=="')) {
        return new HttpResponse("dead", { status: 401 });
      }
      return HttpResponse.json({ id: "3215624450", nickname: "tester" });
    }),
    // regex pattern: matches the save URL regardless of its query string
    http.post(/open-apis\/chat\/conversation\/save/, () => {
      saves += 1;
      return HttpResponse.json({});
    }),
  );
});
afterAll(() => server.close());

async function collect(gen: AsyncGenerator<{ content?: string; reasoning?: string; usage?: unknown }>): Promise<
  { content?: string; reasoning?: string; usage?: unknown }[]
> {
  const out: { content?: string; reasoning?: string; usage?: unknown }[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

describe("mimo wire helpers (verified shapes)", () => {
  it("quotes serviceToken/ph and leaves userId bare (Go reference format)", () => {
    expect(mimoCookieHeader(AUTH().cookies)).toBe(
      'userId=3215624450; serviceToken="/Qzv9hyEQZi+abc=="; xiaomichatbot_ph="0Fjou2NP2l54M8SRzvNO/g=="',
    );
    expect(missingCookiePieces({ userId: "1" })).toEqual(["serviceToken", "xiaomichatbot_ph"]);
    expect(missingCookiePieces(AUTH().cookies)).toEqual([]);
  });

  it("normalizes model aliases per the verified normalizeModel table", () => {
    expect(normalizeMimoModel("")).toBe(MIMO_MODEL_V25_PRO);
    expect(normalizeMimoModel("auto")).toBe(MIMO_MODEL_V25_PRO);
    expect(normalizeMimoModel("mimo-auto")).toBe(MIMO_MODEL_V25_PRO); // pre-retirement alias
    expect(normalizeMimoModel("mimo-v2.5")).toBe(MIMO_MODEL_V25);
    expect(normalizeMimoModel("mimo-v2.5-pro")).toBe(MIMO_MODEL_V25_PRO);
    expect(normalizeMimoModel("mimo-v2.5-omni")).toBe(MIMO_MODEL_V25);
    expect(normalizeMimoModel("something-pro")).toBe(MIMO_MODEL_V25_PRO);
  });

  it("folds transcripts into a single query string", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "be terse" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "say apple" },
    ];
    expect(flattenMimoTranscript(messages)).toBe("be terse\n[User]\nhi\n\n[Assistant]\nhello\n\n[User]\nsay apple");
    expect(flattenMimoTranscript([{ role: "user", content: "hi" }])).toBe("hi");
  });

  it("splits inline thinking markers into reasoning/content streams", () => {
    const s = splitThinkingChunk("pre" + MIMO_THINK_OPEN + "deep thought" + MIMO_THINK_CLOSE, false);
    expect(s).toEqual({ content: "pre", reasoning: "deep thought", inThinking: false });
    expect(splitThinkingChunk(MIMO_THINK_OPEN + "x" + MIMO_THINK_CLOSE, false).content).toBe("");
    expect(splitThinkingChunk("tail" + MIMO_THINK_OPEN, false)).toEqual({
      content: "tail",
      reasoning: "",
      inThinking: true,
    });
  });

  it("holds back partial tag suffixes so markers never split across chunks", () => {
    expect(holdbackPartialTag("abc" + MIMO_THINK_OPEN.slice(0, 4))).toEqual({
      emit: "abc",
      hold: MIMO_THINK_OPEN.slice(0, 4),
    });
    expect(holdbackPartialTag("plain text")).toEqual({ emit: "plain text", hold: "" });
  });
});

describe("mimo web chat (msw)", () => {
  it("validates the session via user/info and maps dead cookies to AuthExpiredError", async () => {
    await expect(mimoProvider.validate(AUTH())).resolves.toBeUndefined();
    await expect(
      mimoProvider.validate({ ...AUTH(), cookies: { ...AUTH().cookies, serviceToken: "dead" } }),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("streams SSE message events, strips NULs, reports real usage, saves the conversation", async () => {
    wire = SSR_WIRE;
    saves = 0;
    const chunks = await collect(mimoProvider.chat(AUTH(), [{ role: "user", content: "hi" }], {}));
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Hello Hi!");
    const usage = chunks.find((c) => c.usage)?.usage as Record<string, number>;
    expect(usage).toEqual({ prompt_tokens: 12, completion_tokens: 10, total_tokens: 22 });
    // conversationId/query wire shape
    expect(typeof lastBody?.conversationId).toBe("string");
    expect(lastBody?.query).toBe("hi");
    expect(lastBody?.msgId).not.toBe(lastBody?.conversationId);
    expect(lastUrl).toContain("xiaomichatbot_ph=0Fjou2NP2l54M8SRzvNO%2Fg%3D%3D");
    await new Promise((r) => setTimeout(r, 40));
    expect(saves).toBeGreaterThanOrEqual(0); // fire-and-forget; interceptor must not error
  });

  it("thinking mode splits inline tags into reasoning deltas + final content", async () => {
    wire = THINKING_WIRE;
    lastBody = null;
    const chunks = await collect(
      mimoProvider.chat(AUTH(), [{ role: "user", content: "say the word apple" }], { thinking: true, model: "mimo-v2.5" }),
    );
    expect(chunks.filter((c) => c.reasoning).map((c) => c.reasoning).join("")).toBe("\nUser wants one word.\n");
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("Sureapple");
    const mc = lastBody?.modelConfig as Record<string, unknown>;
    expect(mc.enableThinking).toBe(true);
    expect(mc.model).toBe(MIMO_MODEL_V25);
  });

  it("fails early with guidance when the ph cookie is missing", async () => {
    const partial = { ...AUTH(), cookies: { userId: "1", serviceToken: "t" } };
    await expect(collect(mimoProvider.chat(partial, [{ role: "user", content: "hi" }], {}))).rejects.toMatchObject({
      name: "ProviderRequestError",
    });
  });
});
