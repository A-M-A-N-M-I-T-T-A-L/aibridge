import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData, ChatMessage } from "../src/core/types.js";
import {
  CLAUDE_ORIGIN,
  CLAUDE_PARENT_SENTINEL,
  buildClaudePrompt,
  claudeProvider,
  mapClaudeStopReason,
  resetClaudeOrgCache,
  resolveClaudeOrg,
} from "../src/providers/claude.js";

const ORG = "11111111-2222-4333-8444-555555555555";

const fakeAuth: AuthData = {
  provider: "claude",
  origin: CLAUDE_ORIGIN,
  cookies: {
    sessionKey: "sk-ant-sid01-test",
    lastActiveOrg: ORG,
    "anthropic-device-id": "dev-test-uuid",
    cf_clearance: "cf-test",
  },
  meta: { orgId: ORG },
  capturedAt: new Date().toISOString(),
};

function authWithoutOrg(): AuthData {
  const { lastActiveOrg: _drop, ...cookies } = fakeAuth.cookies;
  return { ...fakeAuth, cookies, meta: {} };
}

const SSE_BODY = [
  "event: ping",
  'data: {"type":"ping"}',
  "",
  "event: conversation_ready",
  'data: {"type":"conversation_ready","is_temporary":true}',
  "",
  "event: message_start",
  `data: {"type":"message_start","message":{"uuid":"parent-1","model":"claude-sonnet-5","role":"assistant"}}`,
  "",
  "event: content_block_start",
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me "}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"think."}}',
  "",
  "event: content_block_stop",
  'data: {"type":"content_block_stop","index":0}',
  "",
  "event: content_block_start",
  'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"pong"}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"!"}}',
  "",
  "event: content_block_stop",
  'data: {"type":"content_block_stop","index":1}',
  "",
  "event: message_delta",
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
  "",
  "event: message_limit",
  'data: {"type":"message_limit","message_limit":{"type":"within_limit","windows":{"5h":{"utilization":0.07}}}}',
  "",
  "event: message_stop",
  'data: {"type":"message_stop"}',
  "",
].join("\n");

let created: unknown[] = [];
let deleted = 0;
let completionBody: Record<string, unknown> | null = null;
let completionHeaders: Record<string, string> = {};
let lastOrgStatus = 200;

const server = setupServer(
  http.get(`${CLAUDE_ORIGIN}/api/organizations`, () => {
    if (lastOrgStatus !== 200) return new HttpResponse("unauthorized", { status: lastOrgStatus });
    return HttpResponse.json([{ uuid: ORG, name: "Test Org", role: "owner" }]);
  }),
  http.post(`${CLAUDE_ORIGIN}/api/organizations/${ORG}/chat_conversations`, async ({ request }) => {
    created.push(await request.json());
    return HttpResponse.json({ uuid: (created.at(-1) as { uuid?: string })?.uuid });
  }),
  http.post(`${CLAUDE_ORIGIN}/api/organizations/${ORG}/chat_conversations/:conv/completion`, async ({ request }) => {
    completionBody = (await request.json()) as Record<string, unknown>;
    completionHeaders = Object.fromEntries(request.headers.entries());
    return new HttpResponse(SSE_BODY, { headers: { "content-type": "text/event-stream" } });
  }),
  http.delete(`${CLAUDE_ORIGIN}/api/organizations/${ORG}/chat_conversations/:conv`, () => {
    deleted++;
    return HttpResponse.json({ ok: true });
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
afterEach(() => {
  server.resetHandlers();
  created = [];
  deleted = 0;
  completionBody = null;
  completionHeaders = {};
  lastOrgStatus = 200;
  resetClaudeOrgCache();
});

describe("claude helpers", () => {
  it("flattens messages into a labelled prompt with a trailing assistant turn", () => {
    const msgs: ChatMessage[] = [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: "Say pong" },
    ];
    expect(buildClaudePrompt(msgs)).toBe(
      "[System]\nBe brief.\n\n[Human]\nHi\n\n[Assistant]\nHello\n\n[Human]\nSay pong\n\n[Assistant]\n",
    );
    expect(buildClaudePrompt([{ role: "user", content: "hi" }])).toBe("[Human]\nhi\n\n[Assistant]\n");
  });

  it("maps stop reasons", () => {
    expect(mapClaudeStopReason("end_turn")).toBe("stop");
    expect(mapClaudeStopReason("max_tokens")).toBe("length");
    expect(mapClaudeStopReason("refusal")).toBe("content_filter");
    expect(mapClaudeStopReason(undefined)).toBe("stop");
  });

  it("discovers the org via /api/organizations when metadata is missing", async () => {
    expect(await resolveClaudeOrg(authWithoutOrg())).toBe(ORG);
  });
});

describe("claude provider", () => {
  it("validate succeeds on /api/organizations and throws AuthExpiredError on 401", async () => {
    await expect(claudeProvider.validate(fakeAuth)).resolves.toBeUndefined();
    lastOrgStatus = 401;
    await expect(claudeProvider.validate(fakeAuth)).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("reports login from the page probe", async () => {
    const page = {
      url: () => "https://claude.ai/new",
      goto: async () => undefined,
      evaluate: async () => true,
      waitForTimeout: async () => undefined,
    };
    await expect(claudeProvider.isLoggedIn(page, null)).resolves.toBe(true);
    const signedOut = { ...page, evaluate: async () => false };
    await expect(claudeProvider.isLoggedIn(signedOut, null)).resolves.toBe(false);
    const otherSite = { ...page, url: () => "https://example.com/" };
    await expect(claudeProvider.isLoggedIn(otherSite, null)).resolves.toBe(false);
  });

  it("streams thinking_delta as reasoning and text_delta as content, then deletes the conversation", async () => {
    const chunks = [];
    for await (const c of claudeProvider.chat(
      fakeAuth,
      [{ role: "user", content: "Say exactly: pong" }],
      { model: "claude-sonnet-5", thinking: true },
    )) {
      chunks.push(c);
    }
    expect(chunks).toEqual([
      { reasoning: "Let me " },
      { reasoning: "think." },
      { content: "pong" },
      { content: "!" },
    ]);

    expect(created).toHaveLength(1);
    const c = created[0] as Record<string, unknown>;
    expect(c).toMatchObject({ name: "", model: "claude-sonnet-5" });
    expect(typeof c["uuid"]).toBe("string");

    expect(completionBody).toMatchObject({
      prompt: "[Human]\nSay exactly: pong\n\n[Assistant]\n",
      model: "claude-sonnet-5",
      parent_message_uuid: CLAUDE_PARENT_SENTINEL,
      thinking_mode: "auto",
      effort: "medium",
      rendering_mode: "messages",
      timezone: "UTC",
      locale: "en-US",
    });
    expect(completionBody?.["tools"]).toBeUndefined();
    expect(completionBody?.["turn_message_uuids"]).toMatchObject({
      human_message_uuid: expect.any(String),
      assistant_message_uuid: expect.any(String),
    });
    expect(completionHeaders["anthropic-client-platform"]).toBe("web_claude_ai");
    expect(completionHeaders["anthropic-device-id"]).toBe("dev-test-uuid");
    expect(completionHeaders["accept"]).toBe("text/event-stream");
    expect(deleted).toBe(1);

    // second call defaults thinking_mode to off
    completionBody = null;
    for await (const _ of claudeProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})) {
      /* drain */
    }
    expect(completionBody?.["thinking_mode"]).toBe("off");
    expect(completionBody?.["model"]).toBe("claude-sonnet-5");
  });

  it("throws on an SSE error event and still deletes the conversation", async () => {
    server.use(
      http.post(`${CLAUDE_ORIGIN}/api/organizations/${ORG}/chat_conversations/:conv/completion`, () =>
        new HttpResponse('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );
    await expect(async () => {
      for await (const _ of claudeProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})) {
        /* drain */
      }
    }).rejects.toThrow(/Overloaded/);
    expect(deleted).toBe(1);
  });

  it("surfaces 401 on completion as AuthExpiredError", async () => {
    server.use(
      http.post(`${CLAUDE_ORIGIN}/api/organizations/${ORG}/chat_conversations/:conv/completion`, () =>
        new HttpResponse("expired", { status: 401 }),
      ),
    );
    await expect(async () => {
      for await (const _ of claudeProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})) {
        /* drain */
      }
    }).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("capture reads cookies + org id from the page", async () => {
    const page = {
      url: () => "https://claude.ai/new",
      goto: async () => undefined,
      evaluate: async (fn: () => unknown) => {
        const src = fn.toString();
        if (src.includes("document.cookie")) return "lastActiveOrg=abc; anthropic-device-id=dev-1";
        return ORG;
      },
      waitForTimeout: async () => undefined,
    };
    const auth = await claudeProvider.capture(page, null);
    expect(auth.provider).toBe("claude");
    expect(auth.origin).toBe(CLAUDE_ORIGIN);
    expect(auth.cookies["anthropic-device-id"]).toBe("dev-1");
    expect(auth.meta?.["orgId"]).toBe(ORG);
  });

  it("keeps one stable anthropic-device-id across create, completion, and delete", async () => {
    const seenDeviceIds: string[] = [];
    server.use(
      http.post(`${CLAUDE_ORIGIN}/api/organizations/${ORG}/chat_conversations`, async ({ request }) => {
        seenDeviceIds.push(request.headers.get("anthropic-device-id") ?? "");
        const body = (await request.json()) as { uuid?: string };
        return HttpResponse.json({ uuid: body.uuid });
      }),
      http.post(`${CLAUDE_ORIGIN}/api/organizations/${ORG}/chat_conversations/:conv/completion`, ({ request }) => {
        seenDeviceIds.push(request.headers.get("anthropic-device-id") ?? "");
        return new HttpResponse(SSE_BODY, { headers: { "content-type": "text/event-stream" } });
      }),
      http.delete(`${CLAUDE_ORIGIN}/api/organizations/${ORG}/chat_conversations/:conv`, ({ request }) => {
        seenDeviceIds.push(request.headers.get("anthropic-device-id") ?? "");
        return HttpResponse.json({ ok: true });
      }),
    );
    const { ["anthropic-device-id"]: _drop, ...cookies } = fakeAuth.cookies;
    const noDeviceAuth: AuthData = { ...fakeAuth, cookies, meta: { orgId: ORG } };
    for await (const _ of claudeProvider.chat(noDeviceAuth, [{ role: "user", content: "hi" }], {})) {
      /* drain */
    }
    expect(seenDeviceIds).toHaveLength(3);
    expect(seenDeviceIds[0]).toBeTruthy();
    expect(seenDeviceIds[1]).toBe(seenDeviceIds[0]);
    expect(seenDeviceIds[2]).toBe(seenDeviceIds[0]);
  });

  it("supports native session reuse: keeps Turn 1 persistent, skips create/delete on Turn 2, chains parent_message_uuid", async () => {
    const t1 = [];
    for await (const c of claudeProvider.chat(
      fakeAuth,
      [{ role: "user", content: "Remember cedar." }],
      { keepConversation: true },
    )) {
      t1.push(c);
    }
    expect(created).toHaveLength(1);
    expect(deleted).toBe(0);
    const convId = (created[0] as { uuid: string }).uuid;
    expect(
      (completionBody?.["create_conversation_params"] as Record<string, unknown> | undefined)?.["is_temporary"],
    ).toBe(false);
    expect(t1.at(-1)).toEqual({
      content: "",
      session: { conversationId: convId, parentMessageId: "parent-1" },
    });

    const t2 = [];
    for await (const c of claudeProvider.chat(
      fakeAuth,
      [
        { role: "user", content: "Remember cedar." },
        { role: "assistant", content: "ok" },
        { role: "user", content: "What tree?" },
      ],
      { conversationId: convId, parentMessageId: "parent-1", keepConversation: true },
    )) {
      t2.push(c);
    }
    expect(created).toHaveLength(1);
    expect(deleted).toBe(0);
    expect(completionBody?.["parent_message_uuid"]).toBe("parent-1");
    expect(completionBody?.["create_conversation_params"]).toBeUndefined();
    expect(completionBody?.["prompt"]).toBe("[Human]\nWhat tree?\n\n[Assistant]\n");
    expect(t2.at(-1)).toEqual({
      content: "",
      session: { conversationId: convId, parentMessageId: "parent-1" },
    });
  });

  it("deletes a reused conversation when keepConversation is explicitly false", async () => {
    for await (const _ of claudeProvider.chat(
      fakeAuth,
      [{ role: "user", content: "bye" }],
      { conversationId: "existing-conv", parentMessageId: "p-1", keepConversation: false },
    )) {
      /* drain */
    }
    expect(created).toHaveLength(0);
    expect(deleted).toBe(1);
  });
});
