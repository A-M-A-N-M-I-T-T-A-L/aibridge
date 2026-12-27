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
  isClosed(): boolean;
  isClosedByRemote(): boolean;
  onClose(cb: () => void): () => void;
}

function abortError(providerId: string): Error {
  const err = new Error(`${providerId}: login cancelled`);
  err.name = "AbortError";
  return err;
}

function tabClosedError(providerId: string): Error {
  return new Error(`${providerId}: browser tab was closed before login completed`);
}

function waitAbortable(ms: number, signal?: AbortSignal, rpc?: Rpc): Promise<void> {
  if (ms <= 0 || signal?.aborted || rpc?.isClosed()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let offClose: (() => void) | undefined;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      offClose?.();
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    if (rpc) offClose = rpc.onClose(done);
  });
}

async function openRpc(wsUrl: string): Promise<Rpc> {
  const { default: WebSocketClient } = (await import("ws")) as { default: typeof WebSocket };
  const ws = new WebSocketClient(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
  let nextId = 0;
  let closed = false;
  let closedByClient = false;
  const closeListeners = new Set<() => void>();
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const markClosed = (reason: string) => {
    if (closed) return;
    closed = true;
    const err = new Error(reason);
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    for (const cb of closeListeners) cb();
    closeListeners.clear();
  };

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
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (e: Error) => {
      cleanup();
      reject(e);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("CDP tab was closed"));
    };
    const cleanup = () => {
      ws.off("open", onOpen);
      ws.off("error", onError);
      ws.off("close", onClose);
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
    ws.once("close", onClose);
  });

  ws.on("close", () => markClosed(closedByClient ? "CDP connection closed" : "CDP tab was closed"));
  ws.on("error", (err: Error) => markClosed(`CDP websocket error: ${err.message}`));

  return {
    send<T>(method: string, params: Record<string, unknown> = {}) {
      if (closed) return Promise.reject(new Error(closedByClient ? "CDP connection closed" : "CDP tab was closed"));
      const id = ++nextId;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (err) {
          pending.delete(id);
          reject(err as Error);
        }
      });
    },
    close() {
      closedByClient = true;
      markClosed("CDP connection closed");
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
    },
    isClosed() {
      return closed;
    },
    isClosedByRemote() {
      return closed && !closedByClient;
    },
    onClose(cb: () => void) {
      if (closed) {
        cb();
        return () => {};
      }
      closeListeners.add(cb);
      return () => {
        closeListeners.delete(cb);
      };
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
    private readonly signal?: AbortSignal,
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

  async syncUrl(): Promise<void> {
    try {
      const href = await this.evaluate(() => location.href);
      if (typeof href === "string" && href) this.currentUrl = href;
    } catch {
      /* keep last known url */
    }
  }

  async goto(url: string): Promise<unknown> {
    await this.ensureEnabled();
    await this.rpc.send("Page.navigate", { url });
    this.currentUrl = url;
    await this.waitForLoad();
    await this.syncUrl();
    await this.waitForTimeout(800);
    return undefined;
  }

  private async waitForLoad(): Promise<void> {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && !this.signal?.aborted && !this.rpc.isClosed()) {
      try {
        const state = await this.evaluate(() => document.readyState);
        if (state === "complete") return;
      } catch {
        if (this.signal?.aborted || this.rpc.isClosed()) return;
        /* execution context may not exist yet */
      }
      await this.waitForTimeout(200);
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
    await waitAbortable(ms, this.signal, this.rpc);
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

export interface BrowserCaptureOptions {
  /** Keep the tab open and wait for the user to finish signing in instead of failing fast. */
  waitForSignIn?: boolean;
  /** Progress callback for sign-in prompt and periodic heartbeat messages. */
  onStep?: (msg: string) => void;
  /** Abort signal to cancel polling promptly and close the opened tab. */
  signal?: AbortSignal;
  /** Max time to wait for sign-in (defaults to 10 min when `waitForSignIn` is true, 10 s otherwise). */
  loginTimeoutMs?: number;
  /** Fast initial check window when `waitForSignIn` is true before prompting the user (default 3 s). */
  initialCheckMs?: number;
  /** Polling interval override in ms. */
  loginPollMs?: number;
}

export interface BrowserCaptureResult {
  auth: AuthData;
  cookieCount: number;
  userAgent: string;
}

const HEARTBEAT_MS = 30_000;

/**
 * Open a temporary tab in the running browser, let the provider capture its
 * own session, merge the full cookie jar for the provider's origin, and close
 * the tab.
 */
export async function captureFromRunningBrowser(
  provider: ProviderDefinition,
  port?: number,
  opts: BrowserCaptureOptions = {},
): Promise<BrowserCaptureResult> {
  if (opts.signal?.aborted) throw abortError(provider.id);

  const resolvedPort = port ?? (await findCdpPort());
  if (resolvedPort === undefined) throw new CdpUnavailableError(DEFAULT_CDP_PORTS);
  if (opts.signal?.aborted) throw abortError(provider.id);

  let target: CdpTarget;
  try {
    target = await createTab(resolvedPort);
  } catch (err) {
    throw new CdpUnavailableError([resolvedPort], err);
  }
  if (!target.webSocketDebuggerUrl) throw new Error("CDP tab has no websocket url");
  let rpc: Rpc | undefined;
  const onAbort = () => {
    rpc?.close();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (opts.signal?.aborted) throw abortError(provider.id);
    rpc = await openRpc(target.webSocketDebuggerUrl);
    if (opts.signal?.aborted) throw abortError(provider.id);

    const page = new CdpBrowserPage(rpc, resolvedPort, opts.signal);
    await page.goto(provider.loginUrl);

    // Wait briefly for the SPA to hydrate its session, then require the
    // provider's own login check to pass before saving anything — otherwise a
    // signed-out tab would persist an empty/bogus session. When `waitForSignIn`
    // is true, keep this exact tab open and keep watching until sign-in completes.
    if (typeof provider.isLoggedIn === "function") {
      const waitForSignIn = opts.waitForSignIn === true;
      const totalTimeoutMs = opts.loginTimeoutMs ?? (waitForSignIn ? 10 * 60_000 : 10_000);
      const initialCheckMs = Math.min(opts.initialCheckMs ?? 3_000, totalTimeoutMs);
      const start = Date.now();
      const totalDeadline = start + totalTimeoutMs;
      const initialDeadline = waitForSignIn ? start + initialCheckMs : totalDeadline;
      const initialPollMs = opts.loginPollMs ?? 400;
      const waitPollMs = opts.loginPollMs ?? 1_000;

      const checkOnce = async (): Promise<boolean> => {
        if (opts.signal?.aborted) throw abortError(provider.id);
        if (rpc!.isClosedByRemote()) throw tabClosedError(provider.id);
        try {
          return await provider.isLoggedIn(page, null);
        } catch {
          if (opts.signal?.aborted) throw abortError(provider.id);
          if (rpc!.isClosedByRemote()) throw tabClosedError(provider.id);
          return false; /* hydration or redirect still in flight */
        }
      };

      let loggedIn = false;
      while (true) {
        if (await checkOnce()) {
          loggedIn = true;
          break;
        }
        if (Date.now() >= initialDeadline) break;
        await waitAbortable(Math.min(initialPollMs, Math.max(0, initialDeadline - Date.now())), opts.signal, rpc);
      }

      if (!loggedIn && waitForSignIn) {
        if (opts.signal?.aborted) throw abortError(provider.id);
        if (rpc.isClosedByRemote()) throw tabClosedError(provider.id);
        if (Date.now() < totalDeadline) {
          opts.onStep?.(
            "Not signed in yet — complete login in the tab opened in your browser (detecting automatically)…",
          );
          let lastHeartbeat = Date.now();
          while (Date.now() < totalDeadline) {
            await waitAbortable(Math.min(waitPollMs, Math.max(0, totalDeadline - Date.now())), opts.signal, rpc);
            if (await checkOnce()) {
              loggedIn = true;
              break;
            }
            const now = Date.now();
            if (now - lastHeartbeat >= HEARTBEAT_MS && now < totalDeadline) {
              const elapsedSec = Math.round((now - start) / 1000);
              opts.onStep?.(`Still waiting for ${provider.name} sign-in in your browser tab (${elapsedSec}s elapsed)…`);
              lastHeartbeat = now;
            }
          }
        }
      }

      if (opts.signal?.aborted) throw abortError(provider.id);
      if (rpc.isClosedByRemote()) throw tabClosedError(provider.id);
      if (!loggedIn) {
        throw new Error(
          waitForSignIn
            ? `${provider.id}: login timed out after ${Math.round(totalTimeoutMs / 1000)}s — finish signing in at ${provider.loginUrl} and retry`
            : `${provider.id}: not signed in in the running browser — log in at ${provider.loginUrl} first, then retry`,
        );
      }
    }

    if (opts.signal?.aborted) throw abortError(provider.id);
    if (rpc.isClosedByRemote()) throw tabClosedError(provider.id);
    await page.syncUrl();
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
  } catch (err) {
    if (opts.signal?.aborted) throw abortError(provider.id);
    if (rpc?.isClosedByRemote()) throw tabClosedError(provider.id);
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    const shouldCloseTab = rpc ? !rpc.isClosedByRemote() : true;
    rpc?.close();
    if (shouldCloseTab) {
      await closeTab(resolvedPort, target.id);
    }
  }
}
