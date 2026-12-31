import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData } from "../src/core/types.js";
import {
  GEMINI_ORIGIN,
  GeminiDeltaTracker,
  GeminiFrameReader,
  buildGeminiPrompt,
  buildModelHeader,
  buildStreamFreq,
  cleanGeminiText,
  geminiProvider,
  parseGeminiFrames,
  resetGeminiBootCache,
  resolveGeminiThinkingLevel,
} from "../src/providers/gemini.js";

// ─── fixtures ────────────────────────────────────────────────────────────────

const APP_HTML = `<!doctype html>window.WIZ_global_data = {"SNlM0e":"AT-123","cfb2h":"bl-2026.10","FdrFJe":"fs-9","TuX5cc":"en"};</html>`;

/** Wrap inner part-JSON strings into the XSSI + length-prefixed body.
 *  Google's prefixes count payload length + 2 (CRLF billed, LF sent). */
function frameBody(parts: string[]): string {
  return ")]}'\n" + parts.map((p) => `${p.length + 2}\n${p}`).join("");
}

function streamPart(text: string, opts: { thoughts?: string; final?: boolean } = {}): string {
  const cand: unknown[] = new Array(40).fill(null);
  cand[0] = "rcid-1";
  cand[1] = [text]; // cumulative full rewrite
  cand[8] = [opts.final ? 2 : 0]; // completion indicator
  if (opts.thoughts) cand[37] = [[opts.thoughts]];
  const inner = JSON.stringify([null, null, null, null, [cand]]);
  return JSON.stringify(["wrb.fr", null, inner, null, null, null, "generic"]);
}

function statusPart(code: number): string {
  const payload: unknown[] = new Array(20).fill(null);
  payload[14] = code;
  return JSON.stringify(["wrb.fr", "otAQ7b", JSON.stringify(payload), null, "generic"]);
}

/** Live 2026-10-29 shape: status code at payload[0], model catalog at [14]. */
function liveStatusPart(code: number): string {
  const payload: unknown[] = new Array(20).fill(null);
  payload[0] = code;
  payload[14] = [["cf41b0e0dd7d53e5", "Auto", "Gemini 3 models", [2, 140, 1, 3, 4, 5]]];
  return JSON.stringify(["wrb.fr", "otAQ7b", JSON.stringify(payload), null, "generic"]);
}

const fakeAuth: AuthData = {
  provider: "gemini",
  origin: GEMINI_ORIGIN,
  cookies: { __Secure_1PSID: "psid-abc", __Secure_1PSIDTS: "ts-1" },
  capturedAt: new Date().toISOString(),
};

async function collect(gen: AsyncGenerator<{ content?: string; reasoning?: string }>) {
  const content: string[] = [];
  const reasoning: string[] = [];
  for await (const c of gen) {
    if (c.content) content.push(c.content);
    if (c.reasoning) reasoning.push(c.reasoning);
  }
  return { content: content.join(""), reasoning: reasoning.join("") };
}

const baseHandlers = [
  http.get(`${GEMINI_ORIGIN}/app`, () => HttpResponse.text(APP_HTML)),
  http.post(`${GEMINI_ORIGIN}/_/BardChatUi/data/batchexecute`, () =>
    HttpResponse.text(frameBody([statusPart(1000)]), { headers: { "content-type": "text/plain" } }),
  ),
  http.post(
    `${GEMINI_ORIGIN}/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate`,
    async ({ request }) => {
      const form = await request.text();
      if (!form.includes("at=AT-123")) return new HttpResponse("missing at", { status: 400 });
      const t1 = "0123456789".repeat(4); // 40 chars cumulative
      const t2 = t1 + " — plus the tail."; // final cumulative
      const body = frameBody([
        streamPart(t1, { thoughts: "thinking step one" }),
        streamPart(t2, { thoughts: "thinking step one, two", final: true }),
      ]);
      return new HttpResponse(body, { headers: { "content-type": "text/plain" } });
    },
  ),
];

const server = setupServer(...baseHandlers);

beforeAll(() => {
  resetGeminiBootCache();
  server.listen({ onUnhandledRequest: "error" });
});
afterAll(() => server.close());
afterEach(() => {
  server.resetHandlers(); // overrides must not leak into the next test
  resetGeminiBootCache();
});

// ─── framing ─────────────────────────────────────────────────────────────────

describe("gemini framing", () => {
  it("parses XSSI-prefixed length frames — prefix counts payload + 2 code units", () => {
    const p1 = JSON.stringify(["a", "𝕏世界"]); // surrogate pair (2 units) + BMP CJK
    const p2 = JSON.stringify(["b"]);
    const body = ")]}'\n" + `${p1.length + 2}\n${p1}` + `${p2.length + 2}\n${p2}`;
    const parts = parseGeminiFrames(body);
    expect(parts).toEqual([["a", "𝕏世界"], ["b"]]);
  });

  it("regression 2026-10-29: slicing N (not N-2) units eats the next frame's prefix", () => {
    // every live batchexecute frame: N = payload + 2 (CRLF billed, LF sent) —
    // slicing exactly N over-consumes the trailing \n and the next frame's
    // first prefix digit, which broke the user-status parse twice
    const p1 = JSON.stringify(["的世界 x"]);
    const p2 = JSON.stringify(["next-frame"]);
    const body = ")]}'\n" + `${p1.length + 2}\n${p1}` + `${p2.length + 2}\n${p2}`;
    expect(parseGeminiFrames(body)).toEqual([["的世界 x"], ["next-frame"]]);
  });

  it("counts UTF-16 code units, not UTF-8 bytes (astral char = 2 units / 4 bytes)", () => {
    const p1 = JSON.stringify(["𝕏"]); // 2 units, 4 bytes, 1 char
    const p2 = JSON.stringify(["z"]);
    const body = ")]}'\n" + `${p1.length + 2}\n${p1}` + `${p2.length + 2}\n${p2}`;
    expect(parseGeminiFrames(body)).toEqual([["𝕏"], ["z"]]);
  });

  it("ignores a trailing incomplete frame", () => {
    const p1 = JSON.stringify(["full"]);
    const body = ")]}'\n" + `${p1.length + 2}\n${p1}` + `99\n{"trunc`;
    const parts = parseGeminiFrames(body);
    expect(parts).toEqual([["full"]]);
  });

  it("flattens nested [1]-style part lists", () => {
    const inner = JSON.stringify(["x"]);
    const nested = JSON.stringify([JSON.parse(inner), JSON.parse(inner)]);
    const parts = parseGeminiFrames(`${nested.length + 2}\n${nested}`);
    expect(parts).toEqual([["x"], ["x"]]);
  });

  it("GeminiFrameReader emits parts incrementally across chunk boundaries", () => {
    const p1 = JSON.stringify(["hello world"]);
    const p2 = JSON.stringify(["second part"]);
    const body = ")]}'\n" + `${p1.length + 2}\n${p1}` + `${p2.length + 2}\n${p2}`;
    const reader = new GeminiFrameReader();
    const split = Math.floor(body.length / 2);
    const got = [...reader.push(body.slice(0, split)), ...reader.push(body.slice(split))];
    expect(got).toEqual([["hello world"], ["second part"]]);
  });

  it("GeminiFrameReader stays accurate when a multibyte char straddles two pushes", () => {
    const p1 = JSON.stringify(["世界世界𝕏"]); // CJK (3 B each) + astral (2 units / 4 B)
    const p2 = JSON.stringify(["second part"]);
    const body = ")]}'\n" + `${p1.length + 2}\n${p1}` + `${p2.length + 2}\n${p2}`;
    const split = body.indexOf("世界世界𝕏") + 1; // char boundary after 世
    const reader = new GeminiFrameReader();
    const got = [...reader.push(body.slice(0, split)), ...reader.push(body.slice(split))];
    expect(got).toEqual([["世界世界𝕏"], ["second part"]]);
  });
});

// ─── flicker cleaner + delta tracker ─────────────────────────────────────────

describe("gemini cumulative deltas", () => {
  it("cleanGeminiText strips transient ``` tail and backslash flicker", () => {
    expect(cleanGeminiText("text\n```")).toBe("text");
    expect(cleanGeminiText("code `x\\+*")).toBe("code `x");
    expect(cleanGeminiText("normal")).toBe("normal");
  });

  it("holds back the tail and flushes on completion", () => {
    const tracker = new GeminiDeltaTracker(4);
    let emitted = "";
    emitted += tracker.feed("AAAABBBBCCCC", "").map((c) => c.content ?? "").join("");
    expect(emitted).toBe("AAAABBBB"); // 12 - holdback(4)
    emitted += tracker.feed("AAAABBBBCCCCDDDD", "").map((c) => c.content ?? "").join("");
    emitted += tracker.flush().map((c) => c.content ?? "").join("");
    expect(emitted).toBe("AAAABBBBCCCCDDDD");
  });

  it("streams reasoning alongside content", () => {
    const tracker = new GeminiDeltaTracker(2);
    const base = "LONGCONTENT".repeat(3);
    const chunks = [
      ...tracker.feed(base, "thoughts "),
      ...tracker.feed(base + "!", "thoughts more"),
      ...tracker.flush(),
    ];
    const content = chunks.map((c) => c.content ?? "").join("");
    const reasoning = chunks.map((c) => c.reasoning ?? "").join("");
    expect(content).toBe(base + "!");
    expect(reasoning).toBe("thoughts more");
  });
});

// ─── request builders ────────────────────────────────────────────────────────

describe("gemini request builders", () => {
  it("builds an 81-slot f.req with streaming + temporary-chat flags", () => {
    const freq = JSON.parse(buildStreamFreq({ prompt: "hi", hl: "en", slot59: "S59" })) as [null, string];
    expect(freq[0]).toBeNull();
    const arr = JSON.parse(freq[1]) as unknown[];
    expect(arr).toHaveLength(81);
    expect(arr[7]).toBe(1); // streaming
    expect(arr[45]).toBe(1); // temporary chat
    expect(arr[59]).toBe("S59");
    expect(arr[80]).toBe(1); // not extended thinking
    const thinking = JSON.parse(
      (JSON.parse(buildStreamFreq({ prompt: "hi", hl: "en", thinking: true, slot59: "S" })) as [null, string])[1],
    ) as unknown[];
    expect(thinking[80]).toBe(2);
  });

  it("builds the model header with id/tail/number + thinking + session", () => {
    const h = JSON.parse(buildModelHeader("gemini-pro", false, "SID")!) as unknown[];
    expect(h[4]).toBe("9d8ca3786ebdfbea");
    expect(h[11]).toBe(1); // capacity tail
    expect(h[14]).toBe(3); // model number
    expect(h[15]).toBe(1); // not thinking
    expect(h[16]).toBe("SID");

    const neon = JSON.parse(buildModelHeader("gemini-neon", 4, "SID2")!) as unknown[];
    expect(neon[4]).toBe("e6fa609c3fa255c0");
    expect(neon[11]).toBe(2);
    expect(neon[14]).toBe(3);
    expect(neon[15]).toBe(4); // Medium thinking level
    expect(neon[16]).toBe("SID2");

    const helium = JSON.parse(buildModelHeader("gemini-helium", 2, "SID3")!) as unknown[];
    expect(helium[4]).toBe("56fdd199312815e2");
    expect(helium[14]).toBe(1);
    expect(helium[15]).toBe(2); // High thinking level

    const auto = JSON.parse(buildModelHeader("gemini-auto", 1, "SID4")!) as unknown[];
    expect(auto[4]).toBe("8c46e95b1a07cecc");
    expect(auto[14]).toBe(6);

    expect(buildModelHeader("unknown-model", false, "SID")).toBeNull();
  });

  it("maps reasoning_effort and thinking to Gemini thinking levels (1=Low, 4=Medium, 2=High)", () => {
    expect(resolveGeminiThinkingLevel({ reasoning_effort: "low" })).toBe(1);
    expect(resolveGeminiThinkingLevel({ reasoning_effort: "none" })).toBe(1);
    expect(resolveGeminiThinkingLevel({ reasoning_effort: "medium" })).toBe(4);
    expect(resolveGeminiThinkingLevel({ reasoning_effort: "high" })).toBe(2);
    expect(resolveGeminiThinkingLevel({ reasoning_effort: "max" })).toBe(2);
    expect(resolveGeminiThinkingLevel({ thinking: true })).toBe(2);
    expect(resolveGeminiThinkingLevel({ thinking: false })).toBe(1);
    const freq = JSON.parse(
      (JSON.parse(buildStreamFreq({ prompt: "hi", hl: "en", thinkingLevel: 4, modelNumber: 3, slot59: "S" })) as [null, string])[1],
    ) as unknown[];
    expect(freq[79]).toBe(3);
    expect(freq[80]).toBe(4);
  });

  it("folds multi-turn messages with system instructions", () => {
    const single = buildGeminiPrompt([{ role: "user", content: "hi" }]);
    expect(single).toBe("hi");
    const multi = buildGeminiPrompt([
      { role: "system", content: "be terse" },
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
    ]);
    expect(multi).toContain("[System instructions]");
    expect(multi).toContain("User: one");
    expect(multi).toContain("Assistant: two");
    expect(multi.endsWith("Respond to the latest user message above.")).toBe(true);
  });
});

// ─── msw e2e ─────────────────────────────────────────────────────────────────

describe("gemini provider (msw e2e)", () => {
  it("streams content + reasoning from cumulative frames and stops on final", async () => {
    const res = await collect(
      geminiProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], { model: "gemini-flash" }),
    );
    const t1 = "0123456789".repeat(4);
    expect(res.content).toBe(t1 + " — plus the tail.");
    expect(res.reasoning).toBe("thinking step one, two");
  });

  it("validate() accepts status 1000", async () => {
    await expect(geminiProvider.validate(fakeAuth)).resolves.toBeUndefined();
  });

  it("validate() accepts the live user-status shape (code 1 at payload[0])", async () => {
    server.use(
      http.post(`${GEMINI_ORIGIN}/_/BardChatUi/data/batchexecute`, () =>
        HttpResponse.text(frameBody([liveStatusPart(1)])),
      ),
    );
    await expect(geminiProvider.validate(fakeAuth)).resolves.toBeUndefined();
  });

  it("validate() fails cleanly when the otAQ7b payload is missing", async () => {
    server.use(
      http.post(`${GEMINI_ORIGIN}/_/BardChatUi/data/batchexecute`, () =>
        HttpResponse.text(frameBody([JSON.stringify(["e", 4, null, null, 42])])),
      ),
    );
    await expect(geminiProvider.validate(fakeAuth)).rejects.toThrow(/user-status payload not found/);
  });

  it("validate() raises AuthExpiredError on 1016", async () => {
    server.use(
      http.post(`${GEMINI_ORIGIN}/_/BardChatUi/data/batchexecute`, () =>
        HttpResponse.text(frameBody([statusPart(1016)])),
      ),
    );
    await expect(geminiProvider.validate(fakeAuth)).rejects.toThrow(/1016/);
  });

  it("maps fatal stream error codes (1037 quota)", async () => {
    server.use(
      http.post(
        `${GEMINI_ORIGIN}/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate`,
        () => {
          // fatal error at part[5][2][0][1][0] (research §5)
          const errPart = JSON.stringify(["wrb.fr", null, null, null, null, [null, null, [[null, [1037]]]]]);
          return new HttpResponse(frameBody([errPart]), { headers: { "content-type": "text/plain" } });
        },
      ),
    );
    await expect(
      collect(geminiProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toThrow(/1037/);
  });

  it("bootstrap without SNlM0e is an auth expiry", async () => {
    server.use(http.get(`${GEMINI_ORIGIN}/app`, () => HttpResponse.text("<html>guest page</html>")));
    await expect(geminiProvider.validate(fakeAuth)).rejects.toThrow(/SNlM0e/);
  });

  it("bootstrap maps HTTP 401 and 403 to AuthExpiredError", async () => {
    server.use(http.get(`${GEMINI_ORIGIN}/app`, () => new HttpResponse("unauth", { status: 401 })));
    await expect(geminiProvider.validate(fakeAuth)).rejects.toMatchObject({ name: "AuthExpiredError" });

    resetGeminiBootCache();
    server.use(http.get(`${GEMINI_ORIGIN}/app`, () => new HttpResponse("forbidden", { status: 403 })));
    await expect(geminiProvider.validate(fakeAuth)).rejects.toMatchObject({ name: "AuthExpiredError" });
  });
});
