import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { AuthData } from "../src/core/types.js";

let i = 0;

describe("session store", () => {
  beforeAll(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `websession-test-${i++}-`));
    process.env.WEBSESSION_HOME = dir;
  });

  it("saves, loads, lists and removes sessions", async () => {
    const mod = await import("../src/core/session-store.js");
    const auth: AuthData = {
      provider: "qwen",
      origin: "https://chat.qwen.ai",
      cookies: { token: "abc" },
      token: "abc",
      capturedAt: new Date().toISOString(),
    };
    await mod.saveSession(auth);
    const loaded = await mod.loadSession("qwen");
    expect(loaded?.cookies?.["token"]).toBe("abc");
    expect(await mod.listSessions()).toContain("qwen");

    const overview = await mod.sessionOverview();
    expect(overview.find((o) => o.provider === "qwen")?.hasToken).toBe(true);

    await mod.removeSession("qwen");
    expect(await mod.loadSession("qwen")).toBeNull();
  });

  it("returns null for missing providers", async () => {
    const mod = await import("../src/core/session-store.js");
    expect(await mod.loadSession("nothing-here")).toBeNull();
  });
});
