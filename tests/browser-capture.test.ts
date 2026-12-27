import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { WebSocketServer } from "ws";
import { captureFromRunningBrowser } from "../src/core/browser-capture.js";
import type { ProviderDefinition, ChatChunk } from "../src/core/types.js";

/**
 * Minimal fake CDP endpoint: /json/new + /json/close over HTTP and a single
 * WebSocket target that answers the handful of Runtime/Storage methods the
 * capture page uses. Keeps the raw-CDP capture path testable offline.
 */

let server: http.Server;
let wss: WebSocketServer;
let port = 0;
let tabSeq = 0;
const openedTabs: string[] = [];
const closedTabs: string[] = [];
const activeSockets = new Set<import("ws").WebSocket>();

function startFakeCdp(): Promise<void> {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const url = req.url ?? "";
      if (url.startsWith("/json/new")) {
        const id = `tab-${++tabSeq}`;
        openedTabs.push(id);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` }));
        return;
      }
      if (url.startsWith("/json/close/")) {
        closedTabs.push(url.slice("/json/close/".length));
        res.writeHead(200);
        res.end("ok");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    wss = new WebSocketServer({ server });
    wss.on("connection", (ws, req) => {
      if (!req.url?.startsWith("/devtools/page/")) {
        ws.close();
        return;
      }
      activeSockets.add(ws);
      ws.on("close", () => activeSockets.delete(ws));
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: { expression?: string };
        };
        let result: unknown = {};
        if (msg.method === "Runtime.evaluate") {
          const expr = msg.params?.expression ?? "";
          if (expr.includes("location.href")) result = { result: { value: "https://provider.test/app" } };
          else if (expr.includes("document.readyState")) result = { result: { value: "complete" } };
          else if (expr.includes("navigator.userAgent")) result = { result: { value: "FakeUA/1.0" } };
          else result = { result: { value: "page-value" } };
        } else if (msg.method === "Storage.getCookies") {
          result = {
            cookies: [
              { name: "sid", value: "jar-cookie", domain: ".provider.test", expires: -1 },
              { name: "dup", value: "from-jar", domain: "provider.test" },
              { name: "stale", value: "old", domain: ".provider.test", expires: 1 },
            ],
          };
        }
        ws.send(JSON.stringify({ id: msg.id, result }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      port = typeof addr === "object" && addr ? addr.port : 0;
      resolve();
    });
  });
}

function makeProvider(overrides: Partial<ProviderDefinition> = {}): ProviderDefinition {
  return {
    id: "fakecdp",
    name: "Fake CDP",
    loginUrl: "https://provider.test/app",
    models: ["m"],
    defaultModel: "m",
    async isLoggedIn(page) {
      return page.url().startsWith("https://provider.test");
    },
    async capture(page) {
      expect(page.url()).toBe("https://provider.test/app");
      return {
        provider: "fakecdp",
        origin: "https://provider.test",
        cookies: { dup: "from-page", extra: "1" },
        capturedAt: "earlier",
      };
    },
    async validate() {},
    async *chat(): AsyncGenerator<ChatChunk> {},
    ...overrides,
  };
}

beforeAll(async () => {
  await startFakeCdp();
});

afterAll(async () => {
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("captureFromRunningBrowser (raw CDP)", () => {
  it("refuses to save when the provider says the tab is signed out", async () => {
    const startClosed = closedTabs.length;
    let captured = false;
    const p = makeProvider({
      async isLoggedIn() {
        return false;
      },
      async capture() {
        captured = true;
        throw new Error("capture should not run when signed out");
      },
    });
    await expect(
      captureFromRunningBrowser(p, port, { waitForSignIn: false, loginTimeoutMs: 60, loginPollMs: 10 }),
    ).rejects.toThrow(/not signed in in the running browser/);
    expect(captured).toBe(false);
    expect(closedTabs.slice(startClosed)).toHaveLength(1);
  });

  it("keeps the same tab open while waiting for sign-in, prompts via onStep, captures, then closes", async () => {
    const startOpened = openedTabs.length;
    const startClosed = closedTabs.length;
    let signedIn = false;
    let capturedCount = 0;
    const steps: string[] = [];
    let closedAtPrompt = false;
    let openedAtPrompt = 0;

    const p = makeProvider({
      async isLoggedIn() {
        return signedIn;
      },
      async capture(page) {
        capturedCount++;
        expect(page.url()).toBe("https://provider.test/app");
        // Must still be open during capture
        expect(closedTabs.slice(startClosed)).toHaveLength(0);
        return {
          provider: "fakecdp",
          origin: "https://provider.test",
          cookies: { dup: "from-page", extra: "1" },
          capturedAt: "earlier",
        };
      },
    });

    const res = await captureFromRunningBrowser(p, port, {
      waitForSignIn: true,
      initialCheckMs: 30,
      loginTimeoutMs: 5_000,
      loginPollMs: 10,
      onStep(msg) {
        steps.push(msg);
        openedAtPrompt = openedTabs.length - startOpened;
        closedAtPrompt = closedTabs.length > startClosed;
        setTimeout(() => {
          signedIn = true;
        }, 25);
      },
    });

    expect(steps.some((m) => /not signed in yet/i.test(m))).toBe(true);
    expect(openedAtPrompt).toBe(1);
    expect(closedAtPrompt).toBe(false);
    expect(openedTabs.slice(startOpened)).toHaveLength(1);
    expect(capturedCount).toBe(1);
    expect(res.auth.cookies).toEqual({ dup: "from-page", extra: "1", sid: "jar-cookie" });
    expect(closedTabs.slice(startClosed)).toEqual(openedTabs.slice(startOpened));
  });

  it("stops polling promptly and closes the tab when aborted via signal", async () => {
    const startOpened = openedTabs.length;
    const startClosed = closedTabs.length;
    const ctrl = new AbortController();
    let captured = false;

    const p = makeProvider({
      async isLoggedIn() {
        return false;
      },
      async capture() {
        captured = true;
        throw new Error("capture should not run after abort");
      },
    });

    const startedAt = Date.now();
    await expect(
      captureFromRunningBrowser(p, port, {
        waitForSignIn: true,
        initialCheckMs: 20,
        loginTimeoutMs: 30_000,
        loginPollMs: 10,
        signal: ctrl.signal,
        onStep() {
          ctrl.abort();
        },
      }),
    ).rejects.toThrow(/cancelled/i);

    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(captured).toBe(false);
    expect(openedTabs.slice(startOpened)).toHaveLength(1);
    expect(closedTabs.slice(startClosed)).toEqual(openedTabs.slice(startOpened));
  });

  it("fails cleanly without hanging if the user closes the tab while waiting", async () => {
    const startClosed = closedTabs.length;
    const p = makeProvider({
      async isLoggedIn() {
        return false;
      },
    });

    const startedAt = Date.now();
    await expect(
      captureFromRunningBrowser(p, port, {
        waitForSignIn: true,
        initialCheckMs: 20,
        loginTimeoutMs: 30_000,
        loginPollMs: 10,
        onStep() {
          for (const ws of activeSockets) ws.close();
        },
      }),
    ).rejects.toThrow(/tab was closed/i);

    expect(Date.now() - startedAt).toBeLessThan(3_000);
    // Remote closed the tab, so we don't try to close it again.
    expect(closedTabs.slice(startClosed)).toHaveLength(0);
  });

  it("runs provider capture, merges the browser jar, drops expired cookies and sets the UA", async () => {
    const startClosed = closedTabs.length;
    const p = makeProvider();
    const res = await captureFromRunningBrowser(p, port, { loginTimeoutMs: 1000, loginPollMs: 10 });
    expect(res.auth.provider).toBe("fakecdp");
    expect(res.auth.origin).toBe("https://provider.test");
    // page-captured values win over the jar; httpOnly jar cookies are added;
    // the expired jar cookie is skipped.
    expect(res.auth.cookies).toEqual({ dup: "from-page", extra: "1", sid: "jar-cookie" });
    expect(res.cookieCount).toBe(3);
    expect(res.userAgent).toBe("FakeUA/1.0");
    expect(res.auth.headers?.["user-agent"]).toBe("FakeUA/1.0");
    expect(typeof res.auth.capturedAt).toBe("string");
    expect(res.auth.capturedAt).not.toBe("earlier");
    expect(closedTabs.slice(startClosed)).toHaveLength(1);
  });

  it("fails with a CDP error when no debugger answers on the port", async () => {
    // Bind then release a port so nothing is listening there.
    const tmp = http.createServer();
    await new Promise<void>((r) => tmp.listen(0, "127.0.0.1", () => r()));
    const deadPort = (tmp.address() as { port: number }).port;
    await new Promise<void>((r) => tmp.close(() => r()));
    const p = makeProvider();
    await expect(
      captureFromRunningBrowser(p, deadPort, { loginTimeoutMs: 50, loginPollMs: 10 }),
    ).rejects.toThrow(/no Chrome with remote debugging on port/);
  });
});
