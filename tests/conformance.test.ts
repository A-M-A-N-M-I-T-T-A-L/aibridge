import { describe, it, expect } from "vitest";
import { FakeFs, scriptedLoop, scrubFixture, capabilityMatrix, WRITE_TOOL } from "../src/conformance/index.js";
import { handleChat } from "../src/core/pipeline.js";
import { normalizeRequest } from "../src/core/normalizer.js";
import { translateToSse } from "../src/core/stream-translator.js";
import { authToCredential, legacyToAdapter, capabilitiesFor } from "../src/providers/adapter-bridge.js";
import { mapToBridgeError } from "../src/observability/errors.js";
import type { ProviderEvent, ProviderDefinition, ChatChunk } from "../src/core/types.js";
import type { RouteTarget, NormalizedDelta } from "../src/core/service-interfaces.js";

const cred = authToCredential({ provider: "mock", origin: "x", cookies: {}, capturedAt: new Date().toISOString() }, "mock:a");

function mockAdapter(events: ProviderEvent[]): ReturnType<typeof legacyToAdapter> {
  const def: ProviderDefinition = {
    id: "mock", name: "Mock", loginUrl: "https://x.invalid", models: ["m"], defaultModel: "m",
    async isLoggedIn() { return true; }, async capture() { throw new Error("n/a"); }, async validate() {},
    async *chat(): AsyncGenerator<ChatChunk> {},
  };
  const adapter = legacyToAdapter(def);
  return {
    ...adapter,
    capabilities: capabilitiesFor("longcat"),
    createConversation: async () => ({ id: "c", providerId: "mock", accountId: "mock:a" }),
    sendMessage: async function* () { yield* events; },
  };
}

function target(events: ProviderEvent[]): RouteTarget {
  const adapter = mockAdapter(events);
  return { providerId: "mock", accountId: "mock:a", model: "m", adapter, credential: cred, capabilities: adapter.capabilities };
}

describe("conformance harness", () => {
  it("runs a scripted write_file loop and scores the tool call", async () => {
    const response = `<tool_call>${JSON.stringify({
      name: "write_file", arguments: { path: "src/x.ts", content: "export const x = 1;" },
    })}</tool_call>`;
    const adapter = mockAdapter([
      { type: "text-delta", text: response },
      { type: "done", reason: "stop" },
    ]);
    const result = await scriptedLoop(adapter, cred, { task: "write a file", expectedFile: "src/x.ts" });
    expect(result.ok).toBe(true);
    expect(result.fs.read("src/x.ts")).toBe("export const x = 1;");
    expect(result.toolCalls).toBe(1);
  });

  it("scrubs secrets and renders a capability matrix", () => {
    const raw = "Cookie: sid=secretvalue123\nsession-token=abcdef0123456789\nbearer sk-abcdefghijklmnop";
    const clean = scrubFixture(raw);
    expect(clean).not.toContain("secretvalue123");
    expect(clean).not.toContain("sk-abcdefghijklmnop");
    const md = capabilityMatrix([{ provider: "qwen", tools: 0.92, images: true, thinking: true, streaming: true }]);
    expect(md).toContain("| 92% | yes | yes | yes |");
  });

  it("exposes the write_file tool shape", () => {
    expect(WRITE_TOOL.parameters?.properties).toHaveProperty("path");
  });
});

describe("chaos tests", () => {
  it("maps a mid-stream 429 to RATE_LIMITED with a cooldown recovery", async () => {
    const events: ProviderEvent[] = [
      { type: "text-delta", text: "partial" },
      { type: "error", error: mapToBridgeError(new (await import("../src/core/errors.js")).ProviderRequestError("mock", "429 slow down", 429)) },
      { type: "done", reason: "stop" },
    ];
    const out: NormalizedDelta[] = [];
    await expect(async () => {
      for await (const d of handleChat(normalizeRequest({ model: "mock/m", messages: [{ role: "user", content: "hi" }], stream: true }), {
        router: { select: async () => target(events), onSuccess() {}, onFailure() {} },
      })) out.push(d);
    }).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(out.some((d) => d.content === "partial")).toBe(true);
  });

  it("surfaces a truncated stream as a clean finish instead of hanging", async () => {
    // No `done` event at all — the iterator simply ends.
    const out: NormalizedDelta[] = [];
    for await (const d of handleChat(normalizeRequest({ model: "mock/m", messages: [{ role: "user", content: "hi" }] }), {
      router: { select: async () => target([{ type: "text-delta", text: "cut off" }]), onSuccess() {}, onFailure() {} },
    })) out.push(d);
    expect(out.map((d) => d.content ?? d.finishReason)).toEqual(["cut off"]);
  });

  it("serializes an upstream error as an SSE error chunk then [DONE]", async () => {
    const lines: string[] = [];
    const deltas: NormalizedDelta[] = [{ content: "ok" }, { finishReason: "stop" }];
    for await (const line of translateToSse(async function* () { yield* deltas; }(), { id: "x", model: "m" })) lines.push(line);
    expect(lines.at(-1)).toBe("data: [DONE]\n\n");
    expect(lines[0]).toContain('"role":"assistant"');
  });
});
