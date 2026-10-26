import type { AuthData, ProviderDefinition } from "./types.js";
import { parseCookieString } from "./cookies.js";
import { sleep } from "./config.js";
import { NotLoggedInError } from "./errors.js";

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
}

export interface LoginFlow {
  close(): Promise<void>;
  authOrNull(): Promise<AuthData | null>;
}

/**
 * Interactive browser login: opens the provider's login URL in a real Chromium
 * window, polls `isLoggedIn` tick-by-tick, then runs `capture` and returns the
 * captured {@link AuthData}.
 */
export async function interactiveLogin(
  provider: ProviderDefinition,
  opts: LoginFlowOptions = {},
): Promise<AuthData> {
  const log = opts.onStep ?? (() => {});
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: opts.headless ?? false,
    ...(opts.chromiumPath ? { executablePath: opts.chromiumPath } : {}),
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      locale: "en-US",
      timezoneId: "UTC",
    });
    const page = await context.newPage();
    log(`Opening ${provider.loginUrl} — log in there, we will detect it automatically`);
    await page.goto(provider.loginUrl, { waitUntil: "domcontentloaded" }).catch(() => {});

    const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60_000);
    let captured: AuthData | null = null;
    let noticeShown = false;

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
      if (!noticeShown) {
        noticeShown = true;
        log("Waiting for you to complete the login (auto-detects when done)…");
      }
      await sleep(1500);
    }

    if (!captured) throw new NotLoggedInError(provider.id + " (login window timed out)");

    if (opts.extraCookies && Object.keys(opts.extraCookies).length) {
      captured = {
        ...captured,
        cookies: { ...captured.cookies, ...opts.extraCookies },
      };
    }
    captured = {
      ...captured,
      headers: { ...(captured.headers ?? {}), "user-agent": (await page.evaluate(() => navigator.userAgent)) ?? "" },
      capturedAt: new Date().toISOString(),
    };
    if (!opts.keepOpen) await browser.close();
    return captured;
  } finally {
    try { await browser.close(); } catch { /* already closed */ }
  }
}
