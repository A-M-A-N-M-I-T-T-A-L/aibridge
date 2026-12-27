import { describe, expect, it } from "vitest";
import type { AuthData, ChatOptions, ProviderDefinition } from "../src/core/types.js";
import {
  authToCredential,
  capabilitiesFor,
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
});
