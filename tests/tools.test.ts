import { describe, it, expect } from "vitest";
import { XML_JSON_PROFILE, FENCED_JSON_PROFILE, getProfile } from "../src/tools/profiles.js";
import { renderToolPrompt, prepareTools, rewriteMessage, DESCRIBE_TOOL } from "../src/tools/render.js";
import { ToolStreamParser } from "../src/tools/parser.js";
import { repairJson, validateToolCall, fuzzyMatchTool, coerceToSchema } from "../src/tools/repair.js";
import { ToolEmulatorImpl } from "../src/tools/emulator.js";
import { normalizeRequest } from "../src/core/normalizer.js";
import type { ToolDefinition, InternalMessage, ProviderEvent } from "../src/core/architecture-types.js";
import type { NormalizedDelta, RouteTarget } from "../src/core/service-interfaces.js";
import { handleChat } from "../src/core/pipeline.js";
import { capabilitiesFor, authToCredential } from "../src/providers/adapter-bridge.js";

const tools: ToolDefinition[] = [
  { name: "read_file", description: "Read a file from disk", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "add_numbers", description: "Add two numbers", parameters: { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] } },
];

function drain(parser: ToolStreamParser, chunks: string[]): NormalizedDelta[] {
  const out: NormalizedDelta[] = [];
  for (const c of chunks) out.push(...parser.push(c));
  out.push(...parser.end());
  return out;
}

describe("tool profiles + rendering", () => {
  it("selects profiles and renders schemas / tool_choice", () => {
    expect(getProfile(undefined, "longcat", "longcat-chat").name).toBe("xml-json");
    expect(getProfile(undefined, "qwen", "qwen3-coder").name).toBe("fenced-json");
    const prompt = renderToolPrompt(XML_JSON_PROFILE, tools, "required");
    expect(prompt).toContain("You MUST call at least one tool.");
    expect(prompt).toContain("read_file");
    expect(prompt).toContain('<tool_call>');
  });

  it("tiers oversized tool sets and adds describe_tool", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `t${i}`, description: "x".repeat(120), parameters: { type: "object" } }));
    const prompt = renderToolPrompt(XML_JSON_PROFILE, many, "auto", 600);
    expect(prompt).toContain(DESCRIBE_TOOL);
    expect(prompt.length).toBeLessThan(5000);
  });

  it("injects the protocol into the first user message and rewrites history", () => {
    const req = normalizeRequest({
      model: "longcat/longcat-chat",
      messages: [
        { role: "user", content: "read it" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"/x\"}" } }] },
        { role: "tool", tool_call_id: "c1", name: "read_file", content: "hello" },
      ],
      tools,
    });
    const prepared = prepareTools(req, { providerId: "longcat", model: "longcat-chat" });
    expect(prepared.profile?.name).toBe("xml-json");
    expect(prepared.messages[0]!.content).toContain("Available tools:");
    expect(prepared.messages[1]!.content).toContain("<tool_call>");
    expect(prepared.messages[2]!.content).toContain("<tool_result");
    expect(prepared.toolIds.get("c1")).toBe("read_file");
  });

  it("strips tool protocol when tool_choice is none", () => {
    const req = normalizeRequest({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "none" });
    const prepared = prepareTools(req, { providerId: "longcat", model: "m" });
    expect(prepared.profile).toBeUndefined();
    expect(prepared.toolPrompt).toBeUndefined();
  });

  it("rewrites assistant/tool messages through a profile", () => {
    const msg: InternalMessage = { role: "assistant", content: "calling", toolCalls: [{ id: "x", name: "read_file", arguments: "{\"path\":\"a\"}" }] };
    const rewritten = rewriteMessage(msg, FENCED_JSON_PROFILE, new Map(), new Set());
    expect(rewritten.content).toContain("```tool_call");
    expect(rewritten.toolCalls).toBeUndefined();
  });
});

describe("streaming tool parser", () => {
  it("flushes plain text immediately and holds back only a tag prefix", () => {
    const p = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: tools });
    expect(p.push("hello ")).toEqual([{ content: "hello " }]);
    expect(p.push("<tool_ca")).toEqual([]);
    // prefix cannot match → held chars are released as ordinary text
    expect(p.push("Xll>not-a-tag")).toEqual([{ content: "<tool_caXll>not-a-tag" }]);
    expect(p.end()).toEqual([]);
  });

  it("parses a tool call split across arbitrary chunk boundaries", () => {
    const p = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: tools, streamArguments: false });
    const raw = 'Sure.\n<tool_call>\n{"name":"read_file","arguments":{"path":"/tmp/a"}}\n</tool_call>\nDone.';
    const out = drain(p, raw.match(/.{1,3}/gs)!);
    expect(out.filter((d) => d.content).map((d) => d.content).join("")).toContain("Sure.\n");
    const header = out.find((d) => d.toolCalls?.some((c) => c.function?.name));
    expect(header?.toolCalls?.[0]?.function?.name).toBe("read_file");
    expect(p.calls).toMatchObject([{ name: "read_file", arguments: '{"path":"/tmp/a"}' }]);
    expect(out.filter((d) => d.content).map((d) => d.content).join("")).toContain("Done.");
  });

  it("supports multiple parallel calls and streamed arguments", () => {
    const p = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: tools, streamArguments: true, chunkSize: 8 });
    const out = drain(p, [
      '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>',
      '<tool_call>{"name":"add_numbers","arguments":{"a":1,"b":2}}</tool_call>',
    ].join(""));
    const indices = new Set(out.flatMap((d) => d.toolCalls ?? []).map((c) => c.index));
    expect([...indices].sort()).toEqual([0, 1]);
    expect(p.calls.map((c) => c.name)).toEqual(["read_file", "add_numbers"]);
  });

  it("tolerates fences and repairs malformed JSON / coerces types", () => {
    const p = new ToolStreamParser(FENCED_JSON_PROFILE, { knownTools: tools, streamArguments: false });
    const out = drain(p, ['```tool_call\n{"name":"add_numbers","arguments":{"a":"5","b":2,}}\n```']);
    expect(p.calls).toMatchObject([{ name: "add_numbers", arguments: '{"a":5,"b":2}' }]);
    expect(out.some((d) => d.toolCalls)).toBe(true);
    expect(repairJson("{'a':1,}")?.value).toEqual({ a: 1 });
    expect(coerceToSchema({ n: "5" }, { type: "object", properties: { n: { type: "number" } } }).value).toEqual({ n: 5 });
    expect(coerceToSchema(["1", "2"], { type: "array", items: { type: "integer" } }).value).toEqual([1, 2]);
    expect(fuzzyMatchTool("read-file", tools)).toBe("read_file");
    expect(validateToolCall({ name: "nope", arguments: {} }, tools).ok).toBe(false);
    // Same tool name with a different schema must not reuse a stale cached validator.
    const toolV1: ToolDefinition = { name: "dyn", parameters: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } };
    const toolV2: ToolDefinition = { name: "dyn", parameters: { type: "object", properties: { b: { type: "integer" } }, required: ["b"] } };
    expect(validateToolCall({ name: "dyn", arguments: { a: "ok" } }, [toolV1]).ok).toBe(true);
    expect(validateToolCall({ name: "dyn", arguments: { b: 42 } }, [toolV2]).ok).toBe(true);
    expect(validateToolCall({ name: "dyn", arguments: { a: "ok" } }, [toolV2]).ok).toBe(false);
  });

  it("does not emit invalid calls as text so retries can be clean", () => {
    const p = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: tools, onInvalid: () => {} });
    const out = drain(p, ['<tool_call>{"name":"does_not_exist","arguments":{}}</tool_call>']);
    expect(out).toEqual([]);
    expect(p.calls).toHaveLength(0);
  });
});

describe("tool emulator + pipeline integration", () => {
  it("separates reasoning from tool parsing", async () => {
    const emu = new ToolEmulatorImpl({});
    const prepared = prepareTools(normalizeRequest({ model: "m", messages: [{ role: "user", content: "hi" }], tools }), { providerId: "longcat", model: "m" });
    const events: ProviderEvent[] = [
      { type: "reasoning-delta", text: "<tool_call>thinking about tools</tool_call>" },
      { type: "text-delta", text: '<tool_call>{"name":"read_file","arguments":{"path":"x"}}</tool_call>' },
      { type: "done", reason: "stop" },
    ];
    const out: NormalizedDelta[] = [];
    for await (const d of emu.parseStream(async function* () { yield* events; }(), prepared.profile!, prepared)) out.push(d);
    expect(out.some((d) => d.reasoning?.includes("thinking"))).toBe(true);
    expect(out.some((d) => d.toolCalls?.some((c) => c.function?.name === "read_file"))).toBe(true);
    expect(out.some((d) => d.content?.includes("<tool_call>"))).toBe(false);
  });

  it("retries with a corrective turn when the first response is malformed", async () => {
    const emu = new ToolEmulatorImpl({ maxRepairRetries: 2 });
    const prepared = prepareTools(normalizeRequest({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "required" }), { providerId: "longcat", model: "m" });
    let sends = 0;
    const bad: ProviderEvent[] = [{ type: "text-delta", text: "I cannot help" }, { type: "done", reason: "stop" }];
    const good: ProviderEvent[] = [{ type: "text-delta", text: '<tool_call>{"name":"read_file","arguments":{"path":"/ok"}}</tool_call>' }, { type: "done", reason: "stop" }];
    const resend = async function* () { sends++; yield* good; };
    const out: NormalizedDelta[] = [];
    for await (const d of emu.parseStream(async function* () { yield* bad; }(), prepared.profile!, prepared, resend)) out.push(d);
    expect(sends).toBe(1);
    expect(out.some((d) => d.toolCalls?.some((c) => c.function?.name === "read_file"))).toBe(true);
    expect(out.some((d) => d.finishReason === "tool_calls")).toBe(true);
  });

  it("drives the full pipeline with tool emulation enabled", async () => {
    const emu = new ToolEmulatorImpl({});
    const adapter = {
      id: "fake", displayName: "Fake", capabilities: capabilitiesFor("longcat"),
      auth: { loginSpec: { startUrl: "x", successWhen: [] }, validate: async () => ({ state: "ACTIVE" as const, valid: true }) },
      listModels: async () => [],
      createConversation: async () => ({ id: "c1", providerId: "fake", accountId: "a1" }),
      sendMessage: async function* () {
        yield { type: "text-delta", text: '<tool_call>{"name":"read_file","arguments":{"path":"/tmp"}}</tool_call>' } as ProviderEvent;
        yield { type: "done", reason: "stop" } as ProviderEvent;
      },
    };
    const target: RouteTarget = {
      providerId: "fake", accountId: "a1", model: "fake/m", adapter,
      credential: authToCredential({ provider: "fake", origin: "x", cookies: {}, capturedAt: new Date().toISOString() }),
      capabilities: adapter.capabilities,
    };
    const out: NormalizedDelta[] = [];
    for await (const d of handleChat(normalizeRequest({ model: "fake/m", messages: [{ role: "user", content: "read" }], tools, stream: true }), {
      tools: emu,
      router: { select: async () => target, onSuccess: () => {}, onFailure: () => {} },
    })) out.push(d);
    expect(out.some((d) => d.toolCalls?.some((c) => c.function?.name === "read_file"))).toBe(true);
    expect(out.some((d) => d.finishReason === "tool_calls")).toBe(true);
  });
});
