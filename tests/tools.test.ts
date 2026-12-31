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
    expect(prompt).toContain("DSML");
    expect(prompt).toContain("<function_calls>");
    expect(prompt).toContain("<invoke>");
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
    expect(prepared.messages[2]!.role).toBe("user");
    expect(prepared.messages[2]!.content).toContain("<tool_result");
    expect(prepared.toolIds.get("c1")).toBe("read_file");
  });

  it("strips tool protocol when tool_choice is none", () => {
    const req = normalizeRequest({ model: "m", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "none" });
    const prepared = prepareTools(req, { providerId: "longcat", model: "m" });
    expect(prepared.profile).toBeUndefined();
    expect(prepared.toolPrompt).toBeUndefined();
  });

  it("rewrites assistant/tool messages through a profile without double-wrapping <tool_result>", async () => {
    const msg: InternalMessage = { role: "assistant", content: "calling", toolCalls: [{ id: "x", name: "read_file", arguments: "{\"path\":\"a\"}" }] };
    const rewritten = rewriteMessage(msg, FENCED_JSON_PROFILE, new Map(), new Set());
    expect(rewritten.content).toContain("```tool_call");
    expect(rewritten.toolCalls).toBeUndefined();

    const toolMsg: InternalMessage = { role: "tool", toolCallId: "call_1", name: "memory_list", content: "[]" };
    const rewrittenTool = rewriteMessage(toolMsg, XML_JSON_PROFILE, new Map(), new Set());
    expect(rewrittenTool.role).toBe("user");
    expect(rewrittenTool.content).toBe('<tool_result id="call_1" name="memory_list">\n[]\n</tool_result>');

    const { legacyToAdapter } = await import("../src/providers/adapter-bridge.js");
    const captured: Array<Array<{ role: string; content: string }>> = [];
    const adapter = legacyToAdapter({
      id: "deepseek",
      name: "DeepSeek Test",
      loginUrl: "https://chat.deepseek.com",
      models: ["deepseek-chat"],
      defaultModel: "deepseek-chat",
      isLoggedIn: async () => true,
      capture: async () => ({ provider: "deepseek", origin: "https://chat.deepseek.com", cookies: {}, capturedAt: new Date().toISOString() }),
      validate: async () => undefined,
      async *chat(_auth, messages) {
        captured.push(messages);
        yield { content: "ok" };
      },
    });
    const cred = authToCredential({ provider: "deepseek", origin: "https://chat.deepseek.com", cookies: {}, capturedAt: new Date().toISOString() });
    const conv = await adapter.createConversation(cred, { model: "deepseek-chat" });
    for await (const _ of adapter.sendMessage(cred, conv, { text: "", messages: [rewrittenTool] }, new AbortController().signal)) {
      /* drain */
    }
    const sent = captured[0]![0]!;
    expect(sent.role).toBe("user");
    expect(sent.content.match(/<tool_result/g)).toHaveLength(1);
    expect(sent.content).not.toContain('id="" name=""');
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

  it("includes cross-session memory guidance only when memory tools are present", () => {
    const withMem = renderToolPrompt(
      XML_JSON_PROFILE,
      [{ name: "memory_list", description: "list", parameters: { type: "object" } }],
      "auto",
    );
    expect(withMem).toContain("Memory tools store cross-session notes only");

    const withoutMem = renderToolPrompt(
      XML_JSON_PROFILE,
      [{ name: "read_file", description: "read", parameters: { type: "object" } }],
      "auto",
    );
    expect(withoutMem).not.toContain("Memory tools store cross-session notes only");
  });
});

describe("DSML & XML tool-call parsing", () => {
  const writeFileTool: ToolDefinition = {
    name: "write_file",
    description: "Write content to a file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" }, overwrite: { type: "boolean" } },
      required: ["path", "content"],
    },
  };
  const dsmlTools: ToolDefinition[] = [...tools, writeFileTool];
  const screenshotDsml =
    '< | | DSML | | calls> < | | DSML | | invoke name="write_file"> < | | DSML | | parameter name="path" string="true">hello.txt</ | | DSML | | parameter> < | | DSML | | parameter name="content" string="true">hello world </ | | DSML | | parameter> </ | | DSML | | invoke> </ | | DSML | | calls>';

  function splitEvery(text: string, size: number): string[] {
    const out: string[] = [];
    for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
    return out;
  }

  it("parses exact screenshot DSML string in single chunk and 1-3 char streaming splits without leaking", () => {
    for (const size of [screenshotDsml.length, 1, 2, 3]) {
      const p = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: dsmlTools, streamArguments: false });
      const out = drain(p, splitEvery(screenshotDsml, size));
      const text = out.filter((d) => d.content).map((d) => d.content).join("");
      expect(text).toBe("");
      expect(p.calls).toHaveLength(1);
      expect(p.calls[0]?.name).toBe("write_file");
      expect(JSON.parse(p.calls[0]!.arguments)).toEqual({ path: "hello.txt", content: "hello world " });
    }
  });

  it("parses fullwidth ｜ DeepSeek DSML calls with surrounding text", () => {
    const raw =
      'Sure.\n<｜DSML｜calls><｜DSML｜invoke name="read_file"><｜DSML｜parameter name="path" string="true">src/index.ts</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>\nDone.';
    const p = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: dsmlTools, streamArguments: false });
    const out = drain(p, splitEvery(raw, 2));
    const text = out.filter((d) => d.content).map((d) => d.content).join("");
    expect(text).toBe("Sure.\n\nDone.");
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]?.name).toBe("read_file");
    expect(JSON.parse(p.calls[0]!.arguments)).toEqual({ path: "src/index.ts" });
  });

  it("parses <|DSML|function_calls> and Anthropic <function_calls><invoke> formats", () => {
    const dsmlFn =
      '<|DSML|function_calls><|DSML|invoke name="read_file"><|DSML|parameter name="path" string="true">a.txt</|DSML|parameter></|DSML|invoke></|DSML|function_calls>';
    const p1 = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: dsmlTools, streamArguments: false });
    const out1 = drain(p1, splitEvery(dsmlFn, 3));
    expect(out1.filter((d) => d.content)).toEqual([]);
    expect(JSON.parse(p1.calls[0]!.arguments)).toEqual({ path: "a.txt" });

    const xmlFn =
      '<function_calls><invoke name="read_file"><parameter name="path">b.txt</parameter></invoke></function_calls>';
    const p2 = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: dsmlTools, streamArguments: false });
    const out2 = drain(p2, splitEvery(xmlFn, 2));
    expect(out2.filter((d) => d.content)).toEqual([]);
    expect(JSON.parse(p2.calls[0]!.arguments)).toEqual({ path: "b.txt" });

    const bareInvoke = '<invoke name="read_file"><parameter name="path">c.txt</parameter></invoke>';
    const p3 = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: dsmlTools, streamArguments: false });
    const out3 = drain(p3, splitEvery(bareInvoke, 2));
    expect(out3.filter((d) => d.content)).toEqual([]);
    expect(JSON.parse(p3.calls[0]!.arguments)).toEqual({ path: "c.txt" });
  });

  it("parses multiple invokes and decodes string=\"false\" JSON values with raw fallback", () => {
    const flexTool: ToolDefinition = {
      name: "flex",
      parameters: {
        type: "object",
        properties: {
          n: { type: "number" },
          flag: { type: "boolean" },
          obj: { type: "object" },
          arr: { type: "array" },
          raw: { type: "string" },
        },
        required: ["n", "flag", "obj", "arr", "raw"],
      },
    };
    const raw =
      '<|DSML|calls>' +
      '<|DSML|invoke name="read_file"><|DSML|parameter name="path" string="true">one.txt</|DSML|parameter></|DSML|invoke>' +
      '<|DSML|invoke name="flex">' +
      '<|DSML|parameter name="n" string="false">42</|DSML|parameter>' +
      '<|DSML|parameter name="flag" string="false">true</|DSML|parameter>' +
      '<|DSML|parameter name="obj" string="false">{"k":"v"}</|DSML|parameter>' +
      '<|DSML|parameter name="arr" string="false">[1,2]</|DSML|parameter>' +
      '<|DSML|parameter name="raw" string="false">not-json</|DSML|parameter>' +
      '</|DSML|invoke>' +
      '</|DSML|calls>';
    const p = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: [...dsmlTools, flexTool], streamArguments: false });
    const out = drain(p, [raw]);
    const indices = new Set(out.flatMap((d) => d.toolCalls ?? []).map((c) => c.index));
    expect([...indices].sort()).toEqual([0, 1]);
    expect(p.calls).toHaveLength(2);
    expect(JSON.parse(p.calls[0]!.arguments)).toEqual({ path: "one.txt" });
    expect(JSON.parse(p.calls[1]!.arguments)).toEqual({
      n: 42,
      flag: true,
      obj: { k: "v" },
      arr: [1, 2],
      raw: "not-json",
    });
  });

  it("holds ambiguous prefixes, flushes ordinary angle brackets, and never leaks invalid or unterminated DSML", () => {
    const p = new ToolStreamParser(XML_JSON_PROFILE, { knownTools: dsmlTools });
    expect(p.push("<")).toEqual([]);
    expect(p.push(" ")).toEqual([]);
    expect(p.push("b")).toEqual([{ content: "< b" }]);
    expect(p.push("< |")).toEqual([]);
    expect(p.push(" x")).toEqual([{ content: "< | x" }]);
    expect(p.push("<｜")).toEqual([]);
    expect(p.push("x")).toEqual([{ content: "<｜x" }]);
    expect(p.push("<function_calls")).toEqual([]);
    expect(p.push("_nope")).toEqual([{ content: "<function_calls_nope" }]);
    expect(p.push("<invoke")).toEqual([]);
    expect(p.push("r>ok")).toEqual([{ content: "<invoker>ok" }]);
    expect(p.push("<div>hi</div>")).toEqual([{ content: "<div>hi</div>" }]);
    expect(p.end()).toEqual([]);

    const invalids: string[] = [];
    const pBad = new ToolStreamParser(XML_JSON_PROFILE, {
      knownTools: dsmlTools,
      onInvalid: (reason) => invalids.push(reason),
    });
    const badOut = drain(pBad, ['<|DSML|calls><|DSML|invoke name="nope"></|DSML|invoke></|DSML|calls>']);
    expect(badOut).toEqual([]);
    expect(invalids).toHaveLength(1);

    const pUnclosed = new ToolStreamParser(XML_JSON_PROFILE, {
      knownTools: dsmlTools,
      onInvalid: (reason) => invalids.push(reason),
    });
    const unclosedOut = drain(pUnclosed, ['< | | DSML | | calls>< | | DSML | | invoke name="write_file">']);
    expect(unclosedOut).toEqual([]);
    expect(invalids).toHaveLength(2);
  });

  it("retries cleanly via ToolEmulatorImpl on invalid DSML without leaking markup", async () => {
    const emu = new ToolEmulatorImpl({ maxRepairRetries: 2 });
    const prepared = prepareTools(
      normalizeRequest({ model: "m", messages: [{ role: "user", content: "write" }], tools: dsmlTools, tool_choice: "required" }),
      { providerId: "deepseek", model: "deepseek-chat" },
    );
    let sends = 0;
    const bad: ProviderEvent[] = [
      { type: "text-delta", text: '<|DSML|calls><|DSML|invoke name="missing"></|DSML|invoke></|DSML|calls>' },
      { type: "done", reason: "stop" },
    ];
    const good: ProviderEvent[] = [
      { type: "text-delta", text: '<tool_call>{"name":"write_file","arguments":{"path":"a.txt","content":"ok"}}</tool_call>' },
      { type: "done", reason: "stop" },
    ];
    const resend = async function* () { sends++; yield* good; };
    const out: NormalizedDelta[] = [];
    for await (const d of emu.parseStream(async function* () { yield* bad; }(), prepared.profile!, prepared, resend)) out.push(d);
    expect(sends).toBe(1);
    expect(out.filter((d) => d.content?.includes("DSML"))).toEqual([]);
    expect(out.some((d) => d.toolCalls?.some((c) => c.function?.name === "write_file"))).toBe(true);
    expect(out.some((d) => d.finishReason === "tool_calls")).toBe(true);
  });

  it("includes cross-session memory guidance only when memory tools are present", () => {
    const withMem = renderToolPrompt(
      XML_JSON_PROFILE,
      [{ name: "memory_list", description: "list", parameters: { type: "object" } }],
      "auto",
    );
    expect(withMem).toContain("Memory tools store cross-session notes only");

    const withoutMem = renderToolPrompt(
      XML_JSON_PROFILE,
      [{ name: "read_file", description: "read", parameters: { type: "object" } }],
      "auto",
    );
    expect(withoutMem).not.toContain("Memory tools store cross-session notes only");
  });
});
