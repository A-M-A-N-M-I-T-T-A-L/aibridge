import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData, ChatMessage } from "../src/core/types.js";
import {
  TENCENT_AGENT_ID,
  TENCENT_API,
  TENCENT_DEFAULT_MODEL,
  TENCENT_ORIGIN,
  TENCENT_WEB_MODEL,
  buildTencentChatBody,
  flattenTencentPrompt,
  lastUserPrompt,
  tencentProvider,
} from "../src/providers/tencent.js";

const fakeAuth: AuthData = {
  provider: "tencent",
  origin: TENCENT_ORIGIN,
  cookies: {
    hunyuan_token: "tok-test",
    hunyuan_user: "user-test",
    hunyuan_source: "web",
  },
  meta: { userId: "u-1" },
  capturedAt: new Date().toISOString(),
};

const SSE_BODY = [
  "data: ",
  "",
  "event: speech_type",
  "data: thought",
  "",
  'data: {"type":"traceId","traceId":"trace-1"}',
  "",
  'data: {"type":"thought","title":"Thinking...","msg":"Let me ","id":"rec-1"}',
  "",
  'data: {"type":"thought","title":"Thinking...","msg":"think.","id":"rec-1"}',
  "",
  'data: {"type":"thought","title":"Deep thinking completed","cost":0.3,"id":"rec-1"}',
  "",
  "event: speech_type",
  "data: text",
  "",
  'data: {"type":"text","msg":"pong"}',
  "",
  'data: {"type":"text","msg":"!"}',
  "",
  'data: {"type":"meta","chatRecordId":"rec-1","conversationId":"conv-1","empty":false,"fileTooLong":false}',
  "",
  "data: [DONE]",
  "",
  "",
].join("\n");

let deleted: unknown[] = [];
let chatBody: Record<string, unknown> | null = null;
let chatHeaders: Record<string, string> = {};
let generated = 0;
let lastUserStatus = 200;
let chatStatus = 200;
let chatResponseBody = SSE_BODY;
let chatContentType = "text/event-stream";

const server = setupServer(
  http.get(`${TENCENT_API}/api/new-portal/getuserinfo`, () => {
    if (lastUserStatus !== 200) return new HttpResponse("unauthorized", { status: lastUserStatus });
    return HttpResponse.json({
      userId: "424965b2050c424dab262cb200348e8d",
      userType: "external",
      registered: true,
    });
  }),
  http.post(`${TENCENT_API}/api/new-portal/generate/id`, () => {
    generated++;
    return HttpResponse.json({ id: "dcn-test-conv", isNew: true });
  }),
  http.post(`${TENCENT_API}/api/new-portal/chat/:id`, async ({ request }) => {
    chatBody = (await request.json()) as Record<string, unknown>;
    chatHeaders = Object.fromEntries(request.headers.entries());
    if (chatStatus !== 200) {
      return new HttpResponse(chatResponseBody, {
        status: chatStatus,
        headers: { "content-type": chatContentType },
      });
    }
    return new HttpResponse(chatResponseBody, {
      headers: { "content-type": chatContentType },
    });
  }),
  http.post(`${TENCENT_API}/api/new-portal/chat/conversation/delete`, async ({ request }) => {
    deleted.push(await request.json());
    return HttpResponse.json({ code: 200, msg: "success" });
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
afterEach(() => {
  server.resetHandlers();
  deleted = [];
  chatBody = null;
  chatHeaders = {};
  generated = 0;
  lastUserStatus = 200;
  chatStatus = 200;
  chatResponseBody = SSE_BODY;
  chatContentType = "text/event-stream";
});

describe("tencent helpers", () => {
  it("flattens messages into labelled sections and picks the last user prompt", () => {
    const msgs: ChatMessage[] = [
      { role: "system", content: "Be terse." },
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: "Say pong" },
    ];
    expect(flattenTencentPrompt(msgs)).toBe(
      "[System]\nBe terse.\n\n[User]\nHi\n\n[Assistant]\nHello\n\n[User]\nSay pong",
    );
    expect(lastUserPrompt(msgs)).toBe("Say pong");
    expect(lastUserPrompt([{ role: "user", content: "hi" }])).toBe("hi");
    expect(lastUserPrompt([])).toBe("");
  });

  it("builds the captured web chat body", () => {
    const body = buildTencentChatBody({
      model: "hy4-flash-g",
      prompt: "[User]\nhi",
      displayPrompt: "hi",
      thinking: true,
    });
    expect(body).toMatchObject({
      model: TENCENT_WEB_MODEL,
      prompt: "[User]\nhi",
      displayPrompt: "hi",
      plugin: "Adaptive",
      displayPromptType: 1,
      effort: "high",
      agentId: TENCENT_AGENT_ID,
      supportHint: 1,
      version: "v2",
      chatModelId: "hy4-flash-g",
    });
    expect(body["customParams"]).toMatchObject({
      temperature: 0.9,
      top_p: 1,
      repetition_penalty: 1,
      max_output_tokens: 65536,
    });
    expect(body["options"]).toEqual({
      imageIntention: { needIntentionModel: true, backendUpdateFlag: 2 },
    });

    const noThink = buildTencentChatBody({
      model: "hy4-g",
      prompt: "x",
      displayPrompt: "x",
      thinking: false,
      temperature: 0.2,
    });
    expect(noThink["effort"]).toBe("no_think");
    expect((noThink["customParams"] as Record<string, unknown>)["temperature"]).toBe(0.2);
  });
});

describe("tencent provider", () => {
  it("validate succeeds on getuserinfo and throws AuthExpiredError on 401/403/error body", async () => {
    await expect(tencentProvider.validate(fakeAuth)).resolves.toBeUndefined();
    lastUserStatus = 401;
    await expect(tencentProvider.validate(fakeAuth)).rejects.toMatchObject({
      name: "AuthExpiredError",
    });
    lastUserStatus = 200;
    server.use(
      http.get(`${TENCENT_API}/api/new-portal/getuserinfo`, () =>
        HttpResponse.json({ error: { code: "999", message: "web cookie user is empty" } }),
      ),
    );
    await expect(tencentProvider.validate(fakeAuth)).rejects.toMatchObject({
      name: "AuthExpiredError",
    });
  });

  it("isLoggedIn probes getuserinfo in the page", async () => {
    const page = {
      url: () => "https://aistudio.tencent.ai/",
      goto: async () => undefined,
      evaluate: async () => true,
      waitForTimeout: async () => undefined,
    };
    await expect(tencentProvider.isLoggedIn(page, null)).resolves.toBe(true);
    await expect(tencentProvider.isLoggedIn({ ...page, evaluate: async () => false }, null)).resolves.toBe(false);
    await expect(
      tencentProvider.isLoggedIn({ ...page, url: () => "https://example.com/" }, null),
    ).resolves.toBe(false);
  });

  it("streams thought frames as reasoning and text frames as content, then deletes the conversation", async () => {
    const chunks = [];
    for await (const c of tencentProvider.chat(
      fakeAuth,
      [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Say pong" },
      ],
      { model: "hy4-flash-g", thinking: true },
    )) {
      chunks.push(c);
    }
    expect(chunks).toEqual([
      { reasoning: "Let me " },
      { reasoning: "think." },
      { content: "pong" },
      { content: "!" },
    ]);

    expect(generated).toBe(1);
    expect(chatBody).toMatchObject({
      model: TENCENT_WEB_MODEL,
      prompt: "[System]\nBe brief.\n\n[User]\nSay pong",
      displayPrompt: "Say pong",
      effort: "high",
      agentId: TENCENT_AGENT_ID,
      chatModelId: "hy4-flash-g",
      version: "v2",
    });
    expect(chatHeaders["cookie"]).toContain("hunyuan_token=tok-test");
    expect(chatHeaders["x-source"]).toBe("web");
    expect(chatHeaders["x-requested-with"]).toBe("XMLHttpRequest");
    expect(chatHeaders["origin"]).toBe(TENCENT_ORIGIN);
    expect(deleted).toEqual([{ conversationId: "dcn-test-conv" }]);

    // default model + no thinking
    chatBody = null;
    for await (const _ of tencentProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})) {
      /* drain */
    }
    expect(chatBody?.["chatModelId"]).toBe(TENCENT_DEFAULT_MODEL);
    expect(chatBody?.["effort"]).toBe("no_think");
    expect(deleted).toHaveLength(2);
  });

  it("throws on an SSE error event (even with HTTP 200) and still deletes the conversation", async () => {
    chatResponseBody = [
      "data: ",
      "",
      "event: error",
      "data: 请选择正确的对话模型，或者传入正确的agentId",
      "",
    ].join("\n");
    await expect(async () => {
      for await (const _ of tencentProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})) {
        /* drain */
      }
    }).rejects.toThrow(/请选择正确的对话模型/);
    expect(deleted).toEqual([{ conversationId: "dcn-test-conv" }]);
  });

  it("surfaces 401 on generate/id or chat as AuthExpiredError", async () => {
    server.use(
      http.post(`${TENCENT_API}/api/new-portal/generate/id`, () =>
        new HttpResponse("expired", { status: 401 }),
      ),
    );
    await expect(async () => {
      for await (const _ of tencentProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})) {
        /* drain */
      }
    }).rejects.toMatchObject({ name: "AuthExpiredError" });

    server.resetHandlers();
    chatStatus = 401;
    chatResponseBody = "expired";
    await expect(async () => {
      for await (const _ of tencentProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})) {
        /* drain */
      }
    }).rejects.toMatchObject({ name: "AuthExpiredError" });
    // conversation was created before chat 401 -> cleaned up
    expect(deleted).toEqual([{ conversationId: "dcn-test-conv" }]);
  });

  it("capture reads cookies and userId from the page", async () => {
    const page = {
      url: () => "https://aistudio.tencent.ai/",
      goto: async () => undefined,
      evaluate: async (fn: () => unknown) => {
        const src = fn.toString();
        if (src.includes("document.cookie")) return "hunyuan_user=u-1; hunyuan_source=web";
        return "u-1";
      },
      waitForTimeout: async () => undefined,
    };
    const auth = await tencentProvider.capture(page, null);
    expect(auth.provider).toBe("tencent");
    expect(auth.origin).toBe(TENCENT_ORIGIN);
    expect(auth.cookies).toEqual({ hunyuan_user: "u-1", hunyuan_source: "web" });
    expect(auth.meta?.["userId"]).toBe("u-1");
  });

  it("supports native session reuse: keeps Turn 1, skips generate/id and sends only latest turn on Turn 2", async () => {
    const t1 = [];
    for await (const c of tencentProvider.chat(
      fakeAuth,
      [{ role: "user", content: "My turtle is Barnaby." }],
      { keepConversation: true },
    )) {
      t1.push(c);
    }
    expect(generated).toBe(1);
    expect(deleted).toHaveLength(0);
    expect(t1.at(-1)).toEqual({
      content: "",
      session: { conversationId: "dcn-test-conv" },
    });

    const t2 = [];
    for await (const c of tencentProvider.chat(
      fakeAuth,
      [
        { role: "user", content: "My turtle is Barnaby." },
        { role: "assistant", content: "Ok." },
        { role: "user", content: "Turtle name?" },
      ],
      { conversationId: "dcn-test-conv", keepConversation: true },
    )) {
      t2.push(c);
    }
    expect(generated).toBe(1);
    expect(deleted).toHaveLength(0);
    expect(chatBody?.["prompt"]).toBe("[User]\nTurtle name?");
    expect(chatBody?.["displayPrompt"]).toBe("Turtle name?");
    expect(t2.at(-1)).toEqual({
      content: "",
      session: { conversationId: "dcn-test-conv" },
    });
  });

  it("deletes a reused conversation when keepConversation is explicitly false", async () => {
    for await (const _ of tencentProvider.chat(
      fakeAuth,
      [{ role: "user", content: "bye" }],
      { conversationId: "dcn-existing", keepConversation: false },
    )) {
      /* drain */
    }
    expect(generated).toBe(0);
    expect(deleted).toEqual([{ conversationId: "dcn-existing" }]);
  });
});
