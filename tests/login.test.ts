import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  browserFetch,
  describeInstalledBrowsers,
  findChromiumExecutable,
  isMissingBrowserLaunchError,
  missingBrowserError,
} from "../src/core/browser-http.js";
import { interactiveLogin, providerProfileDir } from "../src/core/login.js";
import type { ChatChunk, ProviderDefinition } from "../src/core/types.js";

const origOverride = process.env["AIBRIDGE_BROWSER_EXECUTABLE"];
const origHome = process.env["AIBRIDGE_HOME"];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeProvider(id = "fake"): ProviderDefinition {
  return {
    id,
    name: "Fake",
    loginUrl: "https://example.com/login",
    models: ["m"],
    defaultModel: "m",
    isLoggedIn: async () => true,
    capture: async () => ({
      provider: id,
      origin: "https://example.com",
      cookies: { sid: "1" },
      capturedAt: "",
    }),
    validate: async () => {},
    async *chat(): AsyncGenerator<ChatChunk> {},
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  if (origOverride === undefined) delete process.env["AIBRIDGE_BROWSER_EXECUTABLE"];
  else process.env["AIBRIDGE_BROWSER_EXECUTABLE"] = origOverride;
  if (origHome === undefined) delete process.env["AIBRIDGE_HOME"];
  else process.env["AIBRIDGE_HOME"] = origHome;
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("browser discovery and friendly missing-browser errors", () => {
  it("honors AIBRIDGE_BROWSER_EXECUTABLE when it exists", () => {
    const dir = makeTempDir("aibridge-bin-");
    const fakeExe = path.join(dir, "custom-browser.exe");
    fs.writeFileSync(fakeExe, "");
    process.env["AIBRIDGE_BROWSER_EXECUTABLE"] = fakeExe;

    expect(findChromiumExecutable()).toBe(fakeExe);
    const list = describeInstalledBrowsers();
    expect(list[0]).toEqual({ name: "Custom (AIBRIDGE_BROWSER_EXECUTABLE)", path: fakeExe });
  });

  it("throws a clear non-Playwright error when no browser binary exists", async () => {
    vi.spyOn(fs, "existsSync").mockReturnValue(false);
    delete process.env["AIBRIDGE_BROWSER_EXECUTABLE"];

    expect(findChromiumExecutable()).toBeUndefined();
    expect(describeInstalledBrowsers()).toEqual([]);

    await expect(interactiveLogin(makeFakeProvider("zai"))).rejects.toSatisfy((err: unknown) => {
      const msg = (err as Error).message;
      return (
        msg.includes("No Chromium-based browser") &&
        msg.includes("AIBRIDGE_BROWSER_EXECUTABLE") &&
        msg.includes("aibridge login zai --from-chrome") &&
        msg.includes("--cookie") &&
        !msg.includes("npx playwright install")
      );
    });

    await expect(
      browserFetch({
        origin: "https://example.com",
        cookies: {},
        request: { url: "https://example.com/api" },
      }),
    ).rejects.toThrow(/No Chromium-based browser/);
  });

  it("rejects an explicit nonexistent chromiumPath without Playwright install instructions", async () => {
    const missing = path.join(os.tmpdir(), "aibridge-definitely-missing-browser.exe");
    await expect(interactiveLogin(makeFakeProvider("qwen"), { chromiumPath: missing })).rejects.toSatisfy(
      (err: unknown) => {
        const msg = (err as Error).message;
        return msg.includes(missing) && !msg.includes("npx playwright install");
      },
    );
  });

  it("recognizes Playwright missing-executable launch errors and formats friendly guidance", () => {
    expect(
      isMissingBrowserLaunchError(
        new Error("browserType.launch: Executable doesn't exist at C:\\ms-playwright\\chrome.exe\nPlease run npx playwright install"),
      ),
    ).toBe(true);
    const err = missingBrowserError("zai");
    expect(err.message).not.toMatch(/npx playwright install/i);
    expect(err.message).toContain("aibridge login zai --from-chrome");
  });

  it("builds sanitized persistent profile dirs under AIBRIDGE_HOME/profiles", () => {
    const home = makeTempDir("aibridge-home-");
    process.env["AIBRIDGE_HOME"] = home;
    expect(providerProfileDir("zai")).toBe(path.join(home, "profiles", "zai"));
    expect(providerProfileDir("../weird/id")).toBe(path.join(home, "profiles", "___weird_id"));
  });
});
