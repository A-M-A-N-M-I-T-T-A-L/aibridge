/**
 * Provider: Z.ai web chat — https://chat.z.ai (GLM models)
 * Implemented from verified wire spec in research/providers/zai.md
 * (primary: D3-vin/GLM-ZAI-2API; cross-checked: xaoLiu1222/zai-openai-proxy,
 * orbitoo/zai2api, z-ai-opencode-bridge HAR notes) and live-probed 2026-12-27
 * against a running Brave session (CDP).
 *
 * Key facts:
 * - Auth: short-lived access JWT (~1 h TTL observed 2026-12-27) in localStorage
 *   `token` + `__Secure-owui_refresh` cookie refreshed via
 *   `POST https://chat.z.ai/api/v1/auths/refresh`.
 * - Live `/api/models` (2026-12-27): `glm-5.4`, `glm-5.3-flash`, `glm-5.3`.
 * - POST /api/v2/chat/completions with UUIDv4 chat_id, `x-fe-version`
 *   (live: `prod-fe-1.2.115`), `x-region: overseas`, `x-client-platform: web`,
 *   `x-device-id`, and `x-signature` (two-layer HMAC-SHA256 — see zaiSignature).
 * - SSE: wrapped {"data":{...}} frames; edit_content/edit_index positional
 *   rewrites (UTF-16 units); reasoning arrives inside `<details type="thinking">`
 *   blocks with markdown `> ` quoting; ends with phase:"done" / `data: [DONE]`.
 * - Live status (2026-12-27): plain-HTTP chat returns `FRONTEND_CAPTCHA_REQUIRED`.
 *   Headless Chromium triggers Aliyun Captcha V3's interactive jigsaw puzzle
 *   (`captcha_verify_fail`). A real running Brave tab passed invisibly once
 *   (`200 text/event-stream`, then `glm-5.4` returned "Model is currently at
 *   capacity") and tripped the puzzle on a subsequent rapid request. Because
 *   automated completions are not reliably captcha-free (and this repo does not
 *   forge/spoof captcha tokens), `zai` stays `beta: true`. An optional browser-UI
 *   transport (`zaiBrowserTransport`) is exported for environments where the real
 *   web UI passes without a challenge.
 */
import { createHmac } from "node:crypto";
import type { Browser, Page } from "playwright";
import type {
  ChatChunk,
  ChatMessage,
  ChatOptions,
  ProviderDefinition,
} from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";
import {
  findChromiumExecutable,
  isMissingBrowserLaunchError,
  missingBrowserError,
} from "../core/browser-http.js";

export const ZAI_ORIGIN = "https://chat.z.ai";
export const ZAI_HOME_URL = `${ZAI_ORIGIN}/`;

/** Const from the verified signature algorithm (research/providers/zai.md §2). */
export const ZAI_SALT_KEY = "key-@@@@)))()((9))-xxxx&&&%%%%%";

export const zaiModels = ["glm-5.4", "glm-5.3-flash", "glm-5.3"] as const;

export const ZAI_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

/** Live-verified DOM selectors (2026-12-27, prod-fe-1.2.115). */
export const ZAI_SELECTORS = {
  editor: "textarea#chat-input",
  modelButton: 'button[aria-label="Select a model"]',
  send: 'button[aria-label="Send Message"]',
  stop: 'button[aria-label*="Stop"], button[title*="Stop"]',
  responseContainer: "#response-content-container",
  dialogClose: '[role="dialog"] [aria-label="Close"]',
  captcha: "[id*='aliyunCaptcha'], .aliyunCaptcha, iframe[src*='captcha']",
} as const;

export function jwtPayloadOf(jwt: string | undefined): Record<string, unknown> {
  try {
    const part = (jwt ?? "").split(".")[1];
    const norm = part.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(norm, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

function hmacHex(key: string, msg: string): string {
  return createHmac("sha256", Buffer.from(key, "utf8")).update(msg, "utf8").digest("hex");
}

/** Verified x-signature algorithm (research/providers/zai.md §2, generateSignature). */
export function zaiSignature(input: {
  requestId: string;
  timestampMs: number;
  userId: string;
  signaturePrompt: string;
}): string {
  const bucket = Math.floor(input.timestampMs / 300_000);
  const wKey = hmacHex(ZAI_SALT_KEY, String(bucket));
  const b64Prompt = Buffer.from(input.signaturePrompt.trim(), "utf8").toString("base64");
  const str = `requestId,${input.requestId},timestamp,${input.timestampMs},user_id,${input.userId}`;
  const dataToSign = `${str}|${b64Prompt}|${input.timestampMs}`;
  return hmacHex(wKey, dataToSign);
}

/** Flatten messages into the `signature_prompt` string. */
export function signaturePromptOf(messages: ChatMessage[]): string {
  return messages.map((m) => m.content.trim()).join("\n\n");
}

/** Live SPA build id cache (observed 2026-12-27: prod-fe-1.2.115). */
export let feVersion = "prod-fe-1.2.115";
export function setFeVersion(v: string): void {
  if (/^prod-fe-\d+\.\d+\.\d+$/.test(v)) feVersion = v;
}

export async function refreshFeVersion(opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  try {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const resp = await fetch(ZAI_ORIGIN, { headers: { "user-agent": ZAI_UA }, signal });
    const html = await resp.text();
    const m = /prod-fe-\d+\.\d+\.\d+/.exec(html);
    if (m?.[0]) setFeVersion(m[0]);
  } catch {
    /* offline / WAF — keep last known */
  }
  return feVersion;
}

export function isZaiCaptchaText(text: string): boolean {
  return /FRONTEND_CAPTCHA_REQUIRED|aliyunCaptcha|captcha_verify_fail|static-captcha|qst\/PUZZLE/i.test(
    text,
  );
}

export interface ZaiQueryInput {
  requestId: string;
  timestampMs: number;
  userId: string;
  token: string;
  chatId: string;
  userAgent: string;
  timezone?: string;
  now?: Date;
}

/**
 * Browser-shaped query string for POST /api/v2/chat/completions.
 * The SPA sends the signed requestId/timestamp plus a fingerprint block; the
 * server rejects requests without it (plain POSTs answer 500).
 */
export function zaiQuery(input: ZaiQueryInput): string {
  const now = input.now ?? new Date();
  const tz = input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  const pad = (n: number) => String(n).padStart(2, "0");
  const localDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const localTime = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  return new URLSearchParams({
    timestamp: String(input.timestampMs),
    requestId: input.requestId,
    user_id: input.userId,
    version: "0.0.1",
    platform: "web",
    token: input.token,
    user_agent: input.userAgent,
    language: "en-US",
    languages: "en-US",
    timezone: tz,
    cookie_enabled: "true",
    screen_width: "1920",
    screen_height: "1080",
    screen_resolution: "1920x1080",
    viewport_height: "900",
    viewport_width: "1440",
    viewport_size: "1440x900",
    color_depth: "24",
    pixel_ratio: "1",
    current_url: `${ZAI_ORIGIN}/c/${input.chatId}`,
    pathname: `/c/${input.chatId}`,
    search: "",
    hash: "",
    host: "chat.z.ai",
    hostname: "chat.z.ai",
    protocol: "https:",
    referrer: "",
    title: "New Chat | Z.ai - Advanced AI Chatbot & Agent powered by GLM",
    timezone_offset: String(now.getTimezoneOffset()),
    local_time: `${localDate}T${localTime}.000Z`,
    utc_time: now.toUTCString(),
    is_mobile: "false",
    is_touch: "false",
    max_touch_points: "0",
    browser_name: "Chrome",
    os_name: "Windows",
    signature_timestamp: String(input.timestampMs),
  }).toString();
}

/** Prompt template variables the SPA includes in its completion body. */
export function zaiVariables(now: Date, tz: string): Record<string, string> {
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const weekday =
    ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][now.getDay()] ??
    "";
  return {
    "{{USER_NAME}}": "",
    "{{USER_LOCATION}}": "Unknown",
    "{{CURRENT_DATETIME}}": `${date} ${time}`,
    "{{CURRENT_DATE}}": date,
    "{{CURRENT_TIME}}": time,
    "{{CURRENT_WEEKDAY}}": weekday,
    "{{CURRENT_TIMEZONE}}": tz,
    "{{USER_LANGUAGE}}": "en-US",
  };
}

/** Generate a browser-shaped device id (`uid_` + 16 base36 chars). */
export function newZaiDeviceId(): string {
  let out = "";
  while (out.length < 16) out += Math.random().toString(36).slice(2);
  return "uid_" + out.slice(0, 16);
}

// ─── SSE parser ──────────────────────────────────────────────────────────────

export interface ZaiFrame {
  edit_content?: string;
  edit_index?: number;
  delta_content?: string;
  content?: string;
  phase?: string;
  detail?: string;
  error?: { detail?: string; message?: string; code?: string };
  choices?: { delta?: { content?: string; reasoning?: string; reasoning_content?: string } }[];
}

function zaiCaptchaError(detail?: string, raw?: string): ProviderRequestError {
  const suffix = detail ? ` (${detail})` : "";
  return new ProviderRequestError(
    "zai",
    `Z.ai requires a browser-minted captcha token (FRONTEND_CAPTCHA_REQUIRED) — plain-HTTP chat is blocked and headless Chromium triggers an interactive puzzle; open chat.z.ai in your browser${suffix}`,
    403,
    raw,
  );
}

/**
 * Positional-rewrite stream parser per the verified rules
 * (research/providers/zai.md §3): full buffer is rebuilt via edit_content+edit_index,
 * reasoning is embedded as `<details type="thinking">` blocks quoting with `> `.
 */
export class ZaiStreamParser {
  raw = "";
  done = false;
  private contentEmitted = 0;
  private reasoningEmitted = 0;
  private hold: number;

  constructor(holdbackRunes = 24) {
    this.hold = holdbackRunes;
  }

  feed(frame: ZaiFrame): ChatChunk[] {
    const out: ChatChunk[] = [];
    if (frame?.error?.detail || frame?.error?.message) {
      const code = frame.error.code;
      const detail = frame.error.detail ?? frame.error.message ?? "";
      if (code === "FRONTEND_CAPTCHA_REQUIRED") {
        throw zaiCaptchaError(detail, JSON.stringify(frame.error));
      }
      throw new ProviderRequestError(
        "zai",
        `upstream error${code ? ` (${code})` : ""}: ${detail}`,
        undefined,
        JSON.stringify(frame.error),
      );
    }
    if (typeof frame?.edit_content === "string") {
      const rawIdx = typeof frame.edit_index === "number" ? frame.edit_index : this.raw.length;
      const idx = Math.max(0, Math.min(rawIdx, this.raw.length));
      this.raw = this.raw.slice(0, idx) + frame.edit_content;
    } else if (typeof frame?.delta_content === "string") {
      this.raw += frame.delta_content;
    } else if (typeof frame?.content === "string") {
      this.raw += frame.content;
    }
    if (frame?.phase === "done") {
      this.done = true;
      out.push(...this.flush());
      return out;
    }
    out.push(...this.emitSafe());
    return out;
  }

  /** Emit only the stable prefix (hold the last N runes back for rewrites). */
  private emitSafe(): ChatChunk[] {
    const out: ChatChunk[] = [];
    const { content, reasoning } = splitThinking(this.raw);
    const deferral = this.done ? 0 : this.hold;
    const contentLimit = Math.max(0, content.length - deferral);
    const reasoningLimit = Math.max(0, reasoning.length - deferral);

    if (content.length < this.contentEmitted) this.contentEmitted = content.length;
    if (contentLimit > this.contentEmitted) {
      out.push({ content: content.slice(this.contentEmitted, contentLimit) });
      this.contentEmitted = contentLimit;
    }
    if (reasoning.length < this.reasoningEmitted) this.reasoningEmitted = reasoning.length;
    if (reasoningLimit > this.reasoningEmitted) {
      out.push({ reasoning: reasoning.slice(this.reasoningEmitted, reasoningLimit) });
      this.reasoningEmitted = reasoningLimit;
    }
    return out;
  }

  /** Final flush after `phase: done` — emits any held-back tail. */
  flush(): ChatChunk[] {
    const out: ChatChunk[] = [];
    const { content, reasoning } = splitThinking(this.raw);
    if (content.length > this.contentEmitted) {
      out.push({ content: content.slice(this.contentEmitted) });
      this.contentEmitted = content.length;
    }
    if (reasoning.length > this.reasoningEmitted) {
      out.push({ reasoning: reasoning.slice(this.reasoningEmitted) });
      this.reasoningEmitted = reasoning.length;
    }
    return out;
  }

  /** OpenAI-shaped fallback accepted by other z.ai sources. */
  static openaiDelta(delta: {
    content?: string;
    reasoning?: string;
    reasoning_content?: string;
  }): ChatChunk[] {
    const out: ChatChunk[] = [];
    if (delta.content) out.push({ content: delta.content });
    if (delta.reasoning || delta.reasoning_content) {
      out.push({ reasoning: delta.reasoning ?? delta.reasoning_content });
    }
    return out;
  }
}

/** Split `<details type="thinking">…</details>` (lines quoted `> `) from content. */
export function splitThinking(raw: string): { content: string; reasoning: string } {
  if (!raw.includes("<details")) return { content: raw, reasoning: "" };
  let reasoning = "";
  let content = "";
  const re = /<details[\s\S]*?>[\s\S]*?<\/details>|<details[\s\S]*?>[\s\S]*$/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    if (m.index > last) content += stripQuoted(raw.slice(last, m.index), false);
    const block = m[0] ?? "";
    reasoning += stripQuoted(
      block
        .replace(/<summary>[\s\S]*?<\/summary>/g, "")
        .replace(/<\/?(?:details|summary)[^>]*>/g, "")
        .replace(/<details[^>]*>/g, ""),
      true,
    );
    last = m.index + block.length;
  }
  if (last < raw.length) content += stripQuoted(raw.slice(last), false);
  return { content: content.replace(/^\s+/, ""), reasoning: reasoning.trim() };
}

function stripQuoted(text: string, quoted: boolean): string {
  if (!quoted) return text;
  return text
    .split("\n")
    .map((l) => l.replace(/^>\s?/, ""))
    .join("\n");
}

/* ------------------------------------------------------------------ *
 * Browser transport (injectable for offline tests)
 * ------------------------------------------------------------------ */

export interface ZaiBrowserSessionOptions {
  cookies: Record<string, string>;
  token?: string;
  deviceId?: string;
  userAgent?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ZaiBrowserChatOptions extends ZaiBrowserSessionOptions {
  prompt: string;
  model?: string;
  thinking?: boolean;
}

export interface ZaiBrowserTransport {
  chat(opts: ZaiBrowserChatOptions): AsyncGenerator<ChatChunk>;
}

export interface ZaiCookieParam {
  name: string;
  value: string;
  url: string;
  sameSite: "Lax";
}

export function zaiCookieParams(cookies: Record<string, string>): ZaiCookieParam[] {
  const out: ZaiCookieParam[] = [];
  for (const [name, value] of Object.entries(cookies)) {
    if (!name || typeof value !== "string" || value.length === 0) continue;
    out.push({ name, value, url: ZAI_ORIGIN, sameSite: "Lax" });
  }
  return out;
}

export interface ZaiSnapshot {
  url: string;
  chatId: string | null;
  answer: string;
  reasoning: string;
  hasStop: boolean;
  hasCaptcha: boolean;
}

export interface ZaiStreamState {
  answer: string;
  reasoning: string;
}

export function appendZaiDelta(emitted: string, next: string): string {
  if (!next || next === emitted) return "";
  if (next.startsWith(emitted)) return next.slice(emitted.length);
  if (emitted.startsWith(next)) return "";
  const max = Math.min(emitted.length, next.length, 4096);
  for (let len = max; len > 0; len--) {
    if (emitted.endsWith(next.slice(0, len))) return next.slice(len);
  }
  return next;
}

export function zaiSnapshotChunks(
  state: ZaiStreamState,
  snap: Pick<ZaiSnapshot, "answer" | "reasoning">,
): ChatChunk[] {
  const out: ChatChunk[] = [];
  const reasoningDelta = appendZaiDelta(state.reasoning, snap.reasoning || "");
  if (reasoningDelta) {
    state.reasoning += reasoningDelta;
    out.push({ reasoning: reasoningDelta });
  }
  const answerDelta = appendZaiDelta(state.answer, snap.answer || "");
  if (answerDelta) {
    state.answer += answerDelta;
    out.push({ content: answerDelta });
  }
  return out;
}

function zaiSnapshotInPage(): ZaiSnapshot {
  const m = location.pathname.match(/\/c\/([0-9a-f-]+)/i);
  const cont = document.querySelector("#response-content-container") as HTMLElement | null;
  const hasCaptcha = Boolean(
    document.querySelector("[id*='aliyunCaptcha'], .aliyunCaptcha, iframe[src*='captcha']"),
  );
  const hasStop = Boolean(
    document.querySelector("button[aria-label*='Stop'], button[title*='Stop']"),
  );
  if (!cont) {
    return { url: location.href, chatId: m?.[1] ?? null, answer: "", reasoning: "", hasStop, hasCaptcha };
  }
  const reasoningParts = Array.from(cont.querySelectorAll("details, [class*='thinking']"))
    .map((el) => ((el as HTMLElement).innerText || "").trim())
    .filter(Boolean);
  const reasoning = reasoningParts.join("\n\n");
  // Clone without thinking blocks to isolate the visible answer.
  const clone = cont.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("details, [class*='thinking']").forEach((el) => el.remove());
  const answer = (clone.innerText || "").trim();
  return {
    url: location.href,
    chatId: m?.[1] ?? null,
    answer,
    reasoning,
    hasStop,
    hasCaptcha,
  };
}

function buildZaiPrompt(messages: ChatMessage[]): string {
  if (messages.length === 0) return "";
  if (messages.length === 1 && messages[0]?.role === "user") return messages[0].content;
  const labels: Record<string, string> = { system: "System", user: "User", assistant: "Assistant" };
  return messages.map((m) => `[${labels[m.role] ?? m.role}]\n${m.content}`).join("\n\n");
}

function zaiModelDisplayLabel(model: string): string | null {
  const key = model.toLowerCase();
  if (key === "glm-5.4") return "GLM-5.4";
  if (key === "glm-5.3-flash") return "GLM-5.3-Flash";
  if (key === "glm-5.3") return "GLM-5.3";
  return null;
}

async function launchZaiBrowser(
  opts: ZaiBrowserSessionOptions,
  defaultTimeoutMs: number,
): Promise<{ browser: Browser; page: Page }> {
  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    throw new ProviderRequestError("zai", missingBrowserError("zai").message);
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
      throw new ProviderRequestError("zai", missingBrowserError("zai", executablePath).message);
    }
    throw err;
  }
  try {
    const context = await browser.newContext({
      userAgent: opts.userAgent ?? ZAI_UA,
      locale: "en-US",
      viewport: { width: 1280, height: 860 },
    });
    const cookieParams = zaiCookieParams(opts.cookies);
    if (cookieParams.length) await context.addCookies(cookieParams);
    if (opts.token || opts.deviceId) {
      await context.addInitScript(
        (init: { token?: string; deviceId?: string }) => {
          try {
            if (init.token) window.localStorage.setItem("token", init.token);
            if (init.deviceId) window.localStorage.setItem("_arms_uid", init.deviceId);
          } catch {
            /* ignore storage restrictions */
          }
        },
        { token: opts.token, deviceId: opts.deviceId },
      );
    }
    const page = await context.newPage();
    page.setDefaultTimeout(Math.min(30_000, timeoutMs));
    await page.goto(ZAI_HOME_URL, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(45_000, timeoutMs),
    });
    return { browser, page };
  } catch (err) {
    await browser.close().catch(() => undefined);
    throw err;
  }
}

export const zaiBrowserTransport: ZaiBrowserTransport = {
  async *chat(opts: ZaiBrowserChatOptions): AsyncGenerator<ChatChunk> {
    if (opts.signal?.aborted) return;
    const timeoutMs = opts.timeoutMs ?? 180_000;
    const { browser, page } = await launchZaiBrowser(opts, timeoutMs);
    let chatId: string | null = null;
    try {
      const deadline = Date.now() + timeoutMs;
      await page.locator(ZAI_SELECTORS.editor).first().waitFor({
        state: "visible",
        timeout: Math.min(25_000, timeoutMs),
      });
      await page.waitForTimeout(1_000).catch(() => undefined);

      // Dismiss launch/promo modal (e.g. "GLM-5.4 Launches") if present.
      const closeBtn = page.locator(ZAI_SELECTORS.dialogClose).first();
      if ((await closeBtn.count().catch(() => 0)) > 0) {
        await closeBtn.click({ timeout: 3_000 }).catch(() => undefined);
        await page.waitForTimeout(300).catch(() => undefined);
      } else if ((await page.locator('[data-slot="dialog-overlay"]').count().catch(() => 0)) > 0) {
        await page.keyboard.press("Escape").catch(() => undefined);
        await page.waitForTimeout(300).catch(() => undefined);
      }

      // Select requested model if the dropdown trigger is visible.
      const wantedLabel = opts.model ? zaiModelDisplayLabel(opts.model) : null;
      if (wantedLabel) {
        const trigger = page.locator(ZAI_SELECTORS.modelButton).first();
        const curText = (await trigger.innerText().catch(() => "")).trim();
        if (curText && !curText.toLowerCase().includes(wantedLabel.toLowerCase())) {
          await trigger.click({ timeout: 5_000 }).catch(() => undefined);
          const item = page
            .locator('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="menu"] button')
            .filter({ hasText: new RegExp(`^${wantedLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`, "i") })
            .first();
          if ((await item.count().catch(() => 0)) > 0) {
            await item.click({ timeout: 5_000 }).catch(() => undefined);
          }
          await page.keyboard.press("Escape").catch(() => undefined);
          await page.waitForTimeout(250).catch(() => undefined);
        }
      }

      const editor = page.locator(ZAI_SELECTORS.editor).first();
      await editor.click({ timeout: 10_000 });
      await editor.fill(opts.prompt, { timeout: 10_000 });
      await editor.press("Enter", { timeout: 5_000 });

      const state: ZaiStreamState = { answer: "", reasoning: "" };
      let started = false;
      let finished = false;
      let stableSince: number | null = null;
      while (Date.now() < deadline) {
        if (opts.signal?.aborted) return;
        await page.waitForTimeout(250).catch(() => undefined);
        let snap: ZaiSnapshot;
        try {
          snap = await page.evaluate(zaiSnapshotInPage);
        } catch {
          continue;
        }
        if (snap.chatId && !chatId) chatId = snap.chatId;
        if (snap.hasCaptcha) {
          throw zaiCaptchaError("interactive Aliyun captcha appeared in the browser");
        }
        if (snap.hasStop) started = true;
        for (const chunk of zaiSnapshotChunks(state, snap)) yield chunk;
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
        throw new ProviderRequestError("zai", `Z.ai web UI did not complete within ${timeoutMs} ms`);
      }
      if (!state.answer.trim()) {
        throw new ProviderRequestError("zai", "Z.ai web UI returned an empty answer");
      }
    } finally {
      if (chatId) {
        await page
          .evaluate(
            async ({ id, tok }: { id: string; tok: string }) => {
              const token = tok || window.localStorage.getItem("token") || "";
              await fetch(`/api/v1/chats/${encodeURIComponent(id)}`, {
                method: "DELETE",
                credentials: "include",
                headers: token ? { authorization: `Bearer ${token}` } : {},
              });
            },
            { id: chatId, tok: opts.token ?? "" },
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

let browserTransport: ZaiBrowserTransport = zaiBrowserTransport;
let hasCustomBrowserTransport = false;

/** Test/runtime hook: replace the browser-UI transport (pass null to restore). */
export function setZaiBrowserTransport(transport: ZaiBrowserTransport | null): void {
  browserTransport = transport ?? zaiBrowserTransport;
  hasCustomBrowserTransport = transport !== null;
}

// ─── Provider ────────────────────────────────────────────────────────────────

export const zaiProvider: ProviderDefinition = {
  id: "zai",
  name: "Z.ai (chat.z.ai) — GLM",
  loginUrl: ZAI_HOME_URL,
  models: zaiModels,
  defaultModel: "glm-5.4",
  beta: true,
  notes:
    "Short-lived access JWT (~1 h) in localStorage['token'] + __Secure-owui_refresh cookie " +
    "(refreshed via POST /api/v1/auths/refresh). Live capture, validate, and /api/models " +
    "(glm-5.4, glm-5.3-flash, glm-5.3) verified 2026-12-27. Plain-HTTP chat returns " +
    "FRONTEND_CAPTCHA_REQUIRED; headless Chromium triggers Aliyun's interactive puzzle; " +
    "running Brave passed invisibly once (glm-5.4 at capacity) and hit the puzzle on retry.",

  async isLoggedIn(page) {
    const url = page.url();
    if (!url.includes("chat.z.ai")) return false;
    try {
      const raw = await page.evaluate(() => window.localStorage.getItem("token"));
      const token = typeof raw === "string" ? raw.trim() : "";
      if (!token || token === "null" || token === "undefined" || token.length < 16) return false;
      if (jwtPayloadOf(token).role === "guest") return false;
      return true;
    } catch {
      return false;
    }
  },

  async capture(page) {
    const token = await page.evaluate(() => window.localStorage.getItem("token"));
    if (!token) throw new Error("zai: token not found in localStorage — is the page loaded?");
    const rawCookie = (await page.evaluate(() => document.cookie)) ?? "";
    const cookies: Record<string, string> = {};
    for (const part of rawCookie.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) cookies[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    const userId = String(jwtPayloadOf(token)?.id ?? "");
    const deviceId =
      (await page.evaluate(() => window.localStorage.getItem("_arms_uid"))) || newZaiDeviceId();
    return {
      provider: "zai",
      origin: ZAI_ORIGIN,
      cookies,
      token,
      headers: { "user-agent": ZAI_UA },
      meta: { userId, deviceId, feVersion: await refreshFeVersion() },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth) {
    const resp = await http(`${ZAI_ORIGIN}/api/v1/auths/`, {
      auth,
      headers: {
        "x-fe-version": String(auth.meta?.feVersion ?? feVersion),
        "x-region": "overseas",
        "x-client-platform": "web",
      },
      timeoutMs: 20_000,
    });
    if (resp.status === 401 || resp.status === 403 || resp.status === 410) {
      throw new AuthExpiredError("zai", `HTTP ${resp.status}`);
    }
    if (!resp.ok) throw new ProviderRequestError("zai", `auths probe HTTP ${resp.status}`, resp.status);
    await resp.json().catch(() => undefined);
  },

  async *chat(auth, messages, opts: ChatOptions): AsyncGenerator<ChatChunk> {
    if (opts.signal?.aborted) return;
    const model = opts.model || this.defaultModel;
    const chatId = crypto.randomUUID();
    const now = new Date();
    const ts = now.getTime();
    const requestId = crypto.randomUUID();
    const userId = String(auth.meta?.userId ?? jwtPayloadOf(auth.token)?.id ?? "");
    const signaturePrompt = signaturePromptOf(messages);
    const signature = zaiSignature({ requestId, timestampMs: ts, userId, signaturePrompt });
    const feV = String(auth.meta?.feVersion ?? feVersion);
    const deviceId = String(auth.meta?.deviceId ?? "") || newZaiDeviceId();
    const userAgent = String(auth.headers?.["user-agent"] ?? ZAI_UA);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
    const enableThinking = opts.thinking !== false;
    const allowBrowserFallback = hasCustomBrowserTransport || auth.meta?.browserFallback === true;

    const runBrowserFallback = async function* (): AsyncGenerator<ChatChunk> {
      for await (const c of browserTransport.chat({
        cookies: auth.cookies,
        token: auth.token,
        deviceId,
        userAgent,
        prompt: buildZaiPrompt(messages),
        model,
        thinking: opts.thinking,
        timeoutMs: 180_000,
        signal: opts.signal,
      })) {
        yield c;
      }
    };

    const features: Record<string, unknown> = {
      image_generation: false,
      web_search: opts.webSearch === true,
      preview_mode: true,
      flags: [],
      auto_web_search: opts.webSearch === true,
      vlm_tools_enable: false,
      vlm_web_search_enable: false,
      vlm_website_mode: false,
      enable_thinking: enableThinking,
    };
    if (enableThinking) features["reasoning_effort"] = "max";

    const body: Record<string, unknown> = {
      stream: true,
      model,
      messages,
      signature_prompt: signaturePrompt,
      params: {},
      extra: {},
      features,
      variables: zaiVariables(now, tz),
      chat_id: chatId,
      id: crypto.randomUUID(),
      current_user_message_id: crypto.randomUUID(),
      current_user_message_parent_id: null,
      background_tasks: { title_generation: true, tags_generation: true },
      files: [],
    };

    const query = zaiQuery({
      requestId,
      timestampMs: ts,
      userId,
      token: auth.token ?? "",
      chatId,
      userAgent,
      timezone: tz,
      now,
    });

    const resp = await http(`${ZAI_ORIGIN}/api/v2/chat/completions?${query}`, {
      auth,
      headers: {
        "content-type": "application/json",
        "accept-language": "en-US",
        "x-fe-version": feV,
        "x-region": "overseas",
        "x-client-platform": "web",
        "x-signature": signature,
        "x-device-id": deviceId,
        origin: ZAI_ORIGIN,
        referer: `${ZAI_ORIGIN}/c/${chatId}`,
      },
      json: body,
      signal: opts.signal,
    });
    if (resp.status === 401 || resp.status === 403 || resp.status === 410) {
      throw new AuthExpiredError("zai", `HTTP ${resp.status}`);
    }
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      if (allowBrowserFallback && isZaiCaptchaText(t)) {
        yield* runBrowserFallback();
        return;
      }
      throw new ProviderRequestError(
        "zai",
        `completions HTTP ${resp.status}: ${t.slice(0, 400)}`,
        resp.status,
        t,
      );
    }

    const parser = new ZaiStreamParser();
    const ctype = (resp.headers.get("content-type") ?? "").toLowerCase();
    let frames: AsyncIterable<string> | string[];
    if (ctype.includes("text/event-stream")) {
      frames = (async function* () {
        for await (const ev of sseEvents(resp, opts.signal)) {
          if (ev.data === "[DONE]") return;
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
          .filter((d) => d && d !== "[DONE]");
      } else if (text) {
        if (isZaiCaptchaText(text) && allowBrowserFallback) {
          yield* runBrowserFallback();
          return;
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(text);
        } catch {
          throw new ProviderRequestError(
            "zai",
            isZaiCaptchaText(text)
              ? zaiCaptchaError(undefined, text).message
              : `unexpected non-SSE response: ${text.slice(0, 300)}`,
            403,
            text,
          );
        }
        const errObj = parsedJson as { detail?: string; error?: { code?: string; detail?: string; message?: string } };
        if (errObj?.detail && !errObj?.error) {
          throw new ProviderRequestError("zai", `upstream error: ${errObj.detail}`, undefined, text);
        }
        frames = [text];
      } else {
        frames = [];
      }
    }

    for await (const raw of frames) {
      if (raw === "[DONE]") break;
      if (!raw) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const p = parsed as { data?: ZaiFrame; error?: { code?: string; detail?: string; message?: string } } | ZaiFrame;
      const frame = (
        p && typeof p === "object" && "data" in p && (p as { data?: unknown }).data
          ? (p as { data: ZaiFrame }).data
          : p
      ) as ZaiFrame | string;
      if (frame === "[DONE]") break;
      if (typeof frame === "string") continue;
      if (p && typeof p === "object" && (p as { error?: unknown }).error && !("data" in p)) {
        const e = (p as { error?: { code?: string; detail?: string; message?: string } }).error;
        if (e?.code === "FRONTEND_CAPTCHA_REQUIRED" && allowBrowserFallback) {
          yield* runBrowserFallback();
          return;
        }
        if (e?.code === "FRONTEND_CAPTCHA_REQUIRED") {
          throw zaiCaptchaError(e.detail ?? e.message, raw);
        }
        if (e?.detail || e?.message) {
          throw new ProviderRequestError(
            "zai",
            `upstream error: ${e.detail ?? e.message}`,
            undefined,
            raw,
          );
        }
      }

      if (frame?.error?.code === "FRONTEND_CAPTCHA_REQUIRED" && allowBrowserFallback) {
        yield* runBrowserFallback();
        return;
      }

      if (frame?.phase === "done") {
        for (const c of parser.feed(frame)) yield c;
        break;
      }
      const chunks = frame?.choices?.[0]?.delta
        ? ZaiStreamParser.openaiDelta(frame.choices[0].delta)
        : parser.feed(frame);
      for (const c of chunks) yield c;
      if (parser.done) break;
    }
    for (const c of parser.flush()) yield c;
  },
};
