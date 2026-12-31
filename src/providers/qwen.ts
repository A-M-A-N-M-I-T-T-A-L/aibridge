/**
 * Provider: Qwen web chat — https://chat.qwen.ai
 * Implemented from verified wire spec in research/providers/qwen.md
 * (cross-checked: encryptarun/qwen-api OpenAPI spec & README, angyedz/QwenFreeApi,
 * Godde3s/qwen-free-api, youssefvdel/qwengate) and live-probed 2026-12-27 and
 * 2026-12-31 against a running Brave session (CDP).
 *
 * Key facts:
 * - Access JWT lives in localStorage `token`/`active_token` (~15-min TTL; 900 s),
 *   NOT always mirrored into `document.cookie`. Long-lived `refresh_token` (~30 d)
 *   is an httpOnly cookie on `.qwen.ai`.
 * - Refresh: `GET https://auth.qwen.ai/api/v2/auths/refresh` with `refresh_token`
 *   cookie (live-verified 200 OK from plain Node HTTP 2026-12-31). Also accepts
 *   `encryptarun/qwen-api` pasted keys: `base64(access_token|refresh_token)`,
 *   raw `access_token|refresh_token`, plain JWT, or plain `refresh_token`.
 * - Flow: POST /api/v2/chats/new -> {data.id}; POST /api/v2/chat/completions?chat_id= (SSE);
 *   best-effort DELETE /api/v2/chats/<id> (fallback ?ids=<id>) in `finally` unless
 *   reusing a caller-supplied `conversationId` or `keepConversation: true`.
 * - Live status (2026-12-31): auth refresh, `/api/v1/auths/`, `/api/models`
 *   (`qwen3.7-plus` & `qwen3.8-max`, 1M context), `chats/new`, and `DELETE` all
 *   succeed over plain Node HTTP (`qwen-chat-fe/0.3.82`). Completions remain
 *   blocked upstream by Aliyun WAF (`FAIL_SYS_USER_VALIDATE` / `captchacappuzzle`)
 *   on plain HTTP and by Aliyun Baxia's interactive slider (`Access Verification`)
 *   on fresh headless and real Brave CDP tabs. This provider therefore stays
 *   `beta: true` and never bypasses or forges captchas.
 */
import type { Browser, Page } from "playwright";
import type {
  AuthData,
  ChatChunk,
  ChatMessage,
  ChatOptions,
  ProviderDefinition,
} from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";
import { sleep } from "../core/config.js";
import {
  findChromiumExecutable,
  isMissingBrowserLaunchError,
  missingBrowserError,
} from "../core/browser-http.js";

export const QWEN_ORIGIN = "https://chat.qwen.ai";
export const QWEN_HOME_URL = `${QWEN_ORIGIN}/`;
export const QWEN_AUTH_ORIGIN = "https://auth.qwen.ai";
export const QWEN_AUTH_REFRESH_URL = `${QWEN_AUTH_ORIGIN}/api/v2/auths/refresh`;

/** SPA build id for the `version` header — live-verified 2026-12-31 (`qwen-chat-fe/0.3.82`). */
const FALLBACK_SPA_VERSION = "0.3.82";

export const QWEN_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

/** Live-verified DOM selectors (2026-12-31: contenteditable replaced legacy textarea). */
export const QWEN_SELECTORS = {
  editor:
    'div[contenteditable="true"][class*="content-editable"], textarea.message-input-textarea, div[contenteditable="true"]',
  temporaryChat: 'button[aria-label="Temporary Chat"]',
  markdown: '.qwen-markdown, [class*="markdown"], [class*="response-content"]',
  reasoning: '[class*="think"], [class*="reason"]',
  stop: 'button[class*="stop"], [aria-label*="Stop"]',
  captcha:
    "[id*='baxia'], [class*='baxia'], .nc-container, iframe[src*='captcha'], iframe[src*='punish']",
} as const;

export const qwenModels = [
  "qwen4-max",
  "qwen3.8-max",
  "qwen3.8-omni-flash",
  "qwen3.7-max",
  "qwen3.7-plus",
  "qwen3.6-plus",
  "qwen3.5-plus",
  "qwen3.5-omni-plus",
  "qwen3-coder-plus",
  "qwen3.8-max-preview",
  "qwen3-vl-plus",
  "qwen3.5-flash",
] as const;

/** Retired upstream aliases documented by encryptarun/qwen-api. */
const RETIRED_MODEL_ALIASES: Record<string, string> = {
  "qwen3-coder-plus": "qwen3.7-plus",
};

export function resolveQwenModel(model: string): string {
  const trimmed = model.trim();
  return RETIRED_MODEL_ALIASES[trimmed] ?? trimmed;
}

export interface QwenThinkingConfig {
  thinkingEnabled: boolean;
  thinkingMode: "Auto" | "Thinking" | "Fast";
}

/**
 * Resolve Qwen's thinking controls following encryptarun/qwen-api precedence:
 *   thinking_mode > reasoning_effort > opts.thinking
 */
export function resolveQwenThinking(opts: ChatOptions): QwenThinkingConfig {
  const explicitMode =
    typeof opts.thinking_mode === "string"
      ? opts.thinking_mode.trim().toLowerCase()
      : typeof opts.thinkingMode === "string"
        ? opts.thinkingMode.trim().toLowerCase()
        : "";

  if (explicitMode === "thinking") return { thinkingEnabled: true, thinkingMode: "Thinking" };
  if (explicitMode === "fast") return { thinkingEnabled: false, thinkingMode: "Fast" };
  if (explicitMode === "auto") return { thinkingEnabled: false, thinkingMode: "Auto" };

  const effort =
    typeof opts.reasoning_effort === "string"
      ? opts.reasoning_effort.trim().toLowerCase()
      : typeof opts.reasoningEffort === "string"
        ? opts.reasoningEffort.trim().toLowerCase()
        : "";

  if (effort === "high" || effort === "xhigh" || effort === "max") {
    return { thinkingEnabled: true, thinkingMode: "Thinking" };
  }
  if (effort === "low" || effort === "medium") {
    return { thinkingEnabled: false, thinkingMode: "Auto" };
  }
  if (effort === "none" || effort === "minimal") {
    return { thinkingEnabled: false, thinkingMode: "Fast" };
  }

  if (opts.thinking === true) return { thinkingEnabled: true, thinkingMode: "Thinking" };
  return { thinkingEnabled: false, thinkingMode: "Auto" };
}

const WAF_TEXT_RE =
  /RGV587|FAIL_SYS_USER_VALIDATE|aliyun_waf|punish|_____tmd_____|baxia|Access Verification|Drag to complete the puzzle|slide to complete the verification|captcha_required/i;

export function isQwenWafText(text: string): boolean {
  return WAF_TEXT_RE.test(text);
}

/* ------------------------------------------------------------------ *
 * Credential parsing & auth.qwen.ai refresh (15-min JWT -> ~30-day RT)
 * ------------------------------------------------------------------ */

export interface ParsedQwenToken {
  accessToken?: string;
  refreshToken?: string;
}

function looksLikeJwt(s: string): boolean {
  const parts = s.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

/**
 * Parse any token format accepted by encryptarun/qwen-api:
 * - `base64(access_token|refresh_token)` (from browser JS snippet)
 * - raw `access_token|refresh_token`
 * - plain JWT (`access_token`)
 * - plain `refresh_token`
 */
export function parseQwenCredentialToken(raw?: string): ParsedQwenToken {
  const s = (raw ?? "").trim().replace(/^Bearer\s+/i, "").trim();
  if (!s) return {};

  const splitPair = (text: string): ParsedQwenToken | null => {
    const idx = text.indexOf("|");
    if (idx <= 0) return null;
    const accessToken = text.slice(0, idx).trim();
    const refreshToken = text.slice(idx + 1).trim();
    if (!accessToken && !refreshToken) return null;
    return {
      ...(accessToken ? { accessToken } : {}),
      ...(refreshToken ? { refreshToken } : {}),
    };
  };

  const direct = splitPair(s);
  if (direct) return direct;

  if (!looksLikeJwt(s) && /^[A-Za-z0-9+/=_-]{24,}$/.test(s)) {
    try {
      const normalized = s.replace(/-/g, "+").replace(/_/g, "/");
      const decoded = Buffer.from(normalized, "base64").toString("utf8");
      const pair = splitPair(decoded);
      if (pair) return pair;
    } catch {
      /* treat as plain token */
    }
  }

  if (looksLikeJwt(s)) return { accessToken: s };
  return { refreshToken: s };
}

/** Decode a JWT `exp` claim locally and check whether it is expired (with skew buffer). */
export function isQwenJwtExpired(jwt?: string, skewSec = 30): boolean {
  if (!jwt || !looksLikeJwt(jwt)) return true;
  try {
    const part = jwt.split(".")[1]!;
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as {
      exp?: unknown;
    };
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return false;
    return payload.exp <= Math.floor(Date.now() / 1000) + skewSec;
  } catch {
    return false;
  }
}

interface RefreshedTokenEntry {
  accessToken: string;
  refreshToken: string;
}

const refreshCache = new Map<string, RefreshedTokenEntry>();

/** Clear in-memory refresh cache (exported for tests). */
export function clearQwenRefreshCache(): void {
  refreshCache.clear();
}

function qwenTimezoneHeader(): string {
  return new Date().toString().replace(/\s*\(.+\)$/, "");
}

function uaMajorVersion(ua: string): string {
  const m = /(?:Chrome|Chromium)\/(\d+)/.exec(ua);
  return m?.[1] ?? "159";
}

function buildClientHints(ua: string, site: "same-origin" | "same-site" = "same-origin"): Record<string, string> {
  const major = uaMajorVersion(ua);
  return {
    "accept-language": "en-US,en;q=0.9",
    "sec-ch-ua": `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not-A?Brand";v="24"`,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": `"Windows"`,
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": site,
  };
}

/**
 * Exchange `refresh_token` for a fresh ~15-min `access_token` (and rotated `refresh_token`)
 * via `GET https://auth.qwen.ai/api/v2/auths/refresh`.
 */
export async function refreshQwenAccessToken(
  auth: AuthData,
  spaVersion: string,
  ua: string,
  refreshToken: string,
  signal?: AbortSignal,
): Promise<RefreshedTokenEntry> {
  const mergedCookies: Record<string, string> = {
    ...auth.cookies,
    refresh_token: refreshToken,
  };
  const cookieAuth: AuthData = { ...auth, cookies: mergedCookies };
  const resp = await http(QWEN_AUTH_REFRESH_URL, {
    auth: cookieAuth,
    method: "GET",
    headers: {
      ...buildClientHints(ua, "same-site"),
      "user-agent": ua,
      source: "web",
      version: spaVersion,
      timezone: qwenTimezoneHeader(),
      "x-request-origin": QWEN_ORIGIN,
      origin: QWEN_ORIGIN,
      referer: QWEN_HOME_URL,
    },
    timeoutMs: 15_000,
    signal,
  });
  if (!resp.ok) {
    throw new AuthExpiredError("qwen", `auth refresh HTTP ${resp.status}`);
  }
  const parsed = (await resp.json().catch(() => null)) as {
    success?: boolean;
    data?: { access_token?: string; token?: string; refresh_token?: string; details?: string; code?: string };
  } | null;
  const accessToken = parsed?.data?.access_token ?? parsed?.data?.token ?? "";
  const nextRefresh = parsed?.data?.refresh_token ?? refreshToken;
  if (!parsed?.success || !accessToken) {
    throw new AuthExpiredError(
      "qwen",
      `auth refresh failed (${parsed?.data?.code ?? parsed?.data?.details ?? "missing access_token"})`,
    );
  }
  const entry = { accessToken, refreshToken: nextRefresh };
  refreshCache.set(refreshToken, entry);
  refreshCache.set(nextRefresh, entry);
  return entry;
}

/**
 * Return a copy of `auth` guaranteed to carry the freshest `access_token` in BOTH
 * `auth.token` AND `auth.cookies.token` (auto-refreshing via `auth.qwen.ai` when expired
 * or missing, provided a `refresh_token` is present).
 */
export async function ensureFreshQwenAuth(
  auth: AuthData,
  spaVersion: string,
  ua: string,
  opts?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<{ auth: AuthData; refreshed: boolean }> {
  const parsed = parseQwenCredentialToken(auth.token);
  const refreshToken = parsed.refreshToken || auth.cookies.refresh_token || "";
  let accessToken = parsed.accessToken || auth.cookies.token || "";

  // Reuse a cached refreshed token if it is still valid
  if (!opts?.forceRefresh && refreshToken && isQwenJwtExpired(accessToken)) {
    const cached = refreshCache.get(refreshToken);
    if (cached && !isQwenJwtExpired(cached.accessToken)) {
      const nextCookies: Record<string, string> = {
        ...auth.cookies,
        token: cached.accessToken,
        refresh_token: cached.refreshToken,
      };
      return {
        auth: { ...auth, token: cached.accessToken, cookies: nextCookies },
        refreshed: true,
      };
    }
  }

  let refreshed = false;
  if (refreshToken && (opts?.forceRefresh || !accessToken || isQwenJwtExpired(accessToken))) {
    const entry = await refreshQwenAccessToken(auth, spaVersion, ua, refreshToken, opts?.signal);
    accessToken = entry.accessToken;
    const nextCookies: Record<string, string> = {
      ...auth.cookies,
      token: entry.accessToken,
      refresh_token: entry.refreshToken,
    };
    return {
      auth: { ...auth, token: entry.accessToken, cookies: nextCookies },
      refreshed: true,
    };
  }

  if (accessToken && (auth.token !== accessToken || auth.cookies.token !== accessToken)) {
    const nextCookies: Record<string, string> = {
      ...auth.cookies,
      token: accessToken,
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
    };
    return {
      auth: { ...auth, token: accessToken, cookies: nextCookies },
      refreshed,
    };
  }

  return { auth, refreshed };
}

function nowMs(): number {
  return Date.now();
}

interface QueryStash {
  spaVersion?: string;
}

/** Module-scoped SPA version (refreshed at capture). */
const stash: QueryStash = {};

/** Delete a temporary Qwen chat (best-effort; never throws). */
async function deleteQwenChat(
  auth: AuthData,
  chatId: string,
  spaVersion: string,
  ua: string,
): Promise<void> {
  const baseHeaders: Record<string, string> = {
    ...buildClientHints(ua),
    "user-agent": ua,
    source: "web",
    version: spaVersion,
    origin: QWEN_ORIGIN,
    referer: `${QWEN_ORIGIN}/c/${chatId}`,
    ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}),
  };
  try {
    const r = await http(`${QWEN_ORIGIN}/api/v2/chats/${encodeURIComponent(chatId)}`, {
      auth,
      method: "DELETE",
      headers: baseHeaders,
      timeoutMs: 10_000,
    });
    await r.text().catch(() => "");
    if (r.ok || r.status === 404) return;
  } catch {
    /* try fallback endpoint */
  }
  try {
    const r = await http(`${QWEN_ORIGIN}/api/v2/chats?ids=${encodeURIComponent(chatId)}`, {
      auth,
      method: "DELETE",
      headers: baseHeaders,
      timeoutMs: 10_000,
    });
    await r.text().catch(() => "");
  } catch {
    /* best-effort cleanup */
  }
}

/* ------------------------------------------------------------------ *
 * Browser transport helpers (injectable for offline tests)
 * ------------------------------------------------------------------ */

export interface QwenBrowserSessionOptions {
  cookies: Record<string, string>;
  token?: string;
  spaVersion?: string;
  userAgent?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface QwenBrowserChatOptions extends QwenBrowserSessionOptions {
  prompt: string;
  model?: string;
  thinking?: boolean;
}

export interface QwenBrowserTransport {
  chat(opts: QwenBrowserChatOptions): AsyncGenerator<ChatChunk>;
}

export interface QwenCookieParam {
  name: string;
  value: string;
  url: string;
  sameSite: "Lax";
}

/**
 * Scope cookies to `https://chat.qwen.ai` via `url` instead of `.qwen.ai` so
 * host-only cookies aren't duplicated across both domains.
 */
export function qwenCookieParams(cookies: Record<string, string>): QwenCookieParam[] {
  const out: QwenCookieParam[] = [];
  for (const [name, value] of Object.entries(cookies)) {
    if (!name || typeof value !== "string" || value.length === 0) continue;
    out.push({ name, value, url: QWEN_ORIGIN, sameSite: "Lax" });
  }
  return out;
}

export interface QwenSnapshot {
  url: string;
  chatId: string | null;
  answer: string;
  reasoning: string;
  hasStop: boolean;
  hasCaptcha: boolean;
}

export interface QwenStreamState {
  answer: string;
  reasoning: string;
}

export function appendQwenDelta(emitted: string, next: string): string {
  if (!next || next === emitted) return "";
  if (next.startsWith(emitted)) return next.slice(emitted.length);
  if (emitted.startsWith(next)) return "";
  const max = Math.min(emitted.length, next.length, 4096);
  for (let len = max; len > 0; len--) {
    if (emitted.endsWith(next.slice(0, len))) return next.slice(len);
  }
  return next;
}

export function qwenSnapshotChunks(
  state: QwenStreamState,
  snap: Pick<QwenSnapshot, "answer" | "reasoning">,
): ChatChunk[] {
  const out: ChatChunk[] = [];
  const reasoningDelta = appendQwenDelta(state.reasoning, snap.reasoning || "");
  if (reasoningDelta) {
    state.reasoning += reasoningDelta;
    out.push({ reasoning: reasoningDelta });
  }
  const answerDelta = appendQwenDelta(state.answer, snap.answer || "");
  if (answerDelta) {
    state.answer += answerDelta;
    out.push({ content: answerDelta });
  }
  return out;
}

/**
 * Pure predicate helper exported for tests: ignore non-rendered tags like
 * `<script id="aplus-baxia">` which exist on every logged-in chat.qwen.ai page.
 */
export function isVisibleQwenCaptchaElement(el: {
  tagName: string;
  width: number;
  height: number;
}): boolean {
  const tag = el.tagName.toUpperCase();
  if (tag === "SCRIPT" || tag === "STYLE" || tag === "LINK" || tag === "META") return false;
  return el.width > 10 && el.height > 10;
}

function detectVisibleCaptchaInPage(): boolean {
  const els = Array.from(
    document.querySelectorAll(
      "[id*='baxia'], [class*='baxia'], .nc-container, iframe[src*='captcha'], iframe[src*='punish']",
    ),
  );
  const hasVisibleNode = els.some((el) => {
    const tag = el.tagName.toUpperCase();
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "LINK" || tag === "META") return false;
    const r = el.getBoundingClientRect();
    return r.width > 10 && r.height > 10;
  });
  if (hasVisibleNode) return true;
  return /Access Verification|Drag to complete the puzzle|slide to complete the verification/i.test(
    document.body?.innerText ?? "",
  );
}

function qwenSnapshotInPage(): QwenSnapshot {
  const m = location.pathname.match(/\/c\/([0-9a-f-]+)/i);
  const mdNodes = Array.from(
    document.querySelectorAll('.qwen-markdown, [class*="markdown"], [class*="response-content"]'),
  ).filter((el) => !el.closest('[class*="think"], [class*="reason"]'));
  const answer = (mdNodes[mdNodes.length - 1] as HTMLElement | undefined)?.innerText?.trim() ?? "";
  const thoughtNodes = Array.from(document.querySelectorAll('[class*="think"], [class*="reason"]'))
    .map((el) => ((el as HTMLElement).innerText || "").trim())
    .filter(Boolean);
  const reasoning = thoughtNodes[thoughtNodes.length - 1] ?? "";
  const hasStop = Boolean(document.querySelector('button[class*="stop"], [aria-label*="Stop"]'));
  return {
    url: location.href,
    chatId: m?.[1] ?? null,
    answer,
    reasoning,
    hasStop,
    hasCaptcha: detectVisibleCaptchaInPage(),
  };
}

function qwenChallengeError(detail = "Access Verification"): ProviderRequestError {
  return new ProviderRequestError(
    "qwen",
    `Qwen verification challenge (captcha_required: ${detail}) — stop automatic retries and complete verification on chat.qwen.ai in your browser`,
    403,
  );
}

async function launchQwenBrowser(
  opts: QwenBrowserSessionOptions,
  defaultTimeoutMs: number,
): Promise<{ browser: Browser; page: Page }> {
  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    const friendly = missingBrowserError("qwen");
    throw new ProviderRequestError("qwen", friendly.message);
  }
  const { chromium } = await import("playwright");
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ["--no-sandbox"],
    });
  } catch (err) {
    if (isMissingBrowserLaunchError(err)) {
      throw new ProviderRequestError("qwen", missingBrowserError("qwen", executablePath).message);
    }
    throw err;
  }
  try {
    const context = await browser.newContext({
      userAgent: opts.userAgent ?? QWEN_UA,
      locale: "en-US",
      viewport: { width: 1280, height: 860 },
    });
    const cookieParams = qwenCookieParams(opts.cookies);
    if (cookieParams.length) await context.addCookies(cookieParams);
    if (opts.token) {
      await context.addInitScript((tok: string) => {
        try {
          window.localStorage.setItem("token", tok);
          window.localStorage.setItem("active_token", tok);
        } catch {
          /* ignore storage restrictions */
        }
      }, opts.token);
    }
    const page = await context.newPage();
    page.setDefaultTimeout(Math.min(30_000, timeoutMs));
    await page.goto(QWEN_HOME_URL, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(45_000, timeoutMs),
    });
    return { browser, page };
  } catch (err) {
    await browser.close().catch(() => undefined);
    throw err;
  }
}

export const qwenBrowserTransport: QwenBrowserTransport = {
  async *chat(opts: QwenBrowserChatOptions): AsyncGenerator<ChatChunk> {
    if (opts.signal?.aborted) return;
    const timeoutMs = opts.timeoutMs ?? 180_000;
    const { browser, page } = await launchQwenBrowser(opts, timeoutMs);
    let chatId: string | null = null;
    const onResponse = (res: { url(): string; json(): Promise<unknown> }) => {
      if (!res.url().includes("/api/v2/chats/new")) return;
      void res
        .json()
        .then((j) => {
          const id = (j as { data?: { id?: string } })?.data?.id;
          if (typeof id === "string" && id) chatId = id;
        })
        .catch(() => undefined);
    };
    page.on("response", onResponse);
    try {
      const deadline = Date.now() + timeoutMs;
      let editorReady = false;
      const readyDeadline = Math.min(deadline, Date.now() + 25_000);
      while (Date.now() < readyDeadline) {
        if (opts.signal?.aborted) return;
        const cap = await page.evaluate(detectVisibleCaptchaInPage).catch(() => false);
        if (cap) throw qwenChallengeError("Access Verification");
        const count = await page.locator(QWEN_SELECTORS.editor).count().catch(() => 0);
        if (count > 0) {
          editorReady = true;
          break;
        }
        await page.waitForTimeout(250).catch(() => undefined);
      }
      if (!editorReady) {
        throw new AuthExpiredError(
          "qwen",
          "chat.qwen.ai composer did not load — re-run: aibridge login qwen --from-chrome",
        );
      }

      // Prefer Temporary Chat when available so API calls do not pollute history.
      const tempBtn = page.locator(QWEN_SELECTORS.temporaryChat).first();
      if ((await tempBtn.count().catch(() => 0)) > 0) {
        await tempBtn.click({ timeout: 3_000 }).catch(() => undefined);
      }

      const editor = page.locator(QWEN_SELECTORS.editor).first();
      await editor.click({ timeout: 10_000 });
      const tag = await editor.evaluate((el) => el.tagName.toUpperCase()).catch(() => "DIV");
      if (tag === "TEXTAREA" || tag === "INPUT") {
        await editor.fill(opts.prompt, { timeout: 10_000 });
      } else {
        await page.keyboard.insertText(opts.prompt);
      }
      await editor.press("Enter", { timeout: 5_000 });

      const state: QwenStreamState = { answer: "", reasoning: "" };
      let started = false;
      let finished = false;
      let stableSince: number | null = null;
      while (Date.now() < deadline) {
        if (opts.signal?.aborted) return;
        await page.waitForTimeout(250).catch(() => undefined);
        let snap: QwenSnapshot;
        try {
          snap = await page.evaluate(qwenSnapshotInPage);
        } catch {
          continue; // navigation from / to /c/<id>
        }
        if (snap.chatId && !chatId) chatId = snap.chatId;
        if (snap.hasCaptcha) throw qwenChallengeError("Access Verification");
        if (snap.hasStop) started = true;
        for (const chunk of qwenSnapshotChunks(state, snap)) yield chunk;
        if (state.answer && !snap.hasStop) {
          if (stableSince === null) stableSince = Date.now();
          if (started || Date.now() - stableSince > 1_200) {
            finished = true;
            break;
          }
        } else {
          stableSince = null;
        }
      }
      if (!finished) {
        throw new ProviderRequestError("qwen", `Qwen web UI did not complete within ${timeoutMs} ms`);
      }
      if (!state.answer.trim()) {
        throw new ProviderRequestError("qwen", "Qwen web UI returned an empty answer");
      }
    } finally {
      page.off("response", onResponse);
      if (chatId) {
        await page
          .evaluate(
            async ({ id, ver, tok }: { id: string; ver: string; tok: string }) => {
              const headers: Record<string, string> = { source: "web", version: ver };
              if (tok) headers["authorization"] = `Bearer ${tok}`;
              const r = await fetch(`/api/v2/chats/${encodeURIComponent(id)}`, {
                method: "DELETE",
                credentials: "include",
                headers,
              });
              if (r.status >= 400 && r.status !== 404) {
                await fetch(`/api/v2/chats?ids=${encodeURIComponent(id)}`, {
                  method: "DELETE",
                  credentials: "include",
                  headers,
                });
              }
            },
            {
              id: chatId,
              ver: opts.spaVersion ?? FALLBACK_SPA_VERSION,
              tok: opts.token ?? "",
            },
          )
          .catch(() => undefined);
      }
      try {
        await page.context().close();
      } catch {
        /* already closed */
      }
      await browser.close().catch(() => undefined);
    }
  },
};

let browserTransport: QwenBrowserTransport = qwenBrowserTransport;
let hasCustomBrowserTransport = false;

/** Test/runtime hook: replace the browser-UI transport (pass null to restore). */
export function setQwenBrowserTransport(transport: QwenBrowserTransport | null): void {
  browserTransport = transport ?? qwenBrowserTransport;
  hasCustomBrowserTransport = transport !== null;
}

/* ------------------------------------------------------------------ *
 * Provider definition
 * ------------------------------------------------------------------ */

export const qwenProvider: ProviderDefinition = {
  id: "qwen",
  name: "Qwen (chat.qwen.ai)",
  loginUrl: QWEN_HOME_URL,
  models: qwenModels,
  defaultModel: "qwen3.8-max",
  beta: true,
  notes:
    "Access JWT in localStorage['token'] (~15-min TTL) auto-refreshed via " +
    "GET https://auth.qwen.ai/api/v2/auths/refresh using the httpOnly refresh_token cookie " +
    "(also accepts base64(access_token|refresh_token) keys from encryptarun/qwen-api). " +
    "Live-verified 2026-12-31 (qwen-chat-fe/0.3.82): refresh, validate, /api/models " +
    "(qwen3.7-plus & qwen3.8-max, 1M context), chats/new, and DELETE all return 200 OK. " +
    "Completions remain blocked upstream by Aliyun WAF FAIL_SYS_USER_VALIDATE / captchacappuzzle " +
    "on plain HTTP and Aliyun Baxia slider ('Access Verification') in headless & fresh Brave CDP tabs.",

  async isLoggedIn(page) {
    const url = page.url();
    if (!url.includes("chat.qwen.ai")) return false;
    try {
      const raw =
        (await page.evaluate(() => window.localStorage.getItem("token"))) ??
        (await page.evaluate(() => window.localStorage.getItem("active_token")));
      const token = typeof raw === "string" ? raw.trim() : "";
      if (!token || token === "null" || token === "undefined" || token.length < 16) return false;
      return true;
    } catch {
      return false;
    }
  },

  async capture(page) {
    const token =
      (await page.evaluate(() => window.localStorage.getItem("token"))) ??
      (await page.evaluate(() => window.localStorage.getItem("active_token")));
    if (!token) throw new Error("qwen: token not found in localStorage — is login complete?");
    const rawCookie = (await page.evaluate(() => document.cookie)) ?? "";
    const cookies: Record<string, string> = { token };
    for (const part of rawCookie.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) {
        const k = part.slice(0, i).trim();
        if (k && !cookies[k]) cookies[k] = part.slice(i + 1).trim();
      }
    }
    let spaVersion = stash.spaVersion ?? FALLBACK_SPA_VERSION;
    try {
      const htmlRaw = await page.evaluate(() =>
        fetch(`${location.origin}/`, { credentials: "include" })
          .then((r) => r.text())
          .catch(() => ""),
      );
      const html = String(htmlRaw ?? "");
      const m =
        /qwen-chat-fe\/(\d+\.\d+\.\d+)/.exec(html) ??
        /Version","(\d+\.\d+\.\d+)/.exec(html) ??
        /build="(\d+\.\d+\.\d+)/.exec(html) ??
        /version["'\s:=]+(\d+\.\d+\.\d+)/.exec(html);
      if (m) spaVersion = m[1];
    } catch {
      /* keep fallback */
    }
    if (spaVersion) stash.spaVersion = spaVersion;
    return {
      provider: "qwen",
      origin: QWEN_ORIGIN,
      cookies,
      token,
      meta: { spaVersion },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth) {
    const spaVersion = String(
      (auth.meta?.spaVersion as string) ?? stash.spaVersion ?? FALLBACK_SPA_VERSION,
    );
    const ua = String(auth.headers?.["user-agent"] ?? QWEN_UA);

    const probe = async (curAuth: AuthData): Promise<void> => {
      const resp = await http(`${QWEN_ORIGIN}/api/v1/auths/`, {
        auth: curAuth,
        headers: {
          ...buildClientHints(ua),
          "user-agent": ua,
          ...(curAuth.token ? { authorization: `Bearer ${curAuth.token}` } : {}),
          source: "web",
          version: spaVersion,
          "x-request-id": crypto.randomUUID(),
          origin: QWEN_ORIGIN,
          referer: QWEN_HOME_URL,
        },
        timeoutMs: 20_000,
      });
      if (!resp.ok) throw new AuthExpiredError("qwen", `HTTP ${resp.status}`);
      const body = await resp.text().catch(() => "");
      let parsed: { success?: boolean; data?: { code?: string }; code?: string; id?: string } | null =
        null;
      try {
        parsed = JSON.parse(body) as {
          success?: boolean;
          data?: { code?: string };
          code?: string;
          id?: string;
        };
      } catch {
        /* non-JSON is fine */
      }
      if (
        parsed &&
        (parsed.success === false ||
          parsed.code === "Unauthorized" ||
          parsed.data?.code === "Unauthorized")
      ) {
        throw new AuthExpiredError(
          "qwen",
          `auths rejected the session (${parsed.data?.code ?? parsed.code ?? "unauthorized"})`,
        );
      }
    };

    const { auth: fresh, refreshed } = await ensureFreshQwenAuth(auth, spaVersion, ua);
    try {
      await probe(fresh);
    } catch (err) {
      const hasRt = Boolean(parseQwenCredentialToken(auth.token).refreshToken || auth.cookies.refresh_token);
      if (err instanceof AuthExpiredError && hasRt && !refreshed) {
        const retried = await ensureFreshQwenAuth(auth, spaVersion, ua, { forceRefresh: true });
        await probe(retried.auth);
        return;
      }
      throw err;
    }
  },

  async *chat(auth, messages, opts: ChatOptions): AsyncGenerator<ChatChunk> {
    if (opts.signal?.aborted) return;
    const requestedModel = opts.model || this.defaultModel;
    const model = resolveQwenModel(requestedModel);
    const spaVersion = String(
      (auth.meta?.spaVersion as string) ?? stash.spaVersion ?? FALLBACK_SPA_VERSION,
    );
    const ua = String(auth.headers?.["user-agent"] ?? QWEN_UA);
    const { auth: activeAuth } = await ensureFreshQwenAuth(auth, spaVersion, ua, {
      signal: opts.signal,
    });
    const hints = buildClientHints(ua);
    const thinking = resolveQwenThinking(opts);
    const reusingConversation = Boolean(opts.conversationId);
    const promptText = reusingConversation
      ? (messages[messages.length - 1]?.content ?? "")
      : foldHistory(messages);
    const parentId =
      opts.parentMessageId !== undefined && opts.parentMessageId !== null
        ? String(opts.parentMessageId)
        : null;
    const allowBrowserFallback = hasCustomBrowserTransport || auth.meta?.browserFallback === true;

    const runBrowserFallback = async function* (): AsyncGenerator<ChatChunk> {
      for await (const c of browserTransport.chat({
        cookies: activeAuth.cookies,
        token: activeAuth.token,
        spaVersion,
        userAgent: ua,
        prompt: promptText,
        model,
        thinking: thinking.thinkingEnabled,
        timeoutMs: 180_000,
        signal: opts.signal,
      })) {
        yield c;
      }
    };

    const ts = nowMs();
    const reqId = crypto.randomUUID();
    let chatId: string | null = opts.conversationId ?? null;
    let ownsChat = false;

    try {
      // 1. Create a throwaway chat unless caller supplied an existing conversationId
      if (!chatId) {
        const chatNew = await http(`${QWEN_ORIGIN}/api/v2/chats/new`, {
          auth: activeAuth,
          headers: {
            ...hints,
            "user-agent": ua,
            ...(activeAuth.token ? { authorization: `Bearer ${activeAuth.token}` } : {}),
            source: "web",
            version: spaVersion,
            "x-request-id": crypto.randomUUID(),
            origin: QWEN_ORIGIN,
            referer: `${QWEN_ORIGIN}/c/new-chat`,
          },
          json: {
            title: "New Chat",
            models: [model],
            chat_mode: "normal",
            chat_type: "t2t",
            timestamp: ts,
            project_id: "",
          },
          signal: opts.signal,
        });
        if (!chatNew.ok && (chatNew.status === 401 || chatNew.status === 403)) {
          throw new AuthExpiredError("qwen", `chats/new HTTP ${chatNew.status}`);
        }
        if (!chatNew.ok) {
          const t = await chatNew.text().catch(() => "");
          if (allowBrowserFallback && isQwenWafText(t)) {
            yield* runBrowserFallback();
            return;
          }
          throw new ProviderRequestError(
            "qwen",
            `chats/new HTTP ${chatNew.status}: ${t.slice(0, 300)}`,
            chatNew.status,
            t,
          );
        }
        const newChat = (await chatNew.json()) as { success?: boolean; data?: { id?: string } };
        chatId = newChat?.data?.id ?? null;
        if (!chatId) {
          throw new ProviderRequestError(
            "qwen",
            `chats/new returned no id: ${JSON.stringify(newChat).slice(0, 300)}`,
          );
        }
        ownsChat = true;
      }

      // 2. Completions (SSE)
      const body = {
        stream: true,
        version: "2.1",
        incremental_output: true,
        chat_id: chatId,
        chat_mode: "normal",
        model,
        parent_id: parentId,
        timestamp: nowMs(),
        messages: [
          {
            id: null as unknown,
            fid: crypto.randomUUID(),
            parentId,
            childrenIds: [] as string[],
            role: "user",
            content: promptText,
            user_action: "chat",
            files: [],
            timestamp: nowMs(),
            models: [model],
            model: "",
            chat_type: "t2t",
            feature_config: {
              thinking_enabled: thinking.thinkingEnabled,
              output_schema: "phase",
              research_mode: "normal",
              auto_thinking: false,
              thinking_mode: thinking.thinkingMode,
              thinking_format: "summary",
              auto_search: opts.webSearch === true,
              code_interpreter: false,
              plugins_enabled: false,
              function_calling: false,
              enable_tools: false,
              enable_function_call: false,
              tool_choice: "none",
            },
            extra: { meta: { subChatType: "t2t" } },
            sub_chat_type: "t2t",
            parent_id: parentId,
          },
        ],
      };

      const resp = await http(
        `${QWEN_ORIGIN}/api/v2/chat/completions?chat_id=${encodeURIComponent(chatId)}`,
        {
          auth: activeAuth,
          headers: {
            ...hints,
            "user-agent": ua,
            accept: "application/json, text/event-stream",
            ...(activeAuth.token ? { authorization: `Bearer ${activeAuth.token}` } : {}),
            source: "web",
            version: spaVersion,
            "x-request-id": reqId,
            "x-accel-buffering": "no",
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            origin: QWEN_ORIGIN,
            referer: `${QWEN_ORIGIN}/c/${chatId}`,
          },
          json: body,
          signal: opts.signal,
        },
      );
      if (!resp.ok && (resp.status === 401 || resp.status === 403)) {
        throw new AuthExpiredError("qwen", `HTTP ${resp.status}`);
      }
      if (!resp.ok) {
        const t = await resp.text().catch(() => "");
        if (allowBrowserFallback && isQwenWafText(t)) {
          yield* runBrowserFallback();
          return;
        }
        throw new ProviderRequestError(
          "qwen",
          `completions HTTP ${resp.status}: ${t.slice(0, 400)}`,
          resp.status,
          t,
        );
      }

      let thoughtEmitted = 0;
      let lockedResponseId: string | null = null;

      // Qwen answers WAF/captcha rejections with HTTP 200 + a plain JSON/HTML
      // body ({"ret":["FAIL_SYS_USER_VALIDATE",...]}) instead of SSE. Check the
      // content type first so JSON is parsed (and surfaced as an error) rather
      // than silently producing an empty stream.
      const ctype = (resp.headers.get("content-type") ?? "").toLowerCase();
      let frames: AsyncIterable<string> | string[];
      if (ctype.includes("text/event-stream")) {
        frames = (async function* () {
          for await (const ev of sseEvents(resp, opts.signal)) {
            if (ev.data === "true" || ev.data === "[DONE]") return;
            if (ev.data) yield ev.data;
          }
        })();
      } else {
        const text = (await resp.text().catch(() => "")).trim();
        if (/^data:/m.test(text)) {
          frames = text
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim())
            .filter((d) => d && d !== "true" && d !== "[DONE]");
        } else if (text) {
          let jsonOk = true;
          try {
            JSON.parse(text);
          } catch {
            jsonOk = false;
          }
          if (!jsonOk) {
            if (isQwenWafText(text)) {
              if (allowBrowserFallback) {
                yield* runBrowserFallback();
                return;
              }
              throw qwenChallengeError("Aliyun WAF");
            }
            throw new ProviderRequestError(
              "qwen",
              `unexpected non-SSE response: ${text.slice(0, 300)}`,
              403,
              text,
            );
          }
          frames = [text];
        } else {
          frames = [];
        }
      }

      for await (const raw of frames) {
        if (!raw) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        const p = parsed as {
          "response.created"?: { chat_id?: string; parent_id?: string; response_id?: string };
          response_id?: string;
          choices?: { delta?: QwenDelta }[];
          usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
          success?: boolean;
          data?: { code?: string; num?: number; details?: string; url?: string };
          error?: { message?: string; code?: string; details?: string };
          ret?: string[];
        };

        if (p?.ret?.length) {
          const code = p.ret[0];
          if (code === "FAIL_SYS_USER_VALIDATE" || isQwenWafText(raw)) {
            if (allowBrowserFallback) {
              yield* runBrowserFallback();
              return;
            }
            throw new ProviderRequestError(
              "qwen",
              `Qwen verification challenge (captcha_required: ${code}) — stop automatic retries and complete verification on chat.qwen.ai in your browser`,
              403,
              raw,
            );
          }
          throw new ProviderRequestError("qwen", `upstream ${code}`, 403, raw);
        }
        if (p?.success === false || p?.error) {
          const code = p?.data?.code ?? p?.error?.code ?? "error";
          if (code === "RateLimited") {
            throw new ProviderRequestError(
              "qwen",
              `Rate limited for ~${p?.data?.num ?? "?"} hours (quota)`,
              429,
              raw,
            );
          }
          throw new ProviderRequestError(
            "qwen",
            `upstream ${code}: ${p?.error?.message ?? p?.data?.details ?? ""}`,
            undefined,
            raw,
          );
        }

        const created = p?.["response.created"];
        if (created?.chat_id || created?.response_id) {
          if (created.response_id && !lockedResponseId) lockedResponseId = created.response_id;
          yield {
            session: {
              conversationId: created.chat_id ?? chatId,
              parentMessageId: created.response_id ?? created.parent_id ?? null,
            },
          };
          continue;
        }

        // Upstream may interleave competing candidate streams — lock onto the first response_id.
        if (p?.response_id) {
          if (!lockedResponseId) lockedResponseId = p.response_id;
          else if (p.response_id !== lockedResponseId) continue;
        }

        const delta = p?.choices?.[0]?.delta;
        if (delta) {
          if (delta.phase === "thinking_summary" || delta.reasoning_content || delta.reasoning) {
            const items = delta.extra?.summary_thought?.content ?? [];
            if (items.length > thoughtEmitted) {
              for (const t of items.slice(thoughtEmitted)) {
                if (t) yield { reasoning: t };
              }
              thoughtEmitted = items.length;
            }
            if (delta.reasoning_content) yield { reasoning: delta.reasoning_content };
            else if (delta.reasoning) yield { reasoning: delta.reasoning as string };
          }
          if (delta.phase === "answer" || delta.phase === undefined) {
            const text = typeof delta.content === "string" ? delta.content : "";
            if (text) {
              for (const piece of extractThinkTagged(text)) {
                if (piece.type === "reasoning") yield { reasoning: piece.text };
                else yield { content: piece.text };
              }
            }
          }
        }
        if (p?.usage) {
          yield {
            content: "",
            usage: {
              prompt_tokens: p.usage.input_tokens,
              completion_tokens: p.usage.output_tokens,
              total_tokens: p.usage.total_tokens,
            },
          };
        }
        if (delta?.status === "finished" && delta?.phase === "answer") break;
      }
    } finally {
      if (ownsChat && chatId && !opts.keepConversation) {
        await deleteQwenChat(activeAuth, chatId, spaVersion, ua);
      }
    }
  },
};

/** Parser type for Qwen deltas. */
export interface QwenDelta {
  role?: string;
  content?: string | { type: string; text: string }[];
  text?: string;
  phase?: "thinking_summary" | "answer";
  status?: string;
  reasoning_content?: string;
  reasoning?: string;
  extra?: { summary_thought?: { content?: string[] }; summary_title?: { content?: string[] } };
}

interface ThinkPiece {
  type: "reasoning" | "content";
  text: string;
}

/** Some models emit reasoning inline as Ӈ...Ӊ; split it out. */
export function extractThinkTagged(text: string): ThinkPiece[] {
  if (!text.includes("Ӈ")) return [{ type: "content", text }];
  const out: ThinkPiece[] = [];
  const re = /Ӈ([\s\S]*?)Ӊ/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ type: "content", text: text.slice(last, m.index) });
    out.push({ type: "reasoning", text: m[1] ?? "" });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ type: "content", text: text.slice(last) });
  return out.filter((p) => p.text);
}

/**
 * Qwen web is a thread-oriented UI, not a stateless API: context is not
 * faithfully reconstructed from chat_id on fresh threads. Verified approach
 * (angyedz): fold the client's history into the first/only message of a
 * fresh throwaway chat.
 */
export function foldHistory(messages: ChatMessage[]): string {
  if (messages.length === 0) return "";
  if (messages.length === 1 && messages[0]?.role === "user") return messages[0].content;
  const history = messages.slice(0, -1);
  const current = messages[messages.length - 1];
  const lines = history.map((m) => JSON.stringify({ role: m.role, content: m.content })).join("\n");
  return [`# Conversation history (JSONL)`, lines, ``, `# Current message`, current?.content ?? ""].join("\n");
}

export { sleep };
