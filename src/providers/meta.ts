/**
 * Provider: Meta AI — https://www.meta.ai (Llama-powered web chat).
 * Live-verified 2026-12-27 against a captured Brave session.
 *
 * Wire facts (research/providers/meta.md):
 * - Auth = the `.meta.ai` cookie jar; `ecto_1_sess` (httpOnly session token)
 *   plus `datr` (device cookie) are the credentials. `login meta --from-chrome`
 *   captures them straight from a running browser.
 * - Chat runs over the DGW WebSocket (`wss://gateway.meta.ai/ws/clippy`) with
 *   frames whose integrity is server-validated, so captured cookies cannot
 *   replay chat over plain HTTP/SSE. This adapter therefore drives the real
 *   www.meta.ai web app in a headless Chromium context with the captured
 *   cookies injected, using Playwright lazily (same browser binary discovery as
 *   `src/core/browser-http.ts`).
 * - Flow: open `https://www.meta.ai/`, wait for the composer
 *   `[contenteditable="true"][role="textbox"]`, optionally pick Thinking /
 *   Instant via the composer mode menu, fill the flattened prompt, click
 *   `button[aria-label="Send"]`, then poll the assistant article
 *   `[data-message-item="true"][data-message-role="assistant"]`:
 *     - `[data-testid="assistant-message"]` carries
 *       `data-streaming-state` (`INIT` → `STREAMING` → `DONE`) and
 *       `data-streaming-complete` (`true` when finished).
 *     - Answer text = `.prose` innerText (streams monotonically).
 *     - Live reasoning text = `p.text-text-secondary.text-footnote` outside
 *       `.prose` (visible while Thinking runs; collapses into "Show thinking"
 *       once the answer starts).
 * - Each call creates a conversation in Meta AI history; the driver best-effort
 *   deletes it afterwards and restores the account's previous Instant/Thinking
 *   mode if it had to switch modes for this call.
 */
import type {
  AuthData,
  BrowserPage,
  ChatChunk,
  ChatMessage,
  ChatOptions,
  ProviderDefinition,
} from "../core/types.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";
import { findChromiumExecutable } from "../core/browser-http.js";
import type { Browser, Page } from "playwright";

export const META_ORIGIN = "https://www.meta.ai";
export const META_HOME_URL = `${META_ORIGIN}/`;
export const META_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
export const META_COOKIE_SESSION = "ecto_1_sess";
export const META_COOKIE_DATR = "datr";
export const META_DEFAULT_MODEL = "llama-4";
export const metaModels = ["llama-4", "llama-4-maverick", "llama-4-scout"] as const;

/** Cookies the real site marks httpOnly (observed live 2026-12-27). */
export const META_HTTP_ONLY_COOKIES = new Set([
  META_COOKIE_SESSION,
  META_COOKIE_DATR,
  "rd_challenge",
  "abra_sess",
]);

/** Selectors shared by the browser driver and docs. */
export const META_SELECTORS = {
  editor: '[contenteditable="true"][role="textbox"]',
  send: 'button[aria-label="Send"]',
  assistantItem: '[data-message-item="true"][data-message-role="assistant"]',
  assistantMessage: '[data-testid="assistant-message"]',
  thinkingStatus: '[data-testid="thinking-status"]',
  modeOptionThinking: '[data-testid="composer-mode-option-think_hard"]',
  modeOptionInstant: '[data-testid="composer-mode-option-think_fast"]',
} as const;

/* ------------------------------------------------------------------ *
 * Prompt / auth helpers
 * ------------------------------------------------------------------ */

/** Fold OpenAI-style messages into the single prompt the web composer takes. */
export function buildMetaPrompt(messages: ChatMessage[]): string {
  if (messages.length === 0) return "";
  if (messages.length === 1) return messages[0]!.content;
  const labels: Record<string, string> = { system: "System", user: "User", assistant: "Assistant" };
  return messages.map((m) => `[${labels[m.role] ?? m.role}]\n${m.content}`).join("\n\n");
}

export function metaHasSession(auth: AuthData): boolean {
  return Boolean(auth.cookies[META_COOKIE_SESSION] && auth.cookies[META_COOKIE_DATR]);
}

export function missingMetaCookies(auth: AuthData): string[] {
  const missing: string[] = [];
  if (!auth.cookies[META_COOKIE_SESSION]) missing.push(META_COOKIE_SESSION);
  if (!auth.cookies[META_COOKIE_DATR]) missing.push(META_COOKIE_DATR);
  return missing;
}

/** Read all cookies for a URL from a Playwright-like page, incl. httpOnly. */
async function readJar(page: BrowserPage, url: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const ctx = (
    page as unknown as {
      context?: () => { cookies?: (u?: string) => Promise<Array<{ name: string; value: string }>> };
    }
  ).context;
  if (typeof ctx === "function") {
    try {
      const jar = (await ctx.call(page).cookies?.(url)) ?? [];
      for (const c of jar) if (c?.name && typeof c.value === "string") out[c.name] = c.value;
    } catch {
      /* fall back to document.cookie */
    }
  }
  try {
    const raw = (await page.evaluate(() => document.cookie)) ?? "";
    for (const part of raw.split(/;\s*/)) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        const k = part.slice(0, eq).trim();
        if (!(k in out)) out[k] = part.slice(eq + 1).trim();
      }
    }
  } catch {
    /* page unreadable */
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Browser transport (injectable for offline tests)
 * ------------------------------------------------------------------ */

export interface MetaBrowserSessionOptions {
  cookies: Record<string, string>;
  userAgent?: string;
  /** Overall deadline for the headless browser operation. Default 300s for chat, 25s for validate. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface MetaBrowserChatOptions extends MetaBrowserSessionOptions {
  prompt: string;
  model?: string;
  thinking?: boolean;
}

export interface MetaBrowserTransport {
  /** True when the injected cookie jar shows the signed-in composer on meta.ai. */
  isLoggedIn(opts: MetaBrowserSessionOptions): Promise<boolean>;
  /** Drive the web UI for one prompt and yield reasoning/content deltas. */
  chat(opts: MetaBrowserChatOptions): AsyncGenerator<ChatChunk>;
}

export interface MetaCookieParam {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: "Lax";
}

/** Turn the captured jar back into Playwright cookies scoped to `.meta.ai`. */
export function metaCookieParams(cookies: Record<string, string>): MetaCookieParam[] {
  const out: MetaCookieParam[] = [];
  for (const [name, raw] of Object.entries(cookies)) {
    if (!name || typeof raw !== "string" || raw.length === 0) continue;
    out.push({
      name,
      value: raw,
      domain: ".meta.ai",
      path: "/",
      secure: true,
      httpOnly: META_HTTP_ONLY_COOKIES.has(name),
      sameSite: "Lax",
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * DOM snapshot / streaming deltas (pure helpers for tests)
 * ------------------------------------------------------------------ */

export interface MetaSnapshot {
  url: string;
  assistantCount: number;
  hasAssistant: boolean;
  state: string;
  complete: boolean;
  answer: string;
  reasoning: string;
  signedOut: boolean;
  alert: string;
}

export interface MetaStreamState {
  answer: string;
  reasoning: string;
}

/**
 * Compute the append-only delta for a UI snapshot that may be rewritten
 * (e.g. Meta's live reasoning body drops an earlier phase paragraph when the
 * next phase starts). If the new snapshot overlaps an already-emitted suffix,
 * only the genuinely new remainder is returned.
 */
export function appendMetaDelta(emitted: string, next: string): string {
  if (!next || next === emitted) return "";
  if (next.startsWith(emitted)) return next.slice(emitted.length);
  if (emitted.startsWith(next)) return ""; // lagging snapshot
  const max = Math.min(emitted.length, next.length, 4096);
  for (let len = max; len > 0; len--) {
    if (emitted.endsWith(next.slice(0, len))) return next.slice(len);
  }
  return next;
}

/** Fold the next DOM snapshot into ChatChunks, updating `state` in place. */
export function metaSnapshotChunks(
  state: MetaStreamState,
  snap: Pick<MetaSnapshot, "answer" | "reasoning">,
): ChatChunk[] {
  const out: ChatChunk[] = [];
  const reasoningDelta = appendMetaDelta(state.reasoning, snap.reasoning || "");
  if (reasoningDelta) {
    state.reasoning += reasoningDelta;
    out.push({ reasoning: reasoningDelta });
  }
  const answerDelta = appendMetaDelta(state.answer, snap.answer || "");
  if (answerDelta) {
    state.answer += answerDelta;
    out.push({ content: answerDelta });
  }
  return out;
}

/**
 * Runs inside the page (passed to `page.evaluate`): read the live assistant DOM.
 * Keep this self-contained — it is serialized and executed in the browser.
 */
export function metaSnapshotInPage(): MetaSnapshot {
  const url = location.href;
  const alertEl = document.querySelector('[role="alert"]');
  const alert = (alertEl?.textContent || "").trim().slice(0, 300);
  const editor = document.querySelector('[contenteditable="true"][role="textbox"]');
  const signIn = Array.from(document.querySelectorAll("a, button")).some(
    (el) => (el.textContent || "").trim() === "Log in",
  );
  const signedOut = !editor && signIn;
  const articles = Array.from(
    document.querySelectorAll('[data-message-item="true"][data-message-role="assistant"]'),
  );
  const article = articles[articles.length - 1] as HTMLElement | undefined;
  if (!article) {
    return {
      url,
      assistantCount: 0,
      hasAssistant: false,
      state: "",
      complete: false,
      answer: "",
      reasoning: "",
      signedOut,
      alert,
    };
  }
  const message = article.querySelector('[data-testid="assistant-message"]');
  const state = message?.getAttribute("data-streaming-state") || "";
  const complete = message?.getAttribute("data-streaming-complete") === "true";
  // Meta pre-mounts an empty hidden `.prose` placeholder for paragraph 2;
  // joining it would inject stray "\n\n" separators mid-stream.
  const answer = Array.from(article.querySelectorAll(".prose"))
    .map((el) => (el as HTMLElement).innerText || "")
    .filter((text) => text.trim().length > 0)
    .join("\n\n");
  const cotParagraphs = Array.from(
    article.querySelectorAll("p.text-text-secondary.text-footnote"),
  )
    .filter((el) => !el.closest(".prose"))
    .map((el) => ((el as HTMLElement).innerText || "").trim())
    .filter(Boolean);
  const reasoning = cotParagraphs.join("\n\n");
  return {
    url,
    assistantCount: articles.length,
    hasAssistant: true,
    state,
    complete,
    answer,
    reasoning,
    signedOut,
    alert,
  };
}

/* ------------------------------------------------------------------ *
 * Default headless-Chromium driver
 * ------------------------------------------------------------------ */

const MISSING_META_BROWSER_MESSAGE =
  "No Chromium-based browser (Chrome, Brave, Edge, or Chromium) was found. " +
  "Install Google Chrome, Brave, or Microsoft Edge, or set AIBRIDGE_BROWSER_EXECUTABLE to your browser binary path.";

async function launchMetaBrowser(
  opts: MetaBrowserSessionOptions,
  defaultTimeoutMs: number,
): Promise<{ browser: Browser; page: Page }> {
  const { chromium } = await import("playwright");
  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    throw new ProviderRequestError("meta", MISSING_META_BROWSER_MESSAGE);
  }
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (/Executable doesn't exist|playwright install|cannot find|no such file/i.test(detail)) {
      throw new ProviderRequestError("meta", MISSING_META_BROWSER_MESSAGE);
    }
    throw err;
  }
  try {
    const context = await browser.newContext({
      userAgent: opts.userAgent ?? META_UA,
      locale: "en-US",
      viewport: { width: 1280, height: 860 },
    });
    const cookieParams = metaCookieParams(opts.cookies);
    if (cookieParams.length) await context.addCookies(cookieParams);
    const page = await context.newPage();
    page.setDefaultTimeout(Math.min(30_000, timeoutMs));
    await page.goto(META_HOME_URL, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(45_000, timeoutMs),
    });
    return { browser, page };
  } catch (err) {
    await browser.close().catch(() => undefined);
    throw err;
  }
}

async function pageShowsSignedOut(page: Page): Promise<boolean> {
  try {
    return await page.evaluate(() => {
      if (document.querySelector('[contenteditable="true"][role="textbox"]')) return false;
      return Array.from(document.querySelectorAll("a, button")).some(
        (el) => (el.textContent || "").trim() === "Log in",
      );
    });
  } catch {
    return false;
  }
}

async function waitForMetaEditor(
  page: Page,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    try {
      const editor = page.locator(META_SELECTORS.editor).first();
      if ((await editor.count()) > 0 && (await editor.isVisible().catch(() => false))) return true;
    } catch {
      /* hydration in flight */
    }
    if (await pageShowsSignedOut(page)) return false;
    await page.waitForTimeout(250).catch(() => undefined);
  }
  return false;
}

async function readMetaMode(page: Page): Promise<{ label: string } | null> {
  try {
    const button = page.locator("button").filter({ hasText: /^(Thinking|Instant)$/ }).first();
    if ((await button.count()) === 0) return null;
    const label = (await button.innerText()).trim();
    if (label !== "Thinking" && label !== "Instant") return null;
    return { label };
  } catch {
    return null;
  }
}

async function waitForMetaMode(
  page: Page,
  timeoutMs: number,
): Promise<{ label: string } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const mode = await readMetaMode(page);
    if (mode) return mode;
    await page.waitForTimeout(150).catch(() => undefined);
  }
  return null;
}

/**
 * Switch Thinking / Instant from the composer's mode menu.
 *
 * On the home composer this posts the account preference (`doc_id`
 * 98081c3f48eddb05c71cb79d46fc337b, `{"input":{"mode":"think_fast"|"think_hard"}}`);
 * on a conversation page it only posts a conversation-scoped mode
 * (c32bbe999c48e64e855dc63177d5153f). `requirePersisted` waits for that
 * account-level mutation response so callers know the switch actually stuck.
 */
async function selectMetaMode(
  page: Page,
  label: "Thinking" | "Instant",
  opts: { requirePersisted?: boolean } = {},
): Promise<boolean> {
  const current = await readMetaMode(page);
  if (!current) return false;
  if (current.label === label) return true;
  const modeKey = label === "Thinking" ? "think_hard" : "think_fast";
  const button = page.locator("button").filter({ hasText: /^(Thinking|Instant)$/ }).first();
  await button.click({ timeout: 8_000 });
  const selector =
    label === "Thinking" ? META_SELECTORS.modeOptionThinking : META_SELECTORS.modeOptionInstant;
  const option = page.locator(selector).first();
  await option.waitFor({ state: "visible", timeout: 5_000 });
  const persisted = opts.requirePersisted
    ? page
        .waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            res.url().includes("/api/graphql") &&
            (res.request().postData() ?? "").includes(`"mode":"${modeKey}"`),
          { timeout: 8_000 },
        )
        .catch(() => null)
    : Promise.resolve(null);
  await option.click({ timeout: 5_000 });
  if (opts.requirePersisted) {
    const res = await persisted;
    if (!res?.ok()) return false;
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(100);
    const now = await readMetaMode(page);
    if (now?.label === label) return true;
  }
  return false;
}

/**
 * Best-effort UI delete so API calls don't clutter Meta AI history.
 * Waits for the sidebar entry (which can mount a beat after the stream ends)
 * and for the `DeleteConversation` GraphQL response so callers may close the
 * browser as soon as this resolves. The link disappears optimistically on
 * confirm, hence the explicit response wait.
 */
async function deleteMetaConversation(page: Page, conversationPath: string): Promise<void> {
  const link = page.locator(`a[href="${conversationPath}"]`).first();
  let found = false;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if ((await link.count().catch(() => 0)) > 0) {
      found = true;
      break;
    }
    await page.waitForTimeout(200).catch(() => undefined);
  }
  if (!found) return;
  const conversationId = conversationPath.replace(/^\/prompt\//, "");
  const item = page
    .locator('li[data-testid="conversation-item"]')
    .filter({ has: page.locator(`a[href="${conversationPath}"]`) })
    .first();
  await item.hover({ timeout: 2_500 });
  await item.locator('button[aria-label="More options"]').first().click({ timeout: 2_500 });
  await page
    .locator('[role="menuitem"]')
    .filter({ hasText: /^Delete$/ })
    .first()
    .click({ timeout: 2_500 });
  const deleted = page
    .waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes("/api/graphql") &&
        (res.request().postData() ?? "").includes(conversationId),
      { timeout: 6_000 },
    )
    .catch(() => null);
  await page
    .locator('[role="dialog"] button')
    .filter({ hasText: /^Delete$/ })
    .first()
    .click({ timeout: 2_500 });
  const res = await deleted;
  if (!res?.ok()) return;
  const gone = Date.now() + 3_000;
  while (Date.now() < gone) {
    if ((await link.count().catch(() => 0)) === 0) return;
    await page.waitForTimeout(150).catch(() => undefined);
  }
}

export const metaBrowserTransport: MetaBrowserTransport = {
  async isLoggedIn(opts: MetaBrowserSessionOptions): Promise<boolean> {
    const timeoutMs = Math.min(opts.timeoutMs ?? 25_000, 60_000);
    const { browser, page } = await launchMetaBrowser({ ...opts, timeoutMs }, 25_000);
    try {
      return await waitForMetaEditor(page, timeoutMs, opts.signal);
    } finally {
      await browser.close().catch(() => undefined);
    }
  },

  async *chat(opts: MetaBrowserChatOptions): AsyncGenerator<ChatChunk> {
    const timeoutMs = opts.timeoutMs ?? 300_000;
    const { browser, page } = await launchMetaBrowser({ ...opts, timeoutMs }, 300_000);
    let conversationPath: string | null = null;
    let originalMode: "Thinking" | "Instant" | null = null;
    let modeChanged = false;
    try {
      if (opts.signal?.aborted) return;
      const hasEditor = await waitForMetaEditor(page, Math.min(30_000, timeoutMs), opts.signal);
      if (!hasEditor) {
        if (await pageShowsSignedOut(page)) {
          throw new AuthExpiredError(
            "meta",
            "meta.ai showed the signed-out landing page — re-run: aibridge login meta",
          );
        }
        throw new ProviderRequestError("meta", "Meta AI composer did not appear on meta.ai");
      }

      const initialMode = await waitForMetaMode(page, Math.min(5_000, timeoutMs));
      originalMode = (initialMode?.label as "Thinking" | "Instant" | undefined) ?? null;
      const desired: "Thinking" | "Instant" | null =
        opts.thinking === false ? "Instant" : opts.thinking === true ? "Thinking" : null;
      if (desired && originalMode && desired !== originalMode) {
        try {
          modeChanged = await selectMetaMode(page, desired, { requirePersisted: true });
        } catch {
          modeChanged = false;
        }
      }

      const editor = page.locator(META_SELECTORS.editor).first();
      await editor.click({ timeout: 10_000 });
      await editor.fill(opts.prompt, { timeout: 10_000 });
      const sendButton = page.locator(META_SELECTORS.send).first();
      await sendButton.waitFor({ state: "visible", timeout: 10_000 });
      const baselineAssistants = await page
        .locator(META_SELECTORS.assistantItem)
        .count()
        .catch(() => 0);
      await sendButton.click({ timeout: 15_000 });

      const state: MetaStreamState = { answer: "", reasoning: "" };
      const deadline = Date.now() + timeoutMs;
      let completeSince: number | null = null;
      let finished = false;

      while (Date.now() < deadline) {
        if (opts.signal?.aborted) return;
        await page.waitForTimeout(150).catch(() => undefined);
        let snap: MetaSnapshot;
        try {
          snap = await page.evaluate(metaSnapshotInPage);
        } catch {
          continue; // navigation in flight
        }
        if (snap.url && /\/prompt\//.test(snap.url)) {
          try {
            conversationPath = new URL(snap.url).pathname;
          } catch {
            /* ignore */
          }
        }
        if (snap.alert) {
          throw new ProviderRequestError("meta", `Meta AI UI error: ${snap.alert}`);
        }
        if (!snap.hasAssistant || snap.assistantCount <= baselineAssistants) {
          if (snap.signedOut) {
            throw new AuthExpiredError(
              "meta",
              "meta.ai signed out while sending — re-run: aibridge login meta",
            );
          }
          continue;
        }
        for (const chunk of metaSnapshotChunks(state, snap)) yield chunk;
        if (snap.state && /ERROR|FAILED/i.test(snap.state)) {
          throw new ProviderRequestError("meta", `Meta AI stream ended in state ${snap.state}`);
        }
        if (snap.complete) {
          if (completeSince === null) completeSince = Date.now();
          // Give React one tick to paint the final answer before accepting completion.
          if (state.answer || Date.now() - completeSince > 1_200) {
            finished = true;
            break;
          }
        } else {
          completeSince = null;
        }
      }
      if (!finished) {
        throw new ProviderRequestError("meta", `Meta AI did not complete within ${timeoutMs} ms`);
      }
      if (!state.answer.trim()) {
        throw new ProviderRequestError("meta", "Meta AI returned an empty answer");
      }
    } finally {
      if (conversationPath) {
        try {
          await deleteMetaConversation(page, conversationPath);
        } catch {
          /* best-effort cleanup; never fail the chat for history cleanup */
        }
      }
      if (modeChanged && originalMode) {
        try {
          // A mode picked on a conversation page only applies to that
          // conversation; the account default must be restored from the
          // home composer's composer-mode-option-* menu.
          let onHome = false;
          try {
            onHome = new URL(page.url()).pathname === "/";
          } catch {
            /* about:blank */
          }
          if (!onHome) {
            await page.goto(META_HOME_URL, {
              waitUntil: "domcontentloaded",
              timeout: 30_000,
            });
          }
          await waitForMetaEditor(page, 15_000);
          await waitForMetaMode(page, 5_000);
          await selectMetaMode(page, originalMode, { requirePersisted: true });
        } catch {
          /* best-effort restore */
        }
      }
      try {
        await page.context().close();
      } catch {
        /* context already gone */
      }
      await browser.close().catch(() => undefined);
    }
  },
};

let browserTransport: MetaBrowserTransport = metaBrowserTransport;

/** Test hook: replace the headless-browser transport (pass null to restore). */
export function setMetaBrowserTransport(transport: MetaBrowserTransport | null): void {
  browserTransport = transport ?? metaBrowserTransport;
}

/* ------------------------------------------------------------------ *
 * Provider definition
 * ------------------------------------------------------------------ */

export const metaProvider: ProviderDefinition = {
  id: "meta",
  name: "Meta AI (meta.ai)",
  loginUrl: META_HOME_URL,
  models: metaModels,
  defaultModel: META_DEFAULT_MODEL,
  notes:
    "Live-verified 2026-12-27 via headless Chromium automation. Meta AI chat runs over the " +
    "DGW WebSocket with server-validated frames, so a captured cookie jar cannot replay chat " +
    "over HTTP. Capture with `aibridge login meta --from-chrome [port]` (`datr` + `ecto_1_sess`); " +
    "each call drives the www.meta.ai composer, streams Instant/Thinking output, and best-effort " +
    "deletes its temporary conversation. Model ids are accepted as gateway aliases; the website's " +
    "current Instant/Thinking mode is used (override with ChatOptions.thinking).",

  async isLoggedIn(page: BrowserPage): Promise<boolean> {
    try {
      if (!/^https:\/\/([^/]+\.)?meta\.ai(\/|$)/.test(page.url())) return false;
      const ok = await page.evaluate(() => {
        const editor = document.querySelector('[contenteditable="true"][role="textbox"]');
        return Boolean(editor);
      });
      return ok === true;
    } catch {
      return false;
    }
  },

  async capture(page: BrowserPage): Promise<AuthData> {
    const jar = await readJar(page, META_HOME_URL);
    const missing = missingMetaCookies({
      provider: "meta",
      origin: META_ORIGIN,
      cookies: jar,
      capturedAt: "",
    });
    if (missing.length) {
      throw new Error(
        `meta: missing required cookie(s) ${missing.join(", ")} in the www.meta.ai jar — ` +
          "sign in at https://www.meta.ai/ (Facebook/Instagram), then re-run: aibridge login meta",
      );
    }
    return {
      provider: "meta",
      origin: META_ORIGIN,
      cookies: jar,
      headers: {},
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth: AuthData): Promise<void> {
    const missing = missingMetaCookies(auth);
    if (missing.length) {
      throw new AuthExpiredError(
        "meta",
        `missing cookie(s) ${missing.join(", ")} — re-run: aibridge login meta`,
      );
    }
    let loggedIn: boolean;
    try {
      loggedIn = await browserTransport.isLoggedIn({
        cookies: auth.cookies,
        userAgent: auth.headers?.["user-agent"],
        timeoutMs: 25_000,
      });
    } catch (err) {
      if (err instanceof AuthExpiredError || err instanceof ProviderRequestError) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw new ProviderRequestError("meta", `browser session check failed: ${detail}`);
    }
    if (!loggedIn) {
      throw new AuthExpiredError("meta", "meta.ai did not show the signed-in composer");
    }
  },

  async *chat(auth: AuthData, messages: ChatMessage[], opts: ChatOptions): AsyncGenerator<ChatChunk> {
    const missing = missingMetaCookies(auth);
    if (missing.length) {
      throw new AuthExpiredError(
        "meta",
        `missing cookie(s) ${missing.join(", ")} — re-run: aibridge login meta`,
      );
    }
    const prompt = buildMetaPrompt(messages);
    if (!prompt.trim()) {
      throw new ProviderRequestError("meta", "Prompt is empty");
    }
    const model = opts.model || this.defaultModel;
    const chunks = browserTransport.chat({
      cookies: auth.cookies,
      userAgent: auth.headers?.["user-agent"],
      prompt,
      model,
      thinking: typeof opts.thinking === "boolean" ? opts.thinking : undefined,
      timeoutMs: 300_000,
      signal: opts.signal,
    });
    for await (const chunk of chunks) yield chunk;
  },
};

export const META = META_ORIGIN;
