import type WebSocket from "ws";
import fs from "node:fs";

/**
 * Pull cookies straight out of a RUNNING, signed-in Chrome over the Chrome
 * DevTools Protocol.
 *
 * Why this exists (and why the Playwright snapshot path can't replace it):
 *   - Reading Chrome's `Cookies` SQLite file is impossible while Chrome runs
 *     (the main DB is held under an exclusive lock → EBUSY on every open).
 *   - Chrome 156 refuses `--remote-debugging-port` on the DEFAULT user-data
 *     directory ("DevTools remote debugging requires a non-default data
 *     directory"), and pointing a second instance at the same profile dir risks
 *     two writers on one SQLite file.
 *   ⇒ the only safe route to live cookies on the user's real profile is CDP,
 *     with Chrome started by the user carrying the flag.
 *
 * CDP decrypts cookies inside Chrome, so app-bound (`v20`) Google session
 * cookies come back as plain values — this is the only path that works for
 * gemini.google.com on this machine.
 */

/** A cookie as returned by `Network.getCookies` / `Storage.getCookies`. */
export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  size: number;
  httpOnly: boolean;
  secure: boolean;
  session: boolean;
  sameSite: string;
  priority?: string;
  sameParty?: boolean;
  sourceScheme?: string;
  sourcePort?: number;
  partitionKey?: string;
}

export const DEFAULT_CDP_PORTS = [9222, 9223, 9224] as const;

export class CdpUnavailableError extends Error {
  constructor(readonly triedPorts: readonly number[], cause?: unknown) {
    const ports = triedPorts.join(", ");
    super(
      `no Chrome with remote debugging on port ${ports}\n` +
        `  (Brave and Chromium work too — Chrome, Brave or Chromium started with the flag is fine.)\n` +
        `  Close the browser completely, then relaunch it with the debugger open:\n` +
        `    ${relaunchCommand(triedPorts[0] ?? 9222)}\n` +
        `  (Chrome refuses the flag on the default profile when it is already running, so the restart is required — ` +
        `tabs restore afterwards)`,
    );
    this.name = "CdpUnavailableError";
    if (cause) this.cause = cause;
  }
}

export function chromeExecutablePaths(): string[] {
  const bases = [
    process.env["ProgramFiles(x86)"],
    process.env["ProgramFiles"],
    process.env["LOCALAPPDATA"],
  ].filter((b): b is string => Boolean(b));
  const out: string[] = [];
  for (const b of bases) {
    out.push(`${b}\\Google\\Chrome\\Application\\chrome.exe`);
    out.push(`${b}\\Chromium\\Application\\chrome.exe`);
  }
  // dedupe, keep order. On this machine Chrome lives under Program Files (x86),
  // so listing it first means relaunchCommand() prints a path that resolves.
  return [...new Set(out)];
}

/** Brave/Chromium-family executables (Brave is Chromium, so CDP works identically). */
export function braveExecutablePaths(): string[] {
  const bases = [
    process.env["ProgramFiles(x86)"],
    process.env["ProgramFiles"],
    process.env["LOCALAPPDATA"],
  ].filter((b): b is string => Boolean(b));
  const out: string[] = [];
  for (const b of bases) {
    out.push(`${b}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`);
  }
  return [...new Set(out)];
}

/** Edge executables (Chromium-based, so CDP works identically). */
export function edgeExecutablePaths(): string[] {
  const bases = [
    process.env["ProgramFiles(x86)"],
    process.env["ProgramFiles"],
    process.env["LOCALAPPDATA"],
  ].filter((b): b is string => Boolean(b));
  const out: string[] = [];
  for (const b of bases) {
    out.push(`${b}\\Microsoft\\Edge\\Application\\msedge.exe`);
  }
  return [...new Set(out)];
}

/** Every supported Chromium-family browser path, Chrome first. */
export function browserExecutablePaths(): string[] {
  return [...chromeExecutablePaths(), ...braveExecutablePaths(), ...edgeExecutablePaths()];
}

export function relaunchCommand(port = 9222): string {
  const installed = browserExecutablePaths().find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  const exe = installed ?? browserExecutablePaths()[0] ?? "chrome.exe";
  return `"${exe}" --remote-debugging-port=${port}`;
}

interface CdpTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

async function cdpTargets(port: number): Promise<CdpTargetInfo[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`CDP /json/list → ${res.status}`);
  return (await res.json()) as CdpTargetInfo[];
}

/** Is a debug-gable Chrome answering on any of the default ports? */
export async function findCdpPort(ports: readonly number[] = DEFAULT_CDP_PORTS): Promise<number | undefined> {
  for (const port of ports) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(800),
      });
      if (res.ok) return port;
    } catch {
      /* not on this port */
    }
  }
  return undefined;
}

interface Rpc {
  send<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): void;
}

async function rpc(target: CdpTargetInfo, wsUrl: string): Promise<Rpc> {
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

/** Domain-match test mirroring what the browser would put on the wire. */
export function hostMatches(cookieDomain: string, origin: string): boolean {
  const cd = cookieDomain.replace(/^\./, "").toLowerCase();
  let oh: string;
  try {
    oh = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  return cd === oh || oh.endsWith(`.${cd}`) || cd.endsWith(`.${oh}`);
}

export interface ChromeCookieCapture {
  cookies: Record<string, string>;
  /** Raw `Cookie:` header value, ready for `--cookie`. */
  header: string;
  userAgent: string;
  totalSeen: number;
}

/**
 * Read the cookies for one origin out of a running, debug-enabled Chrome.
 *
 * Attaches to the first real page target (creating a blank one if the browser
 * has no tab). Reads the whole jar, then filters by domain — filtering by
 * `Network.getCookies({urls})` only matches cookies already present in that
 * target's network context, which would drop Google's httpOnly session cookies.
 */
export async function readChromeCookies(origin: string, port?: number): Promise<ChromeCookieCapture> {
  const resolvedPort = port ?? (await findCdpPort());
  if (resolvedPort === undefined) throw new CdpUnavailableError(DEFAULT_CDP_PORTS);

  const targets = await cdpTargets(resolvedPort);
  let page = targets.find((t) => t.type === "page" && !t.url.startsWith("chrome://"));
  if (!page?.webSocketDebuggerUrl) {
    const blank = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (blank) page = blank;
  }
  if (!page?.webSocketDebuggerUrl) {
    throw new Error(`no CDP page target on port ${resolvedPort} — open a tab in Chrome and retry`);
  }

  const r = await rpc(page, page.webSocketDebuggerUrl);
  try {
    // Network must be enabled for getCookies to see the session jar
    await r.send("Network.enable");
    let all: CdpCookie[] = [];
    try {
      all = (await r.send<{ cookies: CdpCookie[] }>("Storage.getCookies", {})).cookies ?? [];
    } catch {
      all = (await r.send<{ cookies: CdpCookie[] }>("Network.getCookies", {})).cookies ?? [];
    }

    // Most precise: ask the browser to mint a Cookie header for the origin.
    let header: string | undefined;
    try {
      const res = await r.send<{ cookies: Array<{ name: string; value: string }> }>("Network.getCookies", {
        urls: [origin],
      });
      header = (res.cookies ?? []).map((c) => `${c.name}=${c.value}`).join("; ") || undefined;
    } catch {
      /* fall back to the filtered jar below */
    }

    const cookies: Record<string, string> = {};
    if (header) {
      for (const part of header.split("; ")) {
        const i = part.indexOf("=");
        if (i > 0) cookies[part.slice(0, i)] = part.slice(i + 1);
      }
    } else {
      for (const c of all) {
        if (hostMatches(c.domain, origin) && c.name) cookies[c.name] = c.value;
      }
      header = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
    }

    let userAgent = "";
    try {
      const v = (await r.send<{ userAgent: string }>("Browser.getVersion", {})).userAgent;
      userAgent = v ?? "";
    } catch {
      /* optional */
    }

    return { cookies, header, userAgent, totalSeen: all.length };
  } finally {
    r.close();
  }
}
