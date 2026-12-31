import { describe, expect, it } from "vitest";
import type { AuthData, ChatOptions, ProviderDefinition } from "../src/core/types.js";
import type { ProviderEvent } from "../src/core/architecture-types.js";
import { eventsToDeltas } from "../src/core/provider-events.js";
import {
  authToCredential,
  capabilitiesFor,
  chunksToEvents,
  credentialToAuth,
  legacyToAdapter,
} from "../src/providers/adapter-bridge.js";

describe("adapter-bridge", () => {
  it("round-trips auth.token through authToCredential and credentialToAuth", () => {
    const auth: AuthData = {
      provider: "kimi",
      origin: "https://www.kimi.com",
      cookies: { sid: "cookie-1" },
      token: "tok-secret-123",
      headers: { "user-agent": "test-ua" },
      meta: { extra: "kept" },
      capturedAt: "2026-12-27T00:00:00.000Z",
    };

    const cred = authToCredential(auth);
    expect(cred.kind).toBe("mixed");
    expect(cred.meta?.token).toBe("tok-secret-123");

    const back = credentialToAuth(cred);
    expect(back.token).toBe("tok-secret-123");
    expect(back.origin).toBe("https://www.kimi.com");
    expect(back.cookies).toEqual({ sid: "cookie-1" });
    expect(back.meta?.extra).toBe("kept");

    const bearerOnly = authToCredential({ ...auth, cookies: {} });
    expect(bearerOnly.kind).toBe("bearer");
    expect(credentialToAuth(bearerOnly).token).toBe("tok-secret-123");
  });

  it("exposes reasoning and context capabilities for tencent, mistral, and meta", () => {
    expect(capabilitiesFor("tencent")).toMatchObject({
      reasoning: "separate-channel",
      deepThinkToggle: true,
      contextTokens: 128_000,
    });
    expect(capabilitiesFor("mistral")).toMatchObject({
      reasoning: "separate-channel",
      contextTokens: 128_000,
    });
    expect(capabilitiesFor("meta")).toMatchObject({
      reasoning: "separate-channel",
      deepThinkToggle: true,
      contextTokens: 128_000,
    });
  });

  it("forwards explicit thinking: false and webSearch: false through sendMessage", async () => {
    const seen: ChatOptions[] = [];
    const fakeProvider: ProviderDefinition = {
      id: "meta",
      name: "Meta Test",
      loginUrl: "https://www.meta.ai/",
      models: ["llama-4"],
      defaultModel: "llama-4",
      isLoggedIn: async () => true,
      capture: async () => ({
        provider: "meta",
        origin: "https://www.meta.ai",
        cookies: {},
        capturedAt: new Date().toISOString(),
      }),
      validate: async () => undefined,
      async *chat(_auth, _messages, opts) {
        seen.push(opts);
        yield { content: "ok" };
      },
    };

    const adapter = legacyToAdapter(fakeProvider);
    const cred = authToCredential({
      provider: "meta",
      origin: "https://www.meta.ai",
      cookies: {},
      capturedAt: new Date().toISOString(),
    });
    const controller = new AbortController();

    const drain = async (
      handleOpts: { thinking?: boolean; webSearch?: boolean },
      flags?: { think?: boolean; search?: boolean },
    ) => {
      const handle = await adapter.createConversation(cred, { model: "llama-4", ...handleOpts });
      for await (const _ of adapter.sendMessage(cred, handle, { text: "hi", flags }, controller.signal)) {
        /* drain */
      }
    };

    await drain({ thinking: true, webSearch: true }, { think: false, search: false });
    await drain({ thinking: false, webSearch: false });
    await drain({});

    expect(seen[0]?.thinking).toBe(false);
    expect(seen[0]?.webSearch).toBe(false);
    expect(seen[1]?.thinking).toBe(false);
    expect(seen[1]?.webSearch).toBe(false);
    expect("thinking" in seen[2]!).toBe(false);
    expect("webSearch" in seen[2]!).toBe(false);
  });

  it("does not double-wrap already rendered <tool_result> messages in internalToLegacy", async () => {
    const seen: Array<Array<{ role: string; content: string }>> = [];
    const fakeProvider: ProviderDefinition = {
      id: "deepseek",
      name: "DeepSeek Test",
      loginUrl: "https://chat.deepseek.com/",
      models: ["deepseek-chat"],
      defaultModel: "deepseek-chat",
      isLoggedIn: async () => true,
      capture: async () => ({ provider: "deepseek", origin: "https://chat.deepseek.com", cookies: {}, capturedAt: new Date().toISOString() }),
      validate: async () => undefined,
      async *chat(_auth, messages) {
        seen.push(messages);
        yield { content: "ok" };
      },
    };
    const adapter = legacyToAdapter(fakeProvider);
    const cred = authToCredential({ provider: "deepseek", origin: "https://chat.deepseek.com", cookies: {}, capturedAt: new Date().toISOString() });
    const handle = await adapter.createConversation(cred, { model: "deepseek-chat" });
    for await (const _ of adapter.sendMessage(
      cred,
      handle,
      {
        text: "",
        messages: [
          { role: "tool", content: '  <tool_result id="call_1" name="memory_list">\n[]\n</tool_result>' },
          { role: "tool", toolCallId: "call_2", name: "read_file", content: "raw" },
        ],
      },
      new AbortController().signal,
    )) { /* drain */ }

    expect(seen[0]![0]!.role).toBe("user");
    expect(seen[0]![0]!.content.match(/<tool_result/g)).toHaveLength(1);
    expect(seen[0]![0]!.content).not.toContain('id="" name=""');
    expect(seen[0]![1]!.content).toBe('<tool_result id="call_2" name="read_file">\nraw\n</tool_result>');
  });

  it("marks confirmed remoteSession providers, emits message-id without leaking content, and guards synthetic conv_ ids", async () => {
    expect(capabilitiesFor("deepseek").remoteSession).toBe(true);
    expect(capabilitiesFor("claude").remoteSession).toBe(true);
    expect(capabilitiesFor("tencent").remoteSession).toBe(true);
    expect(capabilitiesFor("kimi").remoteSession).toBe(true);
    expect(capabilitiesFor("grok").remoteSession).toBe(true);
    expect(capabilitiesFor("mimo").remoteSession).toBeUndefined();
    expect(capabilitiesFor("gemini").remoteSession).toBeUndefined();
    expect(capabilitiesFor("mistral").remoteSession).toBeUndefined();

    const events: ProviderEvent[] = [];
    for await (const ev of chunksToEvents((async function* () {
      yield { content: "hi" };
      yield { content: "", session: { conversationId: "ds_123", parentMessageId: 4 } };
      yield { content: "", session: { conversationId: "ds_123" } };
    })())) {
      events.push(ev);
    }
    expect(events).toContainEqual({ type: "message-id", id: "4", conversationId: "ds_123" });
    expect(events).toContainEqual({ type: "message-id", id: "", conversationId: "ds_123" });

    const deltas = [];
    for await (const d of eventsToDeltas((async function* () { yield* events; })())) {
      deltas.push(d);
    }
    expect(deltas.map((d) => d.content).filter(Boolean)).toEqual(["hi"]);

    const seenOpts: ChatOptions[] = [];
    const fakeDeepseek: ProviderDefinition = {
      id: "deepseek",
      name: "DeepSeek Test",
      loginUrl: "https://chat.deepseek.com/",
      models: ["deepseek-chat"],
      defaultModel: "deepseek-chat",
      isLoggedIn: async () => true,
      capture: async () => ({ provider: "deepseek", origin: "https://chat.deepseek.com", cookies: {}, capturedAt: new Date().toISOString() }),
      validate: async () => undefined,
      async *chat(_auth, _messages, opts) {
        seenOpts.push(opts);
        yield { content: "ok" };
      },
    };
    const adapter = legacyToAdapter(fakeDeepseek);
    const cred = authToCredential({ provider: "deepseek", origin: "https://chat.deepseek.com", cookies: {}, capturedAt: new Date().toISOString() });
    const synthetic = await adapter.createConversation(cred, { model: "deepseek-chat" });
    for await (const _ of adapter.sendMessage(cred, synthetic, { text: "t1" }, new AbortController().signal)) { /* drain */ }
    for await (const _ of adapter.sendMessage(
      cred,
      { ...synthetic, id: "ds_real_9", parentMessageId: "2" },
      { text: "t2" },
      new AbortController().signal,
    )) { /* drain */ }
    for await (const _ of adapter.sendMessage(
      cred,
      { ...synthetic, keepConversation: true },
      { text: "t1-keep" },
      new AbortController().signal,
    )) { /* drain */ }

    expect(seenOpts[0]?.conversationId).toBeUndefined();
    expect(seenOpts[0]?.keepConversation).toBeUndefined();
    expect(seenOpts[1]?.conversationId).toBe("ds_real_9");
    expect(seenOpts[1]?.parentMessageId).toBe("2");
    expect(seenOpts[1]?.keepConversation).toBe(true);
    expect(seenOpts[2]?.conversationId).toBeUndefined();
    expect(seenOpts[2]?.keepConversation).toBe(true);
  });
});
