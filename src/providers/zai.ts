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

export const zaiModels = ["glm-4.7", "x-preview-l", "glm-5.3", "glm-5.2", "GLM-5-Turbo", "GLM-5v-Turbo"] as const;

const ZAI_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";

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

// ─── SSE parser ──────────────────────────────────────────────────────────────

export interface ZaiFrame {
  edit_content?: string;
  edit_index?: number;
  delta_content?: string;
  content?: string;
  phase?: string;
  error?: { detail?: string; message?: string };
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
      throw new ProviderRequestError("zai", `upstream error: ${frame.error.detail ?? frame.error.message}`);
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
  defaultModel: "glm-4.7",
  notes:
    "A guest visit already yields a glm-4.7 token; sign in to unlock GLM-5.x. Token = localStorage['token'].",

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
    return {
      provider: "zai",
      origin: ZAI_ORIGIN,
      cookies,
      token,
      headers: { "user-agent": ZAI_UA },
      meta: { userId, feVersion: await refreshFeVersion() },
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
    const ts = Date.now();
    const requestId = crypto.randomUUID();
    const userId = String(auth.meta?.userId ?? jwtPayloadOf(auth.token)?.id ?? "");
    const signaturePrompt = signaturePromptOf(messages);
    const signature = zaiSignature({ requestId, timestampMs: ts, userId, signaturePrompt });
    const feV = String(auth.meta?.feVersion ?? feVersion);

    const body: Record<string, unknown> = {
      model,
      chat_id: chatId,
      messages,
      signature_prompt: signaturePrompt,
      stream: true,
      features: {
        enable_thinking: opts.thinking !== false,
        ...(opts.webSearch ? { web_search: true, auto_web_search: true } : {}),
        flags: [],
        image_generation: false,
      },
      files: [],
    };

    const resp = await http(`${ZAI_ORIGIN}/api/v2/chat/completions`, {
      auth,
      headers: {
        "content-type": "application/json",
        "x-fe-version": feV,
        "x-region": "overseas",
        "x-signature": signature,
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
        : p) as ZaiFrame;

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
