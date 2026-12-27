/**
 * Browser-context HTTP fallback for providers whose edge (Cloudflare) rejects
 * Node/undici TLS fingerprints even with a valid cookie jar.
 *
 * Playwright is imported lazily and only when a provider actually needs the
 * fallback. A headless Chromium instance is launched with the captured cookies
 * (and optional localStorage entries) injected, the provider origin is opened,
 * and the request is made from inside the page so the TLS/HTTP2 fingerprint
 * and Cloudflare clearance match a real browser. Responses are buffered
 * (`res.text()`) and returned to the caller.
 *
 * Set `AIBRIDGE_BROWSER_EXECUTABLE` to override the Chromium binary; otherwise
 * common Chrome, Brave, Edge, Chromium, and Vivaldi paths are probed.
 */
import fs from "node:fs";
import path from "node:path";
import { AibridgeError } from "./errors.js";

export interface BrowserFetchRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface BrowserFetchResult {
  status: number;
  contentType: string;
  text: string;
}

export interface BrowserFetchOptions {
  /** Origin to open first (e.g. "https://chat.mistral.ai") */
  origin: string;
  /** Path opened before the in-page fetch (default "/") */
  pagePath?: string;
  cookies: Record<string, string>;
  /** Optional localStorage key/value pairs injected for `origin` before page scripts run. */
  localStorage?: Record<string, string>;
  request: BrowserFetchRequest;
  userAgent?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type BrowserFetcher = (opts: BrowserFetchOptions) => Promise<BrowserFetchResult>;

export interface InstalledBrowser {
  name: string;
  path: string;
}

interface BrowserCandidate {
  name: string;
  path: string;
}

function browserCandidates(): BrowserCandidate[] {
  const out: BrowserCandidate[] = [];
  const envOverride = process.env["AIBRIDGE_BROWSER_EXECUTABLE"]?.trim();
  if (envOverride) {
    out.push({ name: "Custom (AIBRIDGE_BROWSER_EXECUTABLE)", path: envOverride });
  }

  const winBases = [
    process.env["ProgramFiles"],
    process.env["ProgramFiles(x86)"],
    process.env["LOCALAPPDATA"],
  ].filter((b): b is string => Boolean(b && b.trim()));

  for (const base of winBases) {
    out.push(
      { name: "Google Chrome", path: path.win32.join(base, "Google", "Chrome", "Application", "chrome.exe") },
      { name: "Brave", path: path.win32.join(base, "BraveSoftware", "Brave-Browser", "Application", "brave.exe") },
      { name: "Microsoft Edge", path: path.win32.join(base, "Microsoft", "Edge", "Application", "msedge.exe") },
      { name: "Chromium", path: path.win32.join(base, "Chromium", "Application", "chrome.exe") },
      { name: "Vivaldi", path: path.win32.join(base, "Vivaldi", "Application", "vivaldi.exe") },
    );
  }

  // macOS standard application bundles
  out.push(
    { name: "Google Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
    { name: "Brave", path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" },
    { name: "Microsoft Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
    { name: "Chromium", path: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
    { name: "Vivaldi", path: "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi" },
  );

  // Linux common binary paths
  out.push(
    { name: "Google Chrome", path: "/usr/bin/google-chrome" },
    { name: "Google Chrome", path: "/usr/bin/google-chrome-stable" },
    { name: "Brave", path: "/usr/bin/brave-browser" },
    { name: "Microsoft Edge", path: "/usr/bin/microsoft-edge" },
    { name: "Chromium", path: "/usr/bin/chromium" },
    { name: "Chromium", path: "/usr/bin/chromium-browser" },
    { name: "Vivaldi", path: "/usr/bin/vivaldi" },
  );

  const seen = new Set<string>();
  return out.filter((c) => {
    const key = process.platform === "win32" ? c.path.toLowerCase() : c.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Return the first installed Chromium-based browser executable found on this machine. */
export function findChromiumExecutable(): string | undefined {
  for (const c of browserCandidates()) {
    try {
      if (fs.existsSync(c.path)) return c.path;
    } catch {
      /* keep probing */
    }
  }
  return undefined;
}

/** List all Chromium-based browsers currently found on disk (useful for diagnostics). */
export function describeInstalledBrowsers(): InstalledBrowser[] {
  const found: InstalledBrowser[] = [];
  for (const c of browserCandidates()) {
    try {
      if (fs.existsSync(c.path)) found.push({ name: c.name, path: c.path });
    } catch {
      /* keep probing */
    }
  }
  return found;
}

/** Detect Playwright's missing-browser launch errors so users never see an install-box dump. */
export function isMissingBrowserLaunchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Executable doesn't exist|playwright install|Please run.*playwright|Failed to launch.*browser|Chromium distribution/i.test(
    msg,
  );
}

/** Build a friendly, actionable error when no Chromium-based browser can be launched. */
export function missingBrowserError(providerId?: string, overridePath?: string): AibridgeError {
  const target = providerId ?? "<provider>";
  const badOverride =
    overridePath && overridePath.trim()
      ? `\n  Configured executable was not found: ${overridePath}`
      : process.env["AIBRIDGE_BROWSER_EXECUTABLE"]?.trim()
        ? `\n  AIBRIDGE_BROWSER_EXECUTABLE was not found: ${process.env["AIBRIDGE_BROWSER_EXECUTABLE"].trim()}`
        : "";
  return new AibridgeError(
    `No Chromium-based browser (Chrome, Brave, Edge, Chromium, or Vivaldi) was found.${badOverride}\n` +
      `  Options:\n` +
      `    1. Install Google Chrome, Brave, or Microsoft Edge.\n` +
      `    2. Point AIBRIDGE_BROWSER_EXECUTABLE to your browser executable.\n` +
      `    3. Attach to an already-running debug browser: aibridge login ${target} --from-chrome\n` +
      `    4. Paste a Cookie header directly: aibridge login ${target} --cookie "<value>"`,
  );
}

/** Headers a browser will not let page JS set (or that the browser supplies). */
const FORBIDDEN_BROWSER_HEADERS = new Set([
  "cookie",
  "user-agent",
  "host",
  "content-length",
  "connection",
  "accept-encoding",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "sec-fetch-user",
  "upgrade-insecure-requests",
]);

export function sanitizeBrowserHeaders(headers: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!FORBIDDEN_BROWSER_HEADERS.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}

/** Real headless-browser fetch: Playwright Chromium driving an installed browser with injected cookies. */
export async function browserFetch(opts: BrowserFetchOptions): Promise<BrowserFetchResult> {
  const executablePath = findChromiumExecutable();
  if (!executablePath) throw missingBrowserError();

  const { chromium } = await import("playwright");
  let browser: import("playwright").Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
  } catch (err) {
    if (isMissingBrowserLaunchError(err)) throw missingBrowserError(undefined, executablePath);
    throw err;
  }

  const timeoutMs = opts.timeoutMs ?? 120_000;
  const onAbort = () => {
    void browser.close().catch(() => undefined);
  };
  if (opts.signal?.aborted) {
    await browser.close().catch(() => undefined);
    throw new Error("browser fetch aborted");
  }
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const context = await browser.newContext({
      userAgent: opts.userAgent,
      locale: "en-US",
      viewport: { width: 1280, height: 860 },
    });
    const cookieUrl = opts.origin;
    const cookies = Object.entries(opts.cookies)
      .filter(([name]) => Boolean(name))
      .map(([name, value]) => ({ name, value: String(value ?? ""), url: cookieUrl }));
    if (cookies.length) await context.addCookies(cookies);

    const lsEntries = Object.entries(opts.localStorage ?? {}).filter(([k]) => Boolean(k));
    if (lsEntries.length) {
      let targetOrigin = opts.origin;
      try {
        targetOrigin = new URL(opts.origin).origin;
      } catch {
        /* keep raw origin */
      }
      await context.addInitScript(
        ({ targetOrigin: expected, entries }: { targetOrigin: string; entries: Array<[string, string]> }) => {
          if (window.location.origin !== expected) return;
          for (const [k, v] of entries) {
            try {
              window.localStorage.setItem(k, v);
            } catch {
              /* storage unavailable */
            }
          }
        },
        { targetOrigin, entries: lsEntries },
      );
    }

    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    await page.goto(`${opts.origin}${opts.pagePath ?? "/"}`, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(30_000, timeoutMs),
    });
    await page.waitForTimeout(300).catch(() => undefined);

    const req = opts.request;
    const headers = sanitizeBrowserHeaders(req.headers);
    const method = (req.method ?? (req.body !== undefined ? "POST" : "GET")).toUpperCase();
    const fetchPromise = page.evaluate(
      async (r: { url: string; method: string; headers: Record<string, string>; body?: string }) => {
        const resp = await fetch(r.url, {
          method: r.method,
          headers: r.headers,
          ...(r.body !== undefined && r.method !== "GET" && r.method !== "HEAD" ? { body: r.body } : {}),
          credentials: "include",
        });
        const text = await resp.text();
        return {
          status: resp.status,
          contentType: resp.headers.get("content-type") ?? "",
          text,
        };
      },
      { url: req.url, method, headers, ...(req.body !== undefined ? { body: req.body } : {}) },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`browser fetch timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    try {
      return (await Promise.race([fetchPromise, timeout])) as BrowserFetchResult;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    await browser.close().catch(() => undefined);
  }
}
