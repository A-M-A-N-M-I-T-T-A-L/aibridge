import { describe, expect, it } from "vitest";
import path from "node:path";
import {
  DeepSeekStreamParser,
  deepseekProvider,
  extractDeepSeekToken,
  foldHistory,
} from "../src/providers/deepseek.js";
import { findLocalPowWasm, resolvePowWasmCandidates } from "../src/providers/deepseek/pow.js";

/**
 * Raw block reproduced from research/providers/deepseek.md §3 — exact frame
 * shapes the verified parser reads (values illustrative there).
 */
const frames: unknown[] = [
  { p: "response/metadata", v: { response: { message_id: 171, content: "Reply" } } },
  { p: "response/fragments", v: [{ type: "THINK", content: "Thinking about" }] },
  { p: "response/fragments", v: "the problem..." },
  { p: "fragments", o: "APPEND", v: { type: "REASONING", content: "more thought" } },
  { p: "response/fragments/-1/content", v: " more text" },
  { p: "response/fragments", v: { type: "RESPONSE", content: "Answer" } },
  { p: "response/content", v: " tail text" },
  { p: "response/fragments", v: { type: "SEARCH", content: "searching…" } },
  { p: "response/finish_reason", v: "stop" },
  { p: "response/status", v: "FINISHED" },
  { p: "response/done" },
];

describe("deepseek stream parser", () => {
  it("classifies fragments THINK/REASONING as reasoning, RESPONSE/SEARCH as content", () => {
    const parser = new DeepSeekStreamParser();
    let content = "";
    let reasoning = "";
    let messageId: number | null = null;
    for (const f of frames as never[]) {
      for (const chunk of parser.feed(f as never)) {
        if (chunk.content) content += chunk.content;
        if (chunk.reasoning) reasoning += chunk.reasoning;
      }
      if (parser.messageId != null) messageId = parser.messageId;
    }
    expect(messageId).toBe(171);
    expect(parser.finished).toBe(true);
    // fragments carry the answer once present (RESPONSE then SEARCH)
    expect(content).toContain("Answer");
    expect(content).toContain("searching");
    expect(reasoning).toContain("Thinking about");
    expect(reasoning).toContain("the problem...");
    expect(reasoning).toContain("more thought");
    expect(reasoning).toContain(" more text");
  });

  it("uses the content channel when no fragments arrive", () => {
    const parser = new DeepSeekStreamParser();
    let content = "";
    for (const chunk of parser.feed({ p: "response/content", v: "standalone text" })) {
      content += chunk.content ?? "";
    }
    expect(content).toBe("standalone text");
  });

  it("surfaces error frames as failures", () => {
    const parser = new DeepSeekStreamParser();
    expect(() => parser.feed({ type: "error", content: "boom" } as never)).toThrow(/boom/);
  });

  it("appends bare {\"v\":\"...\"} continuation frames to the last fragment", () => {
    const parser = new DeepSeekStreamParser();
    let content = "";
    const live = [
      { p: "response/fragments", v: [{ type: "RESPONSE", content: "D" }] },
      { v: "EEP" },
      { v: "SEE" },
      { v: "K" },
      { v: "_OK" },
    ];
    for (const f of live) {
      for (const chunk of parser.feed(f as never)) content += chunk.content ?? "";
    }
    expect(content).toBe("DEEPSEEK_OK");
  });
});

describe("deepseek history folding", () => {
  it("passes single user messages through", () => {
    expect(foldHistory([{ role: "user", content: "q" }])).toBe("q");
  });
  it("labels non-user roles", () => {
    const out = foldHistory([
      { role: "system", content: "sys" },
      { role: "user", content: "u" },
      { role: "assistant", content: "a" },
      { role: "user", content: "u2" },
    ]);
    expect(out).toBe("[SYSTEM]: sys\n\nu\n\n[ASSISTANT]: a\n\nu2");
  });
});

describe("deepseek PoW wasm resolution", () => {
  it("resolves bundled assets/deepseek-pow.wasm relative to module location even outside repo cwd", () => {
    const origCwd = process.cwd();
    const candidates = resolvePowWasmCandidates();
    expect(candidates.some((p) => p.endsWith(path.join("assets", "deepseek-pow.wasm")))).toBe(true);
    try {
      process.chdir(path.parse(origCwd).root);
      const found = findLocalPowWasm();
      expect(found).toBeDefined();
      expect(found?.endsWith("deepseek-pow.wasm")).toBe(true);
    } finally {
      process.chdir(origCwd);
    }
  });
});

describe("deepseek login token validation", () => {
  const validToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.valid-token-value";
  const fakePage = (url: string, raw: string | null) => ({
    url: () => url,
    evaluate: async () => raw,
    goto: async () => {},
    content: async () => "",
    close: async () => {},
  });

  it("rejects signed-out JSON wrappers, placeholders, and short strings", () => {
    expect(extractDeepSeekToken(null)).toBeNull();
    expect(extractDeepSeekToken("")).toBeNull();
    expect(extractDeepSeekToken("null")).toBeNull();
    expect(extractDeepSeekToken("undefined")).toBeNull();
    expect(extractDeepSeekToken("{}")).toBeNull();
    expect(extractDeepSeekToken('{"value":null,"__version":"0"}')).toBeNull();
    expect(extractDeepSeekToken('{"value":"","__version":"0"}')).toBeNull();
    expect(extractDeepSeekToken("too-short")).toBeNull();
    expect(extractDeepSeekToken(validToken)).toBe(validToken);
    expect(extractDeepSeekToken(JSON.stringify({ value: validToken, __version: "0" }))).toBe(
      validToken,
    );
  });

  it("returns false on /sign_in and when userToken has null value, true for valid token on app", async () => {
    expect(
      await deepseekProvider.isLoggedIn(
        fakePage("https://chat.deepseek.com/sign_in", JSON.stringify({ value: validToken })) as never,
        null,
      ),
    ).toBe(false);
    expect(
      await deepseekProvider.isLoggedIn(
        fakePage("https://chat.deepseek.com/", '{"value":null,"__version":"0"}') as never,
        null,
      ),
    ).toBe(false);
    expect(
      await deepseekProvider.isLoggedIn(
        fakePage("https://chat.deepseek.com/", JSON.stringify({ value: validToken })) as never,
        null,
      ),
    ).toBe(true);
  });
});
