import type WebSocket from "ws";
import type { AuthData, BrowserPage, ProviderDefinition } from "./types.js";
import {
  CdpUnavailableError,
  DEFAULT_CDP_PORTS,
  findCdpPort,
  hostMatches,
  type CdpCookie,
} from "./chrome-cookies.js";

/**
 * Capture a provider session from a RUNNING, debug-enabled browser over CDP.
 *
 * Unlike {@link readChromeCookies} (cookie-jar only), this drives a throwaway
 * tab through the provider's own `capture(page)` so localStorage tokens
 * (Qwen/Z.ai/DeepSeek/Kimi) and page-derived metadata (SPA versions, uids)
 * are captured too. The full httpOnly cookie jar is merged afterwards.
 *
 * Works with Chrome, Brave and Chromium — any Chromium that answers on a CDP
 * port. The user's real profile is never copied; cookies are decrypted by the
 * browser itself, so app-bound (`v20`) cookies work.
 */

interface CdpTarget {
  id: string;
  type?: string;
  webSocketDebuggerUrl?: string;
}

interface Rpc {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): void;
}

async function openRpc(wsUrl: string): Promise<Rpc> {
  const { default: WebSocketClient } = (await import("ws")) as { default: typeof WebSocket };
  const ws = new WebSocketClient(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
  let nextId = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  ws.on("message", (raw: Buffer | string) => {
    const msg = JSON.parse(String(raw)) as { id?: number; result?: unknown; error?: { message?: string } };
    if (typeof msg.id !== "number") return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
    else p.resolve(msg.result);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (e) => reject(e));
  });
  return {
    send<T>(method: string, params: Record<string, unknown> = {}) {
      const id = ++nextId;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
    },
  };
}

async function createTab(port: number): Promise<CdpTarget> {
  // Chromium >= 111 requires PUT for /json/new; older builds accept GET.
  let res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" });
  if (res.status === 405 || res.status === 404) {
    res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`);
  }
  if (!res.ok) throw new Error(`CDP /json/new → ${res.status}`);
  const target = (await res.json()) as CdpTarget;
  if (!target.webSocketDebuggerUrl) throw new Error("CDP /json/new returned no webSocketDebuggerUrl");
  return target;
}

async function closeTab(port: number, id: string): Promise<void> {
  try {
    await fetch(`http://127.0.0.1:${port}/json/close/${id}`, { signal: AbortSignal.timeout(3000) });
  } catch {
    /* best-effort */
  }
}

/** Minimal Playwright-like Page backed by raw CDP (no target enumeration). */
export class CdpBrowserPage implements BrowserPage {
  private currentUrl = "about:blank";
  private enabled = false;

  constructor(
    private readonly rpc: Rpc,
    private readonly port: number,
  ) {}

  private async ensureEnabled(): Promise<void> {
    if (this.enabled) return;
    await this.rpc.send("Page.enable");
    await this.rpc.send("Runtime.enable");
    await this.rpc.send("Network.enable");
    this.enabled = true;
  }

  url(): string {
    return this.currentUrl;
  }

  async goto(url: string): Promise<unknown> {
    await this.ensureEnabled();
    await this.rpc.send("Page.navigate", { url });
    this.currentUrl = url;
    await this.waitForLoad();
    try {
      const href = await this.evaluate(() => location.href);
      if (typeof href === "string" && href) this.currentUrl = href;
    } catch {
      /* keep requested url */
    }
    await this.waitForTimeout(800);
    return undefined;
  }

  private async waitForLoad(): Promise<void> {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate(() => document.readyState);
        if (state === "complete") return;
      } catch {
        /* execution context may not exist yet */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async evaluate<T>(fn: (arg?: unknown) => T, arg?: unknown): Promise<T> {
    await this.ensureEnabled();
    const expr = `(${fn.toString()})(${arg === undefined ? "undefined" : JSON.stringify(arg)})`;
    const res = await this.rpc.send<{
      result?: { value?: unknown; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "evaluation failed in browser",
      );
    }
    return res.result?.value as T;
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
  }

  context() {
    return {
      cookies: async (url?: string): Promise<CdpCookie[]> => {
        await this.ensureEnabled();
        const res = await this.rpc.send<{ cookies?: CdpCookie[] }>("Storage.getCookies", {});
        let cookies = res.cookies ?? [];
        if (url) cookies = cookies.filter((c) => hostMatches(c.domain, url));
        return cookies;
      },
    };
  }
}

export interface BrowserCaptureResult {
  auth: AuthData;
  cookieCount: number;
  userAgent: string;
}

/**
 * Open a temporary tab in the running browser, let the provider capture its
 * own session, merge the full cookie jar for the provider's origin, and close
 * the tab.
 */
export async function captureFromRunningBrowser(
  provider: ProviderDefinition,
  port?: number,
  opts: { loginTimeoutMs?: number; loginPollMs?: number } = {},
): Promise<BrowserCaptureResult> {
  const resolvedPort = port ?? (await findCdpPort());
  if (resolvedPort === undefined) throw new CdpUnavailableError(DEFAULT_CDP_PORTS);

  let target: CdpTarget;
  try {
    target = await createTab(resolvedPort);
  } catch (err) {
    throw new CdpUnavailableError([resolvedPort], err);
  }
  if (!target.webSocketDebuggerUrl) throw new Error("CDP tab has no websocket url");
  let rpc: Rpc | undefined;
  try {
    rpc = await openRpc(target.webSocketDebuggerUrl);
    const page = new CdpBrowserPage(rpc, resolvedPort);
    await page.goto(provider.loginUrl);

    // Wait briefly for the SPA to hydrate its session, then require the
    // provider's own login check to pass before saving anything — otherwise a
    // signed-out tab would persist an empty/bogus session.
    if (typeof provider.isLoggedIn === "function") {
      let loggedIn = false;
      const deadline = Date.now() + (opts.loginTimeoutMs ?? 10_000);
      while (Date.now() < deadline) {
        try {
          if (await provider.isLoggedIn(page, null)) {
            loggedIn = true;
            break;
          }
        } catch {
          /* hydration still in flight */
        }
        await page.waitForTimeout(opts.loginPollMs ?? 400);
      }
      if (!loggedIn) {
        throw new Error(
          `${provider.id}: not signed in in the running browser — log in at ${provider.loginUrl} first, then retry`,
        );
      }
    }

    const captured = await provider.capture(page, null);

    // Merge the full browser cookie jar (incl. httpOnly / parent-domain
    // cookies invisible to document.cookie), restricted to the provider origin.
    const jar = await page.context().cookies(provider.loginUrl);
    for (const c of jar) {
      if (!c.name || c.name in captured.cookies) continue;
      if (c.expires !== undefined && c.expires >= 0 && c.expires * 1000 < Date.now()) continue;
      captured.cookies[c.name] = c.value;
    }

    const ua = await page.evaluate(() => navigator.userAgent).catch(() => "");
    const auth: AuthData = {
      ...captured,
      headers: { ...(captured.headers ?? {}), ...(ua ? { "user-agent": String(ua) } : {}) },
      capturedAt: new Date().toISOString(),
    };
    return { auth, cookieCount: Object.keys(auth.cookies).length, userAgent: String(ua ?? "") };
  } finally {
    rpc?.close();
    await closeTab(resolvedPort, target.id);
  }
}
