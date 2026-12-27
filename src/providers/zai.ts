/**
 * Provider: Z.ai web chat — https://chat.z.ai (GLM models)
 * Implemented from verified wire spec in research/providers/zai.md
 * (primary: D3-vin/GLM-ZAI-2API; cross-checked: xaoLiu1222/zai-openai-proxy,
 * orbitoo/zai2api, z-ai-opencode-bridge HAR notes).
 *
 * Key facts:
 * - Auth: JWT in localStorage `token`. Guests get a token automatically
 *   (glm-4.7 only); real accounts unlock GLM-5.x.
 * - POST /api/v2/chat/completions with our own UUIDv4 chat_id (no chats/new).
 * - Headers: authorization Bearer, x-fe-Version (scraped), x-region: overseas,
 *   x-signature (two-layer HMAC-SHA256 — see zaiSignature), Chrome UA.
 * - SSE: wrapped {"data":{...}} frames; edit_content/edit_index positional
 *   rewrites (UTF-16 units); reasoning arrives inside
 *   `<details type="thinking">` blocks with markdown `> ` quoting; ends with
 *   phase:"done" then `data: [DONE]`.
 */
import { createHmac } from "node:crypto";
import type { ProviderDefinition, ChatChunk, ChatMessage } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const ZAI_ORIGIN = "https://chat.z.ai";

/** Const from the verified signature algorithm (research/zai.md §2). */
export const ZAI_SALT_KEY = "key-@@@@)))()((9))-xxxx&&&%%%%%";

export const zaiModels = ["glm-5.4", "glm-5.3-flash", "glm-5.3"] as const;

const ZAI_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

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

/** Verified x-signature algorithm (research/zai.md §2, generateSignature). */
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

/** Live SPA build id cache (last known value per deploy; scraped lazily). */
export let feVersion = "prod-fe-1.0.185";
export function setFeVersion(v: string): void {
  if (v.startsWith("prod-fe-")) feVersion = v;
}

export async function refreshFeVersion(): Promise<string> {
  try {
    const resp = await fetch(ZAI_ORIGIN, { headers: { "user-agent": ZAI_UA }, signal: AbortSignal.timeout(15_000) });
    const html = await resp.text();
    const m = /prod-fe-\d+\.\d+\.\d+/.exec(html);
    if (m?.[0]) setFeVersion(m[0]);
  } catch {
    /* offline / WAF — keep last known */
  }
  return feVersion;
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
 * Browser-shaped query string for POST /api/v2/chat/completions (live 2026-12-25).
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
  const weekday = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][now.getDay()] ?? "";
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
  error?: { detail?: string; message?: string; code?: string };
  choices?: { delta?: { content?: string; reasoning?: string; reasoning_content?: string } }[];
}

/**
 * Positional-rewrite stream parser per the verified rules
 * (research/zai.md §3): full buffer is rebuilt via edit_content+edit_index,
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
      const msg =
        code === "FRONTEND_CAPTCHA_REQUIRED"
          ? `Z.ai requires a browser-minted captcha token (${code}) — plain-HTTP chat is blocked; use the z.ai web UI (${detail})`
          : `upstream error${code ? ` (${code})` : ""}: ${detail}`;
      throw new ProviderRequestError("zai", msg, undefined, JSON.stringify(frame.error));
    }
    if (typeof frame?.edit_content === "string") {
      const idx = typeof frame.edit_index === "number" ? frame.edit_index : this.raw.length;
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
  static openaiDelta(delta: { content?: string; reasoning?: string; reasoning_content?: string }): ChatChunk[] {
    const out: ChatChunk[] = [];
    if (delta.content) out.push({ content: delta.content });
    if (delta.reasoning || delta.reasoning_content)
      out.push({ reasoning: delta.reasoning ?? delta.reasoning_content });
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
    // drop tags & summary, strip `> ` quoting on remaining lines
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
  return { content: content.replace(/^\s*\n/, ""), reasoning: reasoning.trim() };
}

function stripQuoted(text: string, quoted: boolean): string {
  if (!quoted) return text;
  return text
    .split("\n")
    .map((l) => l.replace(/^>\s?/, ""))
    .join("\n");
}

// ─── Provider ────────────────────────────────────────────────────────────────

export const zaiProvider: ProviderDefinition = {
  id: "zai",
  name: "Z.ai (chat.z.ai) — GLM",
  loginUrl: "https://chat.z.ai/",
  models: zaiModels,
  defaultModel: "glm-5.4",
  beta: true,
  notes:
    "Sign in to chat.z.ai and capture from the browser; the chat endpoint requires a browser-minted captcha token (FRONTEND_CAPTCHA_REQUIRED on plain HTTP). Token = localStorage['token']. Live capture/validate verified; completions blocked upstream on this network until a captcha token is minted by the browser.",

  async isLoggedIn(page) {
    const url = page.url();
    if (!url.includes("chat.z.ai")) return false;
    try {
      const token = await page.evaluate(() => window.localStorage.getItem("token"));
      return Boolean(token);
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
      headers: { "x-fe-version": String(auth.meta?.feVersion ?? feVersion), "x-region": "overseas" },
      timeoutMs: 20_000,
    });
    if (resp.status === 401 || resp.status === 403 || resp.status === 410) {
      throw new AuthExpiredError("zai", `HTTP ${resp.status}`);
    }
    if (!resp.ok) throw new ProviderRequestError("zai", `auths probe HTTP ${resp.status}`);
    await resp.json().catch(() => undefined);
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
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

    const body: Record<string, unknown> = {
      stream: true,
      model,
      messages,
      signature_prompt: signaturePrompt,
      params: {},
      extra: {},
      features: {
        image_generation: false,
        web_search: opts.webSearch === true,
        preview_mode: true,
        flags: [],
        auto_web_search: opts.webSearch === true,
        vlm_tools_enable: false,
        vlm_web_search_enable: false,
        vlm_website_mode: false,
        enable_thinking: opts.thinking !== false,
        reasoning_effort: "max",
      },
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
      throw new ProviderRequestError("zai", `completions HTTP ${resp.status}: ${t.slice(0, 400)}`, resp.status, t);
    }

    const parser = new ZaiStreamParser();
    for await (const ev of sseEvents(resp, opts.signal)) {
      if (ev.data === "[DONE]") break;
      if (!ev.data) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(ev.data); } catch { continue; }
      const p = parsed as { data?: ZaiFrame; error?: { detail?: string; message?: string } } | ZaiFrame;
      const frame = (p && typeof p === "object" && "data" in p && (p as { data?: unknown }).data
        ? (p as { data: ZaiFrame }).data
        : p) as ZaiFrame | string;
      if (frame === "[DONE]") break;
      if (typeof frame === "string") continue;
      if (p && typeof p === "object" && (p as { error?: unknown }).error && !("data" in p)) {
        const e = (p as { error?: { detail?: string; message?: string } }).error;
        if (e?.detail || e?.message)
          throw new ProviderRequestError("zai", `upstream error: ${e.detail ?? e.message}`, undefined, ev.data);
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
    // Stream ended without an explicit done frame — flush any held-back tail.
    for (const c of parser.flush()) yield c;
  },
};
