import { createHmac } from "node:crypto";
import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData } from "../src/core/types.js";
import {
  ZAI_ORIGIN,
  ZaiStreamParser,
  splitThinking,
  zaiSignature,
  jwtPayloadOf,
  feVersion,
  setFeVersion,
  isZaiCaptchaText,
  zaiCookieParams,
  zaiSnapshotChunks,
  setZaiBrowserTransport,
  zaiProvider,
} from "../src/providers/zai.js";
import { ProviderRequestError } from "../src/core/errors.js";

const fakeJwt = `h.${Buffer.from(JSON.stringify({ id: "user-42" })).toString("base64url")}.s`;
const fakeZaiAuth: AuthData = {
  provider: "zai",
  origin: ZAI_ORIGIN,
  cookies: { token: fakeJwt },
  token: fakeJwt,
  meta: { userId: "user-42", deviceId: "uid_testdevice1234", feVersion: "prod-fe-1.2.115" },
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

let lastFeatures: Record<string, unknown> | undefined;
let lastClientPlatform: string | null = null;
const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  server.use(
    http.get(`${ZAI_ORIGIN}/api/v1/auths/`, ({ request }) => {
      if ((request.headers.get("authorization") ?? "").includes("expired")) {
        return new HttpResponse("unauthorized", { status: 401 });
      }
      return HttpResponse.json({ id: "user-42", email: "a@example.com" });
    }),
    http.post(`${ZAI_ORIGIN}/api/v2/chat/completions`, async ({ request }) => {
      lastClientPlatform = request.headers.get("x-client-platform");
      const body = (await request.json()) as {
        model?: string;
        features?: Record<string, unknown>;
      };
      lastFeatures = body.features;
      if (body.model === "captcha-sse") {
        const sse =
          `data: {"data":{"error":{"code":"FRONTEND_CAPTCHA_REQUIRED","detail":"Please refresh the page to update the app, then try again."}}}\n\n` +
          `data: [DONE]\n\n`;
        return new HttpResponse(sse, { headers: { "content-type": "text/event-stream" } });
      }
      if (body.model === "captcha-json") {
        return HttpResponse.json({
          error: {
            code: "FRONTEND_CAPTCHA_REQUIRED",
            detail: "Please refresh the page to update the app, then try again.",
          },
        });
      }
      const sse =
        `data: {"data":{"delta_content":"<details type=\\"thinking\\" open>\\n> Step one\\n</details>\\n\\nHello world"}}\n\n` +
        `data: {"data":{"phase":"done"}}\n\n` +
        `data: [DONE]\n\n`;
      return new HttpResponse(sse, { headers: { "content-type": "text/event-stream" } });
    }),
  );
});

afterEach(() => {
  lastFeatures = undefined;
  lastClientPlatform = null;
  setZaiBrowserTransport(null);
});
afterAll(() => server.close());

describe("zai signature", () => {
  it("is a stable 64-hex HMAC over the documented inputs", () => {
    const sig = zaiSignature({
      requestId: "11111111-2222-3333-4444-555555555555",
      timestampMs: 1719400000000,
      userId: "u-1",
      signaturePrompt: "Hello",
    });
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    const bucket = Math.floor(1719400000000 / 300_000);
    const wKey = createHmac("sha256", "key-@@@@)))()((9))-xxxx&&&%%%%%")
      .update(String(bucket))
      .digest("hex");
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

  it("setFeVersion only accepts valid prod-fe-x.y.z strings", () => {
    const prev = feVersion;
    setFeVersion("prod-fe-1.2.115");
    expect(feVersion).toBe("prod-fe-1.2.115");
    setFeVersion("prod-fe-invalid");
    expect(feVersion).toBe("prod-fe-1.2.115");
    setFeVersion(prev);
  });
});

describe("zai thinking splitter", () => {
  it("extracts reasoning from <details> blocks and strips leading whitespace", () => {
    const raw = `<details type="thinking" open>\n> Let me\n> think\n</details>\n\nHello there.`;
    const { content, reasoning } = splitThinking(raw);
    expect(reasoning).toBe("Let me\nthink");
    expect(content).toBe("Hello there.");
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
    const text = "AAAABBBBCCCCDDDD";
    let emitted = "";
    for (const c of parser.feed({ delta_content: text })) emitted += c.content ?? "";
    expect(emitted).toBe("AAAABBBBCCCC");
    const rest = parser.flush().map((c) => c.content ?? "").join("");
    expect(emitted + rest).toBe(text);
  });

  it("applies positional rewrite via edit_content/edit_index and clamps out-of-range indices", () => {
    const parser = new ZaiStreamParser(0);
    parser.feed({ delta_content: "Hello world" });
    parser.feed({ edit_content: "Earth", edit_index: 6 });
    expect(splitThinking(parser.raw).content).toBe("Hello Earth");

    parser.feed({ edit_content: "!", edit_index: 999 });
    expect(splitThinking(parser.raw).content).toBe("Hello Earth!");
    parser.feed({ edit_content: "Reset", edit_index: -5 });
    expect(splitThinking(parser.raw).content).toBe("Reset");
  });

  it("phase done flushes remaining buffer", () => {
    const parser = new ZaiStreamParser(8);
    parser.feed({ delta_content: "short" });
    const finalChunks = parser.feed({ phase: "done" });
    expect(finalChunks.map((c) => c.content ?? "").join("")).toBe("short");
    expect(parser.done).toBe(true);
  });
});

describe("zai provider (msw e2e & browser fallback)", () => {
  it("validates sessions and maps 401 to AuthExpiredError", async () => {
    await expect(zaiProvider.validate(fakeZaiAuth)).resolves.toBeUndefined();
    await expect(
      zaiProvider.validate({ ...fakeZaiAuth, token: "expired.jwt" }),
    ).rejects.toThrow(/401/);
  });

  it("sends x-client-platform: web and omits reasoning_effort when thinking is false", async () => {
    const res = await collect(
      zaiProvider.chat(fakeZaiAuth, [{ role: "user", content: "hi" }], {
        model: "glm-5.4",
        thinking: false,
      }),
    );
    expect(lastClientPlatform).toBe("web");
    expect(lastFeatures?.enable_thinking).toBe(false);
    expect("reasoning_effort" in (lastFeatures ?? {})).toBe(false);
    expect(res.reasoning).toBe("Step one");
    expect(res.content).toBe("Hello world");

    await collect(
      zaiProvider.chat(fakeZaiAuth, [{ role: "user", content: "hi" }], {
        model: "glm-5.4",
        thinking: true,
      }),
    );
    expect(lastFeatures?.enable_thinking).toBe(true);
    expect(lastFeatures?.reasoning_effort).toBe("max");
  });

  it("surfaces FRONTEND_CAPTCHA_REQUIRED from both SSE and non-SSE JSON responses", async () => {
    await expect(
      collect(
        zaiProvider.chat(fakeZaiAuth, [{ role: "user", content: "hi" }], { model: "captcha-sse" }),
      ),
    ).rejects.toThrow(/FRONTEND_CAPTCHA_REQUIRED/);

    await expect(
      collect(
        zaiProvider.chat(fakeZaiAuth, [{ role: "user", content: "hi" }], { model: "captcha-json" }),
      ),
    ).rejects.toThrow(/FRONTEND_CAPTCHA_REQUIRED/);
  });

  it("falls back to injected browser transport on FRONTEND_CAPTCHA_REQUIRED", async () => {
    const calls: { model?: string; deviceId?: string; prompt: string }[] = [];
    setZaiBrowserTransport({
      async *chat(opts) {
        calls.push({ model: opts.model, deviceId: opts.deviceId, prompt: opts.prompt });
        yield { reasoning: "checking" };
        yield { content: "pong" };
      },
    });
    const res = await collect(
      zaiProvider.chat(fakeZaiAuth, [{ role: "user", content: "ping" }], { model: "captcha-sse" }),
    );
    expect(res).toEqual({ content: "pong", reasoning: "checking" });
    expect(calls).toEqual([
      { model: "captcha-sse", deviceId: "uid_testdevice1234", prompt: "ping" },
    ]);

    const jsonRes = await collect(
      zaiProvider.chat(fakeZaiAuth, [{ role: "user", content: "ping2" }], { model: "captcha-json" }),
    );
    expect(jsonRes.content).toBe("pong");
    expect(calls).toHaveLength(2);
  });

  it("propagates interactive captcha error from browser transport", async () => {
    setZaiBrowserTransport({
      async *chat() {
        throw new ProviderRequestError("zai", "interactive Aliyun captcha appeared", 403);
      },
    });
    await expect(
      collect(
        zaiProvider.chat(fakeZaiAuth, [{ role: "user", content: "hi" }], { model: "captcha-sse" }),
      ),
    ).rejects.toThrow(/interactive Aliyun captcha/);
  });

  it("bails immediately when signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await collect(
      zaiProvider.chat(fakeZaiAuth, [{ role: "user", content: "hi" }], {
        model: "glm-5.4",
        signal: ac.signal,
      }),
    );
    expect(res.content).toBe("");
    expect(lastFeatures).toBeUndefined();
  });
});

describe("zai browser helpers", () => {
  it("scopes cookies to origin URL and detects captcha text", () => {
    expect(zaiCookieParams({ token: "t", empty: "" })).toEqual([
      { name: "token", value: "t", url: ZAI_ORIGIN, sameSite: "Lax" },
    ]);
    expect(isZaiCaptchaText("FRONTEND_CAPTCHA_REQUIRED")).toBe(true);
    expect(isZaiCaptchaText("static-captcha-sgp.aliyuncs.com/qst/PUZZLE/1")).toBe(true);
    expect(isZaiCaptchaText("normal answer")).toBe(false);
  });

  it("folds streaming DOM snapshots into append-only chunks", () => {
    const state = { answer: "", reasoning: "" };
    expect(zaiSnapshotChunks(state, { reasoning: "Think", answer: "" })).toEqual([
      { reasoning: "Think" },
    ]);
    expect(zaiSnapshotChunks(state, { reasoning: "Think more", answer: "po" })).toEqual([
      { reasoning: " more" },
      { content: "po" },
    ]);
    expect(zaiSnapshotChunks(state, { reasoning: "Think", answer: "pong" })).toEqual([
      { content: "ng" },
    ]);
  });
});
