import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ZaiStreamParser, splitThinking, zaiSignature, jwtPayloadOf } from "../src/providers/zai.js";

describe("zai signature", () => {
  it("is a stable 64-hex HMAC over the documented inputs", () => {
    const sig = zaiSignature({
      requestId: "11111111-2222-3333-4444-555555555555",
      timestampMs: 1719400000000,
      userId: "u-1",
      signaturePrompt: "Hello",
    });
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    // independent re-implementation of the documented recipe
    const bucket = Math.floor(1719400000000 / 300_000);
    const wKey = createHmac("sha256", "key-@@@@)))()((9))-xxxx&&&%%%%%").update(String(bucket)).digest("hex");
    const b64 = Buffer.from("Hello".trim(), "utf8").toString("base64");
    const data = `requestId,11111111-2222-3333-4444-555555555555,timestamp,1719400000000,user_id,u-1|${b64}|1719400000000`;
    expect(sig).toBe(createHmac("sha256", wKey).update(data).digest("hex"));
  });

  it("signature changes when the prompt changes", () => {
    const base = { requestId: "x", timestampMs: 1, userId: "u" };
    expect(zaiSignature({ ...base, signaturePrompt: "a" })).not.toBe(
      zaiSignature({ ...base, signaturePrompt: "b" }),
    );
  });

  it("jwt payload id decodes", () => {
    const jwt = `h.${Buffer.from(JSON.stringify({ id: "user-42" })).toString("base64url")}.s`;
    expect(jwtPayloadOf(jwt)).toEqual({ id: "user-42" });
  });
});

describe("zai thinking splitter", () => {
  it("extracts reasoning from <details> blocks and strips > quoting", () => {
    const raw = `<details type="thinking" open>\n> Let me\n> think\n</details>\n\nHello there.`;
    const { content, reasoning } = splitThinking(raw);
    expect(reasoning).toContain("Let me");
    expect(reasoning).toContain("think");
    expect(content).toContain("Hello there.");
  });

  it("passes plain text through untouched", () => {
    const { content, reasoning } = splitThinking("just text");
    expect(content).toBe("just text");
    expect(reasoning).toBe("");
  });
});

describe("zai stream parser (holdback)", () => {
  it("holds back tail runes until flush, then emits the rest", () => {
    const parser = new ZaiStreamParser(4);
    const text = "AAAABBBBCCCCDDDD"; // 16 chars
    let emitted = "";
    for (const c of parser.feed({ delta_content: text })) emitted += c.content ?? "";
    expect(emitted).toBe("AAAABBBBCCCC"); // 16 - holdback(4)
    const rest = parser.flush().map((c) => c.content ?? "").join("");
    expect(emitted + rest).toBe(text);
  });

  it("applies positional rewrite via edit_content/edit_index", () => {
    const parser = new ZaiStreamParser(0);
    parser.feed({ delta_content: "Hello world" });
    parser.feed({ edit_content: "Earth", edit_index: 6 });
    expect(splitThinking(parser.raw).content).toBe("Hello Earth");
  });

  it("phase done flushes remaining buffer", () => {
    const parser = new ZaiStreamParser(8);
    parser.feed({ delta_content: "short" });
    const finalChunks = parser.flush();
    expect(finalChunks.map((c) => c.content ?? "").join("")).toBe("short");
  });
});
