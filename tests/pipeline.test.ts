import { describe, it, expect } from "vitest";
import { normalizeRequest } from "../src/core/normalizer.js";
import {
  translateToSse,
  accumulateDeltas,
  completePayload,
  chunksFromDelta,
  roleChunk,
  finishChunk,
  usageChunk,
  KEEP_ALIVE_LINE,
  DONE_LINE,
} from "../src/core/stream-translator.js";
import { eventsToDeltas } from "../src/core/provider-events.js";
import { handleChat } from "../src/core/pipeline.js";
import { capabilitiesFor, authToCredential, credentialToAuth, legacyToAdapter } from "../src/providers/adapter-bridge.js";
import { getProvider } from "../src/core/registry.js";
import { BridgeError } from "../src/observability/errors.js";
import type { ProviderEvent } from "../src/core/architecture-types.js";
import type { NormalizedDelta, RouteTarget } from "../src/core/service-interfaces.js";

describe("normalizer", () => {
  it("coerces legacy functions/function_call and multimodal parts", () => {
    const req = normalizeRequest({
      model: "longcat/longcat-chat",
      messages: [
        { role: "user", content: [
          { type: "text", text: "describe" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
        ] },
        { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", name: "read", content: "ok" },
      ],
      functions: [{ name: "read", description: "read a file", parameters: { type: "object" } }],
      function_call: { name: "read" },
      stream: true,
    });
    expect(req.tools?.[0]?.name).toBe("read");
    expect(req.toolChoice).toEqual({ function: { name: "read" } });
    expect(req.messages[0]?.parts?.some((p) => p.type === "image_url")).toBe(true);
    expect(req.messages[1]?.toolCalls?.[0]?.id).toBe("c1");
    expect(req.messages[2]?.role).toBe("tool");
    expect(req.stream).toBe(true);
  });

  it("rejects missing model / empty messages", () => {
    expect(() => normalizeRequest({ messages: [] })).toThrow(/model/);
    expect(() => normalizeRequest({ model: "x", messages: [] })).toThrow(/messages/);
  });
});

describe("stream translator", () => {
  it("emits role, content, reasoning, tool calls, finish, usage and [DONE]", async () => {
    const deltas: NormalizedDelta[] = [
      { reasoning: "thinking" },
      { content: "hello" },
      { toolCalls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{\"p\":" } }] },
      { toolCalls: [{ index: 0, function: { arguments: "1}" } }] },
      { usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8, estimated: true } },
      { finishReason: "tool_calls" },
    ];
    const lines: string[] = [];
    for await (const line of translateToSse(async function* () { yield* deltas; }(), {
      id: "id1", model: "longcat/longcat-chat", includeUsage: true,
    })) lines.push(line);
    expect(lines[0]).toContain('"role":"assistant"');
    const joined = lines.join("");
    expect(joined).toContain('"reasoning_content":"thinking"');
    expect(joined).toContain('"content":"hello"');
    expect(joined).toContain('"tool_calls"');
    expect(joined).toContain('"finish_reason":"tool_calls"');
    expect(joined).toContain('"estimated":true');
    expect(joined).toContain('"x_aibridge":{"usage_estimated":true}');
    expect(joined).not.toContain('x_webbridge');
    expect(lines.at(-1)).toBe(DONE_LINE);
  });

  it("emits keep-alive comments while the upstream stalls", async () => {
    let released = false;
    const slow = (async function* () {
      await new Promise<void>((r) => { const t = setInterval(() => { if (released) { clearInterval(t); r(); } }, 5); });
      yield { content: "late" } as NormalizedDelta;
    })();
    const lines: string[] = [];
    const it = translateToSse(slow, { id: "id2", model: "m", keepAliveMs: 15 })[Symbol.asyncIterator]();
    lines.push((await it.next()).value!); // role
    const next = await it.next();
    released = true;
    expect(next.value).toBe(KEEP_ALIVE_LINE);
    const next2 = await it.next();
    expect(next2.value).toContain('"content":"late"');
    await it.return?.();
  });

  it("supports inline/hidden reasoning and accumulates complete payloads", async () => {
    const state = { inlineOpen: false };
    const first = chunksFromDelta({ reasoning: "r" }, { id: "x", model: "m", reasoningOutput: "inline" }, state);
    expect(first[0]!.choices[0]!.delta.content).toBe("<think>r");
    const second = chunksFromDelta({ content: "a" }, { id: "x", model: "m", reasoningOutput: "inline" }, state);
    expect(second[0]!.choices[0]!.delta.content).toBe("</think>\na");
    expect(chunksFromDelta({ reasoning: "r" }, { id: "x", model: "m", reasoningOutput: "hidden" }, { inlineOpen: false })).toEqual([]);

    const acc = await accumulateDeltas(async function* () {
      yield { content: "hi" }; yield { reasoning: "why" };
      yield { toolCalls: [{ index: 0, id: "c", function: { name: "f", arguments: "{" } }] };
      yield { toolCalls: [{ index: 0, function: { arguments: "}" } }] };
    }(), { reasoningOutput: "reasoning_content" });
    const payload = completePayload("i", "m", acc);
    expect(payload.object).toBe("chat.completion");
    expect(payload.choices[0]!.message.tool_calls).toMatchObject([{ id: "c", function: { arguments: "{}" } }]);
    expect(payload.choices[0]!.finish_reason).toBe("tool_calls");
    expect(roleChunk("i", "m").choices[0]!.delta.role).toBe("assistant");
    expect(finishChunk("i", "m").choices[0]!.finish_reason).toBe("stop");
    expect(usageChunk("i", "m", { promptTokens: 1, completionTokens: 2, totalTokens: 3 }).usage?.total_tokens).toBe(3);
    expect(usageChunk("i", "m", { promptTokens: 1, completionTokens: 2, totalTokens: 3, estimated: true }).x_aibridge?.usage_estimated).toBe(true);
  });
});

describe("adapter bridge + pipeline", () => {
  it("declares capabilities and converts credentials losslessly", () => {
    expect(capabilitiesFor("longcat").reasoning).toBe("separate-channel");
    expect(capabilitiesFor("gemini").contextTokens).toBe(1_000_000);
    const auth = { provider: "longcat", origin: "https://x", cookies: { a: "b" }, token: "t", capturedAt: new Date().toISOString(), headers: { "user-agent": "UA" } };
    const cred = authToCredential(auth);
    expect(cred.kind).toBe("mixed");
    const back = credentialToAuth(cred);
    expect(back.cookies).toEqual({ a: "b" });
    expect(back.headers?.["user-agent"]).toBe("UA");
    expect(legacyToAdapter(getProvider("longcat")!)?.capabilities.nativeTools).toBe(false);
  });

  it("maps provider events and runs the pipeline with an injected router", async () => {
    const events: ProviderEvent[] = [
      { type: "text-delta", text: "A" },
      { type: "reasoning-delta", text: "R" },
      { type: "done", reason: "stop" },
    ];
    const adapter = {
      id: "fake", displayName: "Fake", capabilities: capabilitiesFor("longcat"),
      auth: { loginSpec: { startUrl: "x", successWhen: [] }, validate: async () => ({ state: "ACTIVE" as const, valid: true }) },
      listModels: async () => [],
      createConversation: async () => ({ id: "c1", providerId: "fake", accountId: "a1" }),
      sendMessage: async function* () { yield* events; },
    };
    const target: RouteTarget = {
      providerId: "fake", accountId: "a1", model: "fake/m", adapter,
      credential: authToCredential({ provider: "fake", origin: "x", cookies: {}, capturedAt: new Date().toISOString() }),
      capabilities: adapter.capabilities,
    };
    const deltas: NormalizedDelta[] = [];
    const result = await handleChat(normalizeRequest({ model: "fake/m", messages: [{ role: "user", content: "hi" }], stream: true }), {
      router: { select: async () => target, onSuccess: () => {}, onFailure: () => {} },
    });
    for await (const d of result) deltas.push(d);
    expect(deltas.map((d) => d.content ?? d.reasoning ?? d.finishReason)).toEqual(["A", "R", "stop"]);
  });

  it("converts done/error events into deltas and throws BridgeError on error", async () => {
    const out: NormalizedDelta[] = [];
    for await (const d of eventsToDeltas(async function* () {
      yield { type: "done", reason: "filtered" };
    }())) out.push(d);
    expect(out[0]!.finishReason).toBe("content_filter");
    await expect(async () => {
      for await (const _ of eventsToDeltas(async function* () {
        yield { type: "error", error: new BridgeError("TIMEOUT", "slow") };
      }())) { /* drain */ }
    }).rejects.toThrow(/slow/);
  });

  it("sends full conversation history on Turn 2 for stateless adapters without duplicating committed turns", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { SessionServiceImpl } = await import("../src/sessions/manager.js");
    const { ToolEmulatorImpl } = await import("../src/tools/emulator.js");
    const { getSessionState } = await import("../src/sessions/store.js");
    const prevHome = process.env.AIBRIDGE_HOME;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-pipeline-"));
    process.env.AIBRIDGE_HOME = tmp;
    try {
      const seenMessages: Array<Array<{ role: string; content: string }>> = [];
      const seenTexts: string[] = [];
      const adapter = {
        id: "fake", displayName: "Fake",
        capabilities: { ...capabilitiesFor("meta"), messageTree: false },
        auth: { loginSpec: { startUrl: "x", successWhen: [] }, validate: async () => ({ state: "ACTIVE" as const, valid: true }) },
        listModels: async () => [],
        createConversation: async () => ({ id: "c1", providerId: "fake", accountId: "fake:default" }),
        sendMessage: async function* (_cred: unknown, _conv: unknown, msg: { text: string; messages?: Array<{ role: string; content: string }> }) {
          seenTexts.push(msg.text);
          seenMessages.push(msg.messages ?? []);
          yield { type: "text-delta" as const, text: seenMessages.length === 1 ? "I remember blue." : "Blue!" };
          yield { type: "done" as const, reason: "stop" as const };
        },
      };
      const target: RouteTarget = {
        providerId: "fake", accountId: "fake:default", model: "fake/m", adapter,
        credential: authToCredential({ provider: "fake", origin: "x", cookies: {}, capturedAt: new Date().toISOString() }),
        capabilities: adapter.capabilities,
      };
      const sessions = new SessionServiceImpl();
      const tools = new ToolEmulatorImpl();
      const router = { select: async () => target, onSuccess: () => {}, onFailure: () => {} };

      const turn1 = handleChat(
        normalizeRequest({ model: "fake/m", messages: [{ role: "user", content: "My favorite color is blue." }], stream: true }),
        { router, sessions, tools },
      );
      for await (const _ of turn1) { /* drain */ }

      const turn2 = handleChat(
        normalizeRequest({
          model: "fake/m",
          messages: [
            { role: "user", content: "My favorite color is blue." },
            { role: "assistant", content: "I remember blue." },
            { role: "user", content: "What is my favorite color?" },
          ],
          stream: true,
        }),
        { router, sessions, tools },
      );
      for await (const _ of turn2) { /* drain */ }

      expect(seenMessages[1]?.map(({ role, content }) => ({ role, content }))).toEqual([
        { role: "user", content: "My favorite color is blue." },
        { role: "assistant", content: "I remember blue." },
        { role: "user", content: "What is my favorite color?" },
      ]);
      expect(seenTexts[1]).toContain("My favorite color is blue.");
      expect(seenTexts[1]).toContain("I remember blue.");
      expect(seenTexts[1]).toContain("What is my favorite color?");
      const state = await getSessionState();
      const allSessions = Object.values(state.sessions);
      expect(allSessions).toHaveLength(1);
      expect(allSessions[0]!.turns.map((t) => t.content)).toEqual([
        "My favorite color is blue.",
        "I remember blue.",
        "What is my favorite color?",
        "Blue!",
      ]);
    } finally {
      if (prevHome === undefined) delete process.env.AIBRIDGE_HOME;
      else process.env.AIBRIDGE_HOME = prevHome;
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it("reuses remoteConversationId across 3 tool-enabled turns for remoteSession providers without repeating tool prompt or language note", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { SessionServiceImpl } = await import("../src/sessions/manager.js");
    const { ToolEmulatorImpl } = await import("../src/tools/emulator.js");
    const { getSessionState } = await import("../src/sessions/store.js");
    const prevHome = process.env.AIBRIDGE_HOME;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-remote-"));
    process.env.AIBRIDGE_HOME = tmp;
    try {
      const memoryTool = {
        type: "function" as const,
        function: { name: "memory_list", description: "List saved memories", parameters: { type: "object", properties: {} } },
      };
      const calls: Array<{
        convId: string;
        parentMessageId?: string;
        keepConversation?: boolean;
        messages: Array<{ role: string; content: string }>;
      }> = [];
      let turnNo = 0;
      const adapter = {
        id: "deepseek",
        displayName: "DeepSeek Fake",
        capabilities: { ...capabilitiesFor("deepseek"), remoteSession: true, messageTree: false },
        auth: { loginSpec: { startUrl: "x", successWhen: [] }, validate: async () => ({ state: "ACTIVE" as const, valid: true }) },
        listModels: async () => [],
        createConversation: async () => ({ id: `conv_synth_${turnNo}`, providerId: "deepseek", accountId: "deepseek:default" }),
        sendMessage: async function* (
          _cred: unknown,
          conv: { id: string; parentMessageId?: string; keepConversation?: boolean },
          msg: { text: string; messages?: Array<{ role: string; content: string }> },
        ) {
          turnNo++;
          calls.push({
            convId: conv.id,
            parentMessageId: conv.parentMessageId,
            keepConversation: conv.keepConversation,
            messages: msg.messages ?? [],
          });
          if (turnNo === 1) {
            yield { type: "text-delta" as const, text: '<tool_call>\n{"name":"memory_list","arguments":{}}\n</tool_call>' };
            yield { type: "message-id" as const, id: "2", conversationId: "ds_remote_1" };
          } else if (turnNo === 2) {
            yield { type: "text-delta" as const, text: "You have 0 memories." };
            yield { type: "message-id" as const, id: "4", conversationId: "ds_remote_1" };
          } else {
            yield { type: "text-delta" as const, text: "Happy to help!" };
            yield { type: "message-id" as const, id: "6", conversationId: "ds_remote_1" };
          }
          yield { type: "done" as const, reason: "stop" as const };
        },
      };
      const target: RouteTarget = {
        providerId: "deepseek",
        accountId: "deepseek:default",
        model: "deepseek-chat",
        adapter,
        credential: authToCredential({ provider: "deepseek", origin: "https://chat.deepseek.com", cookies: {}, capturedAt: new Date().toISOString() }),
        capabilities: adapter.capabilities,
      };
      const sessions = new SessionServiceImpl();
      const tools = new ToolEmulatorImpl();
      const router = { select: async () => target, onSuccess: () => {}, onFailure: () => {} };

      // Turn 1: existing system message gets CN language note merged into ONE system block + tool prompt on user msg
      const t1 = handleChat(
        normalizeRequest({
          model: "deepseek/deepseek-chat",
          tools: [memoryTool],
          messages: [
            { role: "system", content: "You are concise." },
            { role: "user", content: "List my memories." },
          ],
          stream: true,
        }),
        { router, sessions, tools },
      );
      const t1Deltas: NormalizedDelta[] = [];
      for await (const d of t1) t1Deltas.push(d);
      expect(t1Deltas.some((d) => d.toolCalls?.[0]?.function?.name === "memory_list")).toBe(true);

      // Turn 2: tool result delta only, continuing ds_remote_1 from parentMessageId "2"
      const t2 = handleChat(
        normalizeRequest({
          model: "deepseek/deepseek-chat",
          tools: [memoryTool],
          messages: [
            { role: "system", content: "You are concise." },
            { role: "user", content: "List my memories." },
            {
              role: "assistant",
              content: "",
              tool_calls: [{ id: "call_memory_list", type: "function", function: { name: "memory_list", arguments: "{}" } }],
            },
            { role: "tool", tool_call_id: "call_memory_list", name: "memory_list", content: "[]" },
          ],
          stream: true,
        }),
        { router, sessions, tools },
      );
      for await (const _ of t2) { /* drain */ }

      // Turn 3: follow-up user delta only, parentMessageId advances to "4"
      const t3 = handleChat(
        normalizeRequest({
          model: "deepseek/deepseek-chat",
          tools: [memoryTool],
          messages: [
            { role: "system", content: "You are concise." },
            { role: "user", content: "List my memories." },
            {
              role: "assistant",
              content: "",
              tool_calls: [{ id: "call_memory_list", type: "function", function: { name: "memory_list", arguments: "{}" } }],
            },
            { role: "tool", tool_call_id: "call_memory_list", name: "memory_list", content: "[]" },
            { role: "assistant", content: "You have 0 memories." },
            { role: "user", content: "Thanks!" },
          ],
          stream: true,
        }),
        { router, sessions, tools },
      );
      for await (const _ of t3) { /* drain */ }

      // Turn 1 assertions
      expect(calls[0]!.convId.startsWith("conv_")).toBe(true);
      expect(calls[0]!.keepConversation).toBe(true);
      expect(calls[0]!.messages.filter((m) => m.role === "system")).toHaveLength(1);
      expect(calls[0]!.messages[0]!.content).toContain("Reply in the same language");
      expect(calls[0]!.messages[0]!.content).toContain("You are concise.");
      expect(calls[0]!.messages[1]!.content).toContain("Available tools:");

      // Turn 2 assertions: CONTINUE with single tool_result, no repeated toolPrompt or language note
      expect(calls[1]!.convId).toBe("ds_remote_1");
      expect(calls[1]!.parentMessageId).toBe("2");
      expect(calls[1]!.keepConversation).toBe(true);
      expect(calls[1]!.messages).toHaveLength(1);
      expect(calls[1]!.messages[0]!.role).toBe("user");
      expect(calls[1]!.messages[0]!.content.match(/<tool_result/g)).toHaveLength(1);
      expect(calls[1]!.messages[0]!.content).not.toContain('id="" name=""');
      expect(calls[1]!.messages[0]!.content).not.toContain("Available tools:");
      expect(calls[1]!.messages[0]!.content).not.toContain("Reply in the same language");

      // Turn 3 assertions: CONTINUE with parentMessageId "4", delta only
      expect(calls[2]!.convId).toBe("ds_remote_1");
      expect(calls[2]!.parentMessageId).toBe("4");
      expect(calls[2]!.keepConversation).toBe(true);
      expect(calls[2]!.messages).toEqual([{ role: "user", content: "Thanks!" }]);

      // Session store reflects one continuous session with updated remote IDs
      const state = await getSessionState();
      const list = Object.values(state.sessions);
      expect(list).toHaveLength(1);
      expect(list[0]!.remoteConversationId).toBe("ds_remote_1");
      expect(list[0]!.lastRemoteMessageId).toBe("6");
      expect(list[0]!.turns).toHaveLength(7);
    } finally {
      if (prevHome === undefined) delete process.env.AIBRIDGE_HOME;
      else process.env.AIBRIDGE_HOME = prevHome;
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});
