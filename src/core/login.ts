import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { AuthData, ProviderDefinition } from "./types.js";
import { sessionHome, sleep } from "./config.js";
import { AibridgeError, NotLoggedInError } from "./errors.js";
import {
  findChromiumExecutable,
  isMissingBrowserLaunchError,
  missingBrowserError,
} from "./browser-http.js";
import { braveExecutablePaths, chromeExecutablePaths } from "./chrome-cookies.js";

// ─── chrome profile snapshot (see buildChromeSnapshot) ───────────────────────

export interface ChromeProfileInfo {
  /** Directory name under "User Data" (e.g. "Default", "Profile 2") */
  dir: string;
  /** Display name from Local State */
  name: string;
  /** Google account email — empty string when the profile is signed out */
  email: string;
  /** Whether Chrome opened this profile last */
  lastUsed: boolean;
}

/** Enumerate the real Chrome's profiles from its `Local State`. */
export function chromeProfiles(rootDir = defaultChromeUserDataDir()): ChromeProfileInfo[] {
  try {
    const ls = JSON.parse(fs.readFileSync(path.join(rootDir, "Local State"), "utf8")) as {
      profile?: {
        last_used?: string;
        info_cache?: Record<string, { user_name?: string; name?: string }>;
      };
    };
    const cache = ls.profile?.info_cache ?? {};
    const dirs = Object.keys(cache);
    if (!dirs.length) return [{ dir: "Default", name: "Default", email: "", lastUsed: true }];
    return dirs.map((d) => ({
      dir: d,
      name: cache[d]?.name ?? d,
      email: cache[d]?.user_name ?? "",
      lastUsed: ls.profile?.last_used === d,
    }));
  } catch {
    return [{ dir: "Default", name: "Default", email: "", lastUsed: true }];
  }
}

/**
 * Which profile to snapshot: the last-used one when it has a Google session,
 * else the first signed-in one, else the last-used one regardless (the window
 * is there for the user to sign in).
 */
export function pickChromeProfile(rootDir = defaultChromeUserDataDir()): ChromeProfileInfo {
  const all = chromeProfiles(rootDir);
  const signed = all.filter((p) => p.email);
  return signed.find((p) => p.lastUsed) ?? signed[0] ?? all.find((p) => p.lastUsed) ?? all[0]!;
}

/** Files/dirs that carry the Chrome UI + cookie state. `{profile}` = chosen dir. */
const SNAPSHOT_ITEMS: Array<{ from: string; to: string }> = [
  { from: "Local State", to: "Local State" },
  { from: "{profile}/Network/Cookies", to: "Default/Network/Cookies" },
  { from: "{profile}/Network/Cookies-journal", to: "Default/Network/Cookies-journal" },
  { from: "{profile}/Preferences", to: "Default/Preferences" },
  { from: "{profile}/Secure Preferences", to: "Default/Secure Preferences" },
  { from: "{profile}/Local Storage/leveldb", to: "Default/Local Storage/leveldb" },
  { from: "{profile}/Session Storage", to: "Default/Session Storage" },
];

/**
 * Copy the SSO-relevant slice of the real Chrome profile into a scratch dir
 * (`os.tmpdir()/aibridge-chrome-snapshot`) and return it. Wiped clean on each
 * run. Missing items are tolerated — best-effort clone, never fatal.
 *
 * Why a snapshot: Playwright hangs when pointed at the REAL profile dir
 * (stale DevToolsActivePort / singleton lock semantics), but a scratch copy
 * launches in <1s. Cookie encryption is DPAPI-bound to the Windows user, so
 * cookies decrypt identically in the copy.
 */
export function buildChromeSnapshot(
  userDirectory = defaultChromeUserDataDir(),
  profileDir = "Default",
): string {
  const dir = path.join(os.tmpdir(), "aibridge-chrome-snapshot");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const item of SNAPSHOT_ITEMS) {
    const from = path.join(userDirectory, item.from.replace("{profile}", profileDir));
    const to = path.join(dir, item.to);
    try {
      if (!fs.existsSync(from)) continue;
      if (fs.statSync(from).isDirectory()) {
        fs.cpSync(from, to, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    } catch {
      /* a single locked file must not break the whole snapshot */
    }
  }
  return dir;
}

/** Persistent per-provider browser profile directory under `sessionHome()/profiles/<id>`. */
export function providerProfileDir(providerId: string): string {
  const safeId = providerId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(sessionHome(), "profiles", safeId);
}

export interface LoginFlowOptions {
  headless?: boolean;
  /** Max time to wait for a detected login. Default 15 minutes. */
  timeoutMs?: number;
  /** Called for status text (CLI logging) */
  onStep?: (msg: string) => void;
  /** Skip browser close on success (debug) */
  keepOpen?: boolean;
  /** Extra cookies merged after capture, e.g. "datr=...; lsdx=..." */
  extraCookies?: Record<string, string>;
  chromiumPath?: string;
  /**
   * Launch a snapshot of the machine's real Chrome profile instead of a
   * dedicated per-provider profile, so an existing SSO session is one click
   * away. Close Chrome first for the cleanest snapshot.
   */
  useChromeProfile?: boolean;
  /** Override for the Chrome profile directory (default: standard User Data). */
  chromeUserDataDir?: string;
}

export interface LoginFlow {
  close(): Promise<void>;
  authOrNull(): Promise<AuthData | null>;
}

/** Standard Chrome User Data dir on this OS. */
export function defaultChromeUserDataDir(): string {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");
  }
  if (process.platform !== "win32") {
    return path.join(process.env["XDG_CONFIG_HOME"] ?? path.join(os.homedir(), ".config"), "google-chrome");
  }
  const local = process.env["LOCALAPPDATA"] ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(local, "Google", "Chrome", "User Data");
}

function firstExisting(paths: string[]): string | undefined {
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* keep probing */
    }
  }
  return undefined;
}

function isProfileLockError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ProcessSingleton|profile.*in use|user data directory is already in use|SingletonLock/i.test(msg);
}

/**
 * Interactive browser login: opens the provider's login URL in an installed
 * Chromium-based browser (Chrome, Brave, Edge, Chromium, or Vivaldi) with a
 * persistent per-provider profile under `sessionHome()/profiles/<id>`, polls
 * `isLoggedIn`, then runs `capture` and returns the captured {@link AuthData}.
 */
export async function interactiveLogin(
  provider: ProviderDefinition,
  opts: LoginFlowOptions = {},
): Promise<AuthData> {
  const log = opts.onStep ?? (() => {});
  let executablePath: string | undefined;

  if (opts.chromiumPath) {
    if (!fs.existsSync(opts.chromiumPath)) {
      throw missingBrowserError(provider.id, opts.chromiumPath);
    }
    executablePath = opts.chromiumPath;
  } else if (opts.useChromeProfile) {
    executablePath =
      firstExisting(chromeExecutablePaths()) ??
      firstExisting(braveExecutablePaths()) ??
      findChromiumExecutable();
  } else {
    executablePath = findChromiumExecutable();
  }

  if (!executablePath) {
    throw missingBrowserError(provider.id);
  }

  const { chromium } = await import("playwright");
  let context: import("playwright").BrowserContext | null = null;
  let shouldClose = true;
  try {
    const launchArgs = ["--disable-blink-features=AutomationControlled", "--disable-infobars"];
    let profileDir: string;
    if (opts.useChromeProfile) {
      // Playwright hangs when pointed at the REAL profile dir (stale
      // DevToolsActivePort / locked leveldb), so we launch a snapshot copy of
      // the essentials instead. Cookie encryption relies on `Local State`
      // (DPAPI-bound AES key — same user ⇒ same machine keeps it valid).
      const profile = pickChromeProfile(opts.chromeUserDataDir);
      profileDir = buildChromeSnapshot(opts.chromeUserDataDir, profile.dir);
      log(
        `Cloning Chrome profile "${profile.name}"` +
          (profile.email ? ` (${profile.email})` : " — NOT signed into Google; sign in inside the window") +
          "…",
      );
    } else {
      profileDir = providerProfileDir(provider.id);
      fs.mkdirSync(profileDir, { recursive: true });
      log(`Opening ${path.basename(executablePath)} with profile ${profileDir}…`);
    }

    try {
      context = await chromium.launchPersistentContext(profileDir, {
        executablePath,
        headless: opts.headless ?? false,
        chromiumSandbox: true,
        viewport: { width: 1280, height: 860 },
        locale: "en-US",
        timezoneId: "UTC",
        // Avoid Google's "This browser or app may not be secure" bot-screen
        // and Chromium's unsupported --no-sandbox banner.
        ignoreDefaultArgs: ["--enable-automation", "--no-sandbox"],
        args: launchArgs,
      });
    } catch (err) {
      if (isMissingBrowserLaunchError(err)) {
        throw missingBrowserError(provider.id, executablePath);
      }
      if (isProfileLockError(err)) {
        throw new AibridgeError(
          opts.useChromeProfile
            ? `Chrome profile snapshot is locked. Close any open Chrome/login windows and retry, or use: aibridge login ${provider.id} --from-chrome`
            : `The login browser profile for '${provider.id}' is already open (${profileDir}). Close that window and retry.`,
        );
      }
      throw err;
    }

    const page = context.pages()[0] ?? (await context.newPage());
    log(
      `Opening ${provider.loginUrl}` +
        (opts.useChromeProfile ? " (your Chrome profile snapshot — existing SSO may already be ready)" : "") +
        " — log in there, we will detect it automatically",
    );
    await page.goto(provider.loginUrl, { waitUntil: "domcontentloaded" }).catch(() => {});

    const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60_000);
    const startedAt = Date.now();
    let captured: AuthData | null = null;
    let noticeShown = false;
    let lastLoggedUrl = "";
    let tick = 0;

    while (Date.now() < deadline) {
      let loggedIn = false;
      try {
        loggedIn = await provider.isLoggedIn(page, null);
      } catch {
        loggedIn = false;
      }
      if (loggedIn) {
        try {
          captured = await provider.capture(page, null);
        } catch (err) {
          // Logged-in but storage not ready; retry briefly.
          log(`Login detected but capture failed (${(err as Error).message}); retrying…`);
          await sleep(2000);
          continue;
        }
        break;
      }
      // keep the log truthful: exact page location + a periodic heartbeat so a
      // stuck run is always diagnosable from the output alone
      const url = page.url();
      if (url !== lastLoggedUrl) {
        lastLoggedUrl = url;
        log(`page at ${url.length > 64 ? url.slice(0, 64) + "…" : url}`);
      }
      if (++tick % 30 === 0) {
        log(`waiting for sign-in (${Math.round((Date.now() - startedAt) / 1000)}s) — complete it in the browser window`);
      }
      if (!noticeShown) {
        noticeShown = true;
        log("Waiting for you to complete the login (auto-detects when done)…");
      }
      await sleep(1500);
    }

    if (!captured) throw new NotLoggedInError(provider.id + " (login window timed out)");

    // Merge the FULL browser cookie jar (incl. httpOnly cookies invisible to
    // document.cookie) into the capture, restricted to the provider's origin.
    // Many providers (mimo/aistudio serviceToken, kimi-auth, tencent SSO) set
    // httpOnly cookies that `capture` cannot see through page.evaluate.
    try {
      const jar = await context.cookies();
      const host = new URL(provider.loginUrl).hostname;
      for (const c of jar) {
        if (c.name in captured.cookies) continue;
        const d = c.domain.replace(/^\./, "").toLowerCase();
        if (d === host || host.endsWith(d) || d.endsWith(host)) {
          captured.cookies[c.name] = c.value;
        }
      }
    } catch {
      /* structural page without a usable context (tests) — capture values only */
    }

    if (opts.extraCookies && Object.keys(opts.extraCookies).length) {
      captured = {
        ...captured,
        cookies: { ...captured.cookies, ...opts.extraCookies },
      };
    }
    const ua = await page.evaluate(() => navigator.userAgent).catch(() => "");
    captured = {
      ...captured,
      headers: { ...(captured.headers ?? {}), "user-agent": String(ua ?? "") },
      capturedAt: new Date().toISOString(),
    };
    shouldClose = !opts.keepOpen;
    return captured;
  } finally {
    if (shouldClose && context) {
      try {
        await context.close();
      } catch {
        /* already closed */
      }
    }
  }
}
