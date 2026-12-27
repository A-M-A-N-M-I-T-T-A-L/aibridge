import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthData } from "../src/core/types.js";

let i = 0;
let tmpDir = "";
let prevHome: string | undefined;
let prevLegacy: string | undefined;

describe("session store", () => {
  beforeAll(async () => {
    prevHome = process.env.AIBRIDGE_HOME;
    prevLegacy = process.env.WEBSESSION_HOME;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `aibridge-test-${i++}-`));
    process.env.AIBRIDGE_HOME = tmpDir;
    delete process.env.WEBSESSION_HOME;
  });

  afterAll(async () => {
    if (prevHome === undefined) delete process.env.AIBRIDGE_HOME;
    else process.env.AIBRIDGE_HOME = prevHome;
    if (prevLegacy === undefined) delete process.env.WEBSESSION_HOME;
    else process.env.WEBSESSION_HOME = prevLegacy;
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("saves, loads, lists and removes sessions atomically with no leftover temp files", async () => {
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

    const files = await fs.readdir(tmpDir);
    expect(files).toEqual(["sessions.json"]);

    const overview = await mod.sessionOverview();
    expect(overview.find((o) => o.provider === "qwen")?.hasToken).toBe(true);

    await mod.removeSession("qwen");
    expect(await mod.loadSession("qwen")).toBeNull();
  });

  it("creates parent directories even when AIBRIDGE_HOME uses forward slashes on Windows", async () => {
    const mod = await import("../src/core/session-store.js");
    const nested = path.join(tmpDir, "nested", "dir").replace(/\\/g, "/");
    process.env.AIBRIDGE_HOME = nested;
    try {
      await mod.saveSession({
        provider: "slash-test",
        origin: "https://example.com",
        cookies: { a: "1" },
        capturedAt: new Date().toISOString(),
      });
      expect((await mod.loadSession("slash-test"))?.cookies?.["a"]).toBe("1");
    } finally {
      process.env.AIBRIDGE_HOME = tmpDir;
    }
  });

  it("returns null for missing providers", async () => {
    const mod = await import("../src/core/session-store.js");
    expect(await mod.loadSession("nothing-here")).toBeNull();
  });
});
