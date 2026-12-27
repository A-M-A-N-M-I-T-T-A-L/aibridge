/**
 * Browser-context HTTP fallback for providers whose edge (Cloudflare) rejects
 * Node/undici TLS fingerprints even with a valid cookie jar.
 *
 * Playwright is imported lazily and only when a provider actually needs the
 * fallback. A headless Chromium instance is launched with the captured cookies
 * injected, the provider origin is opened, and the request is made from inside
 * the page so the TLS/HTTP2 fingerprint and Cloudflare clearance match a real
 * browser. Responses are buffered (`res.text()`) and returned to the caller.
 *
 * Set `AIBRIDGE_BROWSER_EXECUTABLE` to override the Chromium binary; otherwise
 * common Chrome/Chromium/Edge/Brave paths are probed and Playwright's bundled
 * Chromium is used as the last resort.
 */
import fs from "node:fs";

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
  request: BrowserFetchRequest;
  userAgent?: string;
  timeoutMs?: number;
}

export type BrowserFetcher = (opts: BrowserFetchOptions) => Promise<BrowserFetchResult>;

const CHROMIUM_CANDIDATES = [
  process.env.AIBRIDGE_BROWSER_EXECUTABLE,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe",
  "C:/Program Files (x86)/BraveSoftware/Brave-Browser/Application/brave.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
].filter((p): p is string => Boolean(p));

export function findChromiumExecutable(): string | undefined {
  for (const p of CHROMIUM_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* keep probing */
    }
  }
  return undefined;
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

/** Real headless-browser fetch: Playwright Chromium with injected cookies. */
export async function browserFetch(opts: BrowserFetchOptions): Promise<BrowserFetchResult> {
  const { chromium } = await import("playwright");
  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
  });
  const timeoutMs = opts.timeoutMs ?? 120_000;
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
    await browser.close().catch(() => undefined);
  }
}
