import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Vault, vaultFile, applySetCookies, AuthManager } from "../src/auth/index.js";
import type { Credential, ProviderAdapter, ControlEvent } from "../src/core/architecture-types.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-auth-"));
process.env.AIBRIDGE_HOME = tmp;
process.env.AIBRIDGE_KEY = "11".repeat(32);

function cred(overrides: Partial<Credential> = {}): Credential {
  return {
    providerId: "longcat", accountId: "longcat:main", kind: "cookies",
    cookies: [{ name: "sid", value: "abc" }], capturedAt: Date.now(),
    ...overrides,
  };
}

function fakeAdapter(valid = true): ProviderAdapter {
  return {
    id: "longcat", displayName: "Fake", capabilities: {
      nativeTools: false, images: false, files: false, reasoning: "none", messageTree: false,
      webSearchToggle: false, deepThinkToggle: false, contextTokens: 8000,
      conversationDeletion: false, concurrentChatsPerAccount: 2,
    },
    auth: {
      loginSpec: { startUrl: "https://x", successWhen: [] },
      validate: async () => valid ? { state: "ACTIVE", valid: true } : { state: "EXPIRED", valid: false, reason: "bad" },
      refresh: async (c) => ({ ...c, cookies: [{ name: "sid", value: "fresh" }] }),
    },
    listModels: async () => [],
    createConversation: async () => ({ id: "c", providerId: "longcat", accountId: "a" }),
    sendMessage: async function* () {},
  };
}

describe("credential vault", () => {
  it("encrypts at rest and round-trips credentials", async () => {
    const v = await new Vault().init();
    expect(v.keySource).toBe("env:AIBRIDGE_KEY");
    await v.set("a1", cred());
    const raw = fs.readFileSync(vaultFile(), "utf8");
    expect(raw).not.toContain("abc");
    expect(JSON.parse(raw).algorithm).toBe("aes-256-gcm");
    expect((await v.get("a1"))?.cookies?.[0]?.value).toBe("abc");
    expect(await v.ids()).toEqual(["a1"]);
    await v.delete("a1");
    expect(await v.get("a1")).toBeNull();
  });
  it("falls back silently to WEBBRIDGE_KEY when AIBRIDGE_KEY is unset", async () => {
    const saved = process.env.AIBRIDGE_KEY;
    delete process.env.AIBRIDGE_KEY;
    process.env.WEBBRIDGE_KEY = "33".repeat(32);
    try {
      const v = await new Vault().init();
      expect(v.keySource).toBe("env:legacy");
    } finally {
      delete process.env.WEBBRIDGE_KEY;
      process.env.AIBRIDGE_KEY = saved;
    }
  });
});

describe("set-cookie rotation", () => {
  it("merges Set-Cookie updates and drops expired cookies", () => {
    const c = cred();
    const updated = applySetCookies(c, {
      "set-cookie": [
        "sid=xyz; HttpOnly; Path=/",
        "old=; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
        "temp=1; Path=/",
      ],
    });
    expect(updated.cookies?.find((x) => x.name === "sid")?.value).toBe("xyz");
    expect(updated.cookies?.find((x) => x.name === "sid")?.httpOnly).toBe(true);
    expect(updated.cookies?.some((x) => x.name === "old")).toBe(false);
    const cleared = applySetCookies(updated, { "set-cookie": ["temp=1; Max-Age=0; Path=/"] });
    expect(cleared.cookies?.some((x) => x.name === "temp")).toBe(false);
  });
});

describe("auth manager state machine", () => {
  it("registers, validates, refreshes and emits auth events", async () => {
    const events: ControlEvent[] = [];
    let valid = true;
    const mgr = await new AuthManager({
      vault: await new Vault().init(),
      getAdapter: () => fakeAdapter(valid),
      onEvent: (e) => events.push(e),
    }).init();
    const state = await mgr.register(cred());
    expect(state.state).toBe("ACTIVE");
    expect((await mgr.validate("longcat:main")).valid).toBe(true);

    valid = false;
    const invalid = await mgr.validate("longcat:main");
    expect(invalid.valid).toBe(false);
    const refreshed = await mgr.markExpired("longcat:main", "401");
    expect(refreshed).toBe(true);
    expect(mgr.get("longcat:main")?.state).toBe("ACTIVE");
    expect((await mgr.get("longcat:main")?.credential?.cookies?.[0]?.value)).toBe("fresh");

    valid = false;
    mgr.markDegraded("longcat:main", "schema drift");
    expect(mgr.get("longcat:main")?.state).toBe("DEGRADED");
    mgr.disable("longcat:main");
    expect(mgr.get("longcat:main")?.state).toBe("DISABLED");
    mgr.enable("longcat:main");
    expect(mgr.get("longcat:main")?.state).toBe("ACTIVE");
    expect(events.some((e) => e.type === "auth.expired")).toBe(true);
    expect(events.some((e) => e.type === "provider.degraded")).toBe(true);
    mgr.stop();
  });

  it("reports EXPIRED when refresh is unavailable", async () => {
    const adapter = fakeAdapter();
    adapter.auth.refresh = undefined;
    const mgr = await new AuthManager({ vault: await new Vault().init(), getAdapter: () => adapter }).init();
    await mgr.register(cred(), false);
    expect(await mgr.markExpired("longcat:main")).toBe(false);
    expect(mgr.get("longcat:main")?.state).toBe("EXPIRED");
  });
});

afterAll(() => { delete process.env.AIBRIDGE_KEY; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
