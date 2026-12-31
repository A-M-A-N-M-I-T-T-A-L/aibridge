/**
 * Provider: DeepSeek web chat — https://chat.deepseek.com
 * Implemented from verified wire spec in research/providers/deepseek.md
 * (primary: atharvotech/FreeDeepseekAPI-EN; cross-checked: xtekky/deepseek4free,
 * Fly143/deepseek-free-api, xiaoY233/DeepSeek-Free-API).
 *
 * Key facts:
 * - Auth: token in localStorage `userToken` (JSON {"value"} wrapper), captured
 *   from the logged-in browser; sent upstream as `Authorization: Bearer` +
 *   deepseek.com cookies (ds_session_id, smidV2). ~24 h validity.
 * - Per-completion PoW: create_pow_challenge → solve the wasm (sha3 engine,
 *   see ./deepseek/pow.ts) → `X-DS-PoW-Response` = base64 JSON.
 * - Flow: chat_session/create {} → POST /api/v0/chat/completion
 *   {chat_session_id, parent_message_id:int|null, model_type, prompt, ...}
 *   (endpoint is singular "completion"!).
 * - SSE: JSON-patch frames {"p":...,"v":...} with fragments
 *   RESPONSE|THINK|REASONING|SEARCH; ends with response/done.
 */
import type { ProviderDefinition, ChatChunk, ChatMessage } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";
import { solveToHeader, type PowChallenge } from "./deepseek/pow.js";

export const DEEPSEEK_ORIGIN = "https://chat.deepseek.com";

export const deepseekModels = [
  "deepseek-chat",
  "deepseek-reasoner",
  "deepseek-expert",
  "deepseek-vision",
] as const;

const DS_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

/** Channel offsets for diffing accumulated text. */
interface Chan {
  last: number;
}

function diffEmit(text: string, chan: Chan): string {
  if (text.length < chan.last) {
    // rewind; renumber silently (client already received a longer tail)
    chan.last = text.length;
    return "";
  }
  const piece = text.slice(chan.last);
  chan.last = text.length;
  return piece;
}

/** JSON-patch style stream parser per research §3. */
export class DeepSeekStreamParser {
  fragments: { type: string; content: string }[] = [];
  content = "";
  messageId: number | null = null;
  finished = false;
  failed: string | null = null;
  private contentChan: Chan = { last: 0 };
  private thinkChan: Chan = { last: 0 };

  feed(d: DSFrame): ChatChunk[] {
    const out: ChatChunk[] = [];

    const applyFull = (resp: {
      message_id?: number;
      content?: string;
      fragments?: { type: string; content: string }[];
      finish_reason?: string;
    }) => {
      if (typeof resp.message_id === "number") this.messageId = resp.message_id;
      if (typeof resp.content === "string") this.content = resp.content; // overwrite
      if (Array.isArray(resp.fragments)) this.fragments = resp.fragments.map(normalizeFragment);
      if (resp.finish_reason) this.finished = true;
    };

    const appendFragment = (f: { type?: string; content?: string }) => {
      const frag = normalizeFragment(f);
      if (!frag.content) return;
      this.fragments.push(frag);
    };

    const lastAppend = (piece: string) => {
      if (!piece || !this.fragments.length) return;
      this.fragments[this.fragments.length - 1].content += piece;
    };

    if (d.type === "error") {
      this.failed = String(d.content ?? "model error");
      throw new ProviderRequestError("deepseek", `model error: ${this.failed}`);
    }

    // full-object frame, or bare continuation delta
    if (d.p === undefined && d.v !== undefined) {
      const v = d.v as unknown;
      if (typeof v === "string") {
        // Live wire (verified 2026-12-25): continuation deltas arrive as bare
        // {"v":"..."} frames that append to the last fragment
        // (e.g. initial "D", then "EEP", "SEE", "K", "_OK").
        if (this.fragments.length) lastAppend(v);
        else this.content += v;
      } else if (v && typeof v === "object" && "response" in (v as Record<string, unknown>)) {
        applyFull((v as { response: Record<string, unknown> }).response as never);
      }
      this.project(out);
      return out;
    }
    if (d.response) {
      applyFull(d.response as never);
      this.project(out);
      return out;
    }

    switch (d.p) {
      case "response/metadata": {
        const v = d.v as { response?: { message_id?: number; content?: string } } & Record<string, unknown>;
        const r = v?.response;
        if (typeof r?.message_id === "number") this.messageId = r.message_id;
        if (typeof r?.content === "string") this.content = r.content; // first chars / overwrite
        break;
      }
      case "response/content": {
        if (typeof d.v === "string") this.content += d.v;
        else if (d.v && typeof d.v === "object" && "response" in (d.v as Record<string, unknown>)) {
          applyFull((d.v as { response: Record<string, unknown> }).response as never);
        }
        break;
      }
      case "response/fragments": {
        const v = d.v as unknown;
        if (Array.isArray(v)) v.forEach((f) => appendFragment(f as never));
        else if (typeof v === "string") lastAppend(v);
        else if (v && typeof v === "object") appendFragment(v as never);
        break;
      }
      case "response/fragments/-1/content": {
        if (typeof d.v === "string") lastAppend(d.v);
        break;
      }
      case "response/fragment/-1/content": {
        if (typeof d.v === "string") lastAppend(d.v);
        break;
      }
      case "response": {
        // ops array: {"o":"APPEND","v":[{"p":"fragments","o":"APPEND","v":fragment}]}
        const ops = d.v as { o?: string; v?: unknown }[] | undefined;
        if (Array.isArray(ops)) {
          for (const op of ops) {
            if (op?.o === "APPEND") {
              if (Array.isArray(op.v)) op.v.forEach((f) => appendFragment(f as never));
              else if (typeof op.v === "object" && op.v != null) {
                const rec = op.v as { p?: string; v?: unknown; v2?: { content?: string } };
                if (typeof rec.v === "string") lastAppend(rec.v);
                else appendFragment(rec.v as never);
              }
            }
          }
        }
        break;
      }
      case "fragments": {
        // p:"fragments" with {"o":"APPEND","v":fragment} form (observed in dumps)
        if (d.o === "APPEND" && Array.isArray(d.v)) {
          d.v.forEach((f) => appendFragment(f as never));
        } else if (d.o === "APPEND" && d.v && typeof d.v === "object") {
          appendFragment(d.v as never);
        } else if (typeof d.v === "string") {
          lastAppend(d.v);
        }
        break;
      }
      case "response/finish_reason": {
        this.finished = true;
        break;
      }
      case "response/status": {
        if (typeof d.v === "string" && d.v.toUpperCase() === "FINISHED") this.finished = true;
        break;
      }
      case "response/done": {
        this.finished = true;
        break;
      }
      default:
        break;
    }
    this.project(out);
    return out;
  }

  /** Recompute projections and emit diffs. */
  private project(out: ChatChunk[]): void {
    const main = this.fragments
      .filter((f) => f.type === "RESPONSE" || f.type === "SEARCH")
      .map((f) => f.content)
      .join("");
    const think = this.fragments
      .filter((f) => f.type === "THINK" || f.type === "REASONING")
      .map((f) => f.content)
      .join("");
    const text = this.fragments.length ? main : this.content;
    const cPiece = diffEmit(text, this.contentChan);
    if (cPiece) out.push({ content: cPiece });
    const tPiece = diffEmit(think, this.thinkChan);
    if (tPiece) out.push({ reasoning: tPiece });
  }
}

function normalizeFragment(f: { type?: string; content?: string }): { type: string; content: string } {
  return { type: String(f?.type ?? "RESPONSE").toUpperCase(), content: String(f?.content ?? "") };
}

interface DSFrame {
  p?: string;
  o?: string;
  v?: unknown;
  response?: unknown;
  response_message_id?: number;
  finish_reason?: string;
  type?: string;
  content?: string;
  usage?: unknown;
}

// ─── Provider ────────────────────────────────────────────────────────────────

export function deepseekBaseHeaders(authMeta?: Record<string, unknown>): Record<string, string> {
  const tz = -new Date().getTimezoneOffset() * 60;
  return {
    "content-type": "application/json",
    "user-agent": String(authMeta?.["user-agent"] ?? DS_UA),
    "x-client-platform": "web",
    "x-client-version": String(authMeta?.["x-client-version"] ?? "2.0.0"),
    "x-client-locale": "en_US",
    "x-client-timezone-offset": String(tz),
    "x-app-version": String(authMeta?.["x-app-version"] ?? "2.0.0"),
    origin: DEEPSEEK_ORIGIN,
    referer: `${DEEPSEEK_ORIGIN}/`,
  };
}

/**
 * Extract a validated DeepSeek bearer token from `localStorage['userToken']`.
 * DeepSeek writes `{"value":null,"__version":"0"}` when signed out, so we
 * must verify `obj.value` is a non-empty string instead of falling back to raw.
 */
export function extractDeepSeekToken(raw: string | null): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate: string | null = trimmed;
  if (/^["{[]/.test(trimmed)) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        candidate = parsed;
      } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const val = (parsed as Record<string, unknown>).value;
        candidate = typeof val === "string" ? val : null;
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }
  if (typeof candidate !== "string") return null;
  const token = candidate.trim();
  if (
    !token ||
    token === "null" ||
    token === "undefined" ||
    token === "{}" ||
    token.length < 16
  ) {
    return null;
  }
  return token;
}

export const deepseekProvider: ProviderDefinition = {
  id: "deepseek",
  name: "DeepSeek (chat.deepseek.com)",
  loginUrl: "https://chat.deepseek.com/sign_in",
  models: deepseekModels,
  defaultModel: "deepseek-chat",
  notes:
    "Token = localStorage['userToken']. ~24h validity. Per-request PoW solved via the site's wasm engine.",

  async isLoggedIn(page) {
    const url = page.url();
    if (!url.includes("chat.deepseek.com") || url.includes("/sign_in")) return false;
    try {
      const raw = await page.evaluate(() => window.localStorage.getItem("userToken"));
      return extractDeepSeekToken(raw) !== null;
    } catch {
      return false;
    }
  },

  async capture(page) {
    const raw = await page.evaluate(() => window.localStorage.getItem("userToken"));
    const token = extractDeepSeekToken(raw);
    if (!token) throw new Error("deepseek: userToken not found in localStorage — is login complete?");
    const rawCookie = (await page.evaluate(() => document.cookie)) ?? "";
    const cookies: Record<string, string> = {};
    for (const part of rawCookie.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) cookies[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return {
      provider: "deepseek",
      origin: DEEPSEEK_ORIGIN,
      cookies,
      token,
      headers: deepseekBaseHeaders(),
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth) {
    // create_pow_challenge is the cheapest authenticated probe (no side effects)
    const resp = await http(`${DEEPSEEK_ORIGIN}/api/v0/chat/create_pow_challenge`, {
      auth,
      headers: { ...deepseekBaseHeaders(), authorization: `Bearer ${auth.token}` },
      json: { target_path: "/api/v0/chat/completion" },
      timeoutMs: 20_000,
    });
    if (resp.status === 401 || resp.status === 403) throw new AuthExpiredError("deepseek", `HTTP ${resp.status}`);
    if (!resp.ok) throw new ProviderRequestError("deepseek", `pow probe HTTP ${resp.status}`, resp.status);
    const j = (await resp.json()) as { data?: { biz_data?: { challenge?: unknown } } };
    const challenge = j?.data?.biz_data?.challenge;
    if (!challenge) {
      // "Auth may be expired, captcha may be required"
      throw new AuthExpiredError("deepseek", "no challenge returned");
    }
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const model = opts.model || this.defaultModel;
    const isExpert = model === "deepseek-expert";
    const isVision = model === "deepseek-vision";
    const thinking = opts.thinking === true || model === "deepseek-reasoner";
    const modelType = isVision ? "vision" : isExpert ? "expert" : "default";

    const headers = {
      ...deepseekBaseHeaders(auth.headers as unknown as Record<string, unknown> | undefined),
      authorization: `Bearer ${auth.token}`,
    };

    // 1. PoW challenge
    const pReq = await http(`${DEEPSEEK_ORIGIN}/api/v0/chat/create_pow_challenge`, {
      auth, headers, json: { target_path: "/api/v0/chat/completion" }, signal: opts.signal,
    });
    if (pReq.status === 401 || pReq.status === 403) throw new AuthExpiredError("deepseek", `HTTP ${pReq.status}`);
    if (!pReq.ok) throw new ProviderRequestError("deepseek", `create_pow_challenge HTTP ${pReq.status}`, pReq.status);
    const pJson = (await pReq.json()) as { data?: { biz_data?: { challenge?: PowChallenge } } };
    const challenge = pJson?.data?.biz_data?.challenge;
    if (!challenge) {
      throw new AuthExpiredError("deepseek", "no challenge returned (maybe captcha)");
    }
    const powHeader = await solveToHeader(challenge);

    const existingConvId =
      typeof opts.conversationId === "string" && opts.conversationId.trim()
        ? opts.conversationId.trim()
        : undefined;
    const emitSession = opts.keepConversation === true || Boolean(existingConvId);

    // 2. chat session (reuse when caller supplies conversationId)
    let sessionId = existingConvId;
    if (!sessionId) {
      const sReq = await http(`${DEEPSEEK_ORIGIN}/api/v0/chat_session/create`, {
        auth, headers, json: {}, signal: opts.signal,
      });
      if (!sReq.ok && (sReq.status === 401 || sReq.status === 403)) {
        throw new AuthExpiredError("deepseek", `HTTP ${sReq.status}`);
      }
      if (!sReq.ok) throw new ProviderRequestError("deepseek", `chat_session/create HTTP ${sReq.status}`, sReq.status);
      const sJson = (await sReq.json()) as {
        data?: { biz_data?: { chat_session?: { id?: string }; id?: string } };
        biz_data?: { chat_session?: { id?: string }; id?: string };
      };
      sessionId =
        sJson?.data?.biz_data?.chat_session?.id ?? sJson?.data?.biz_data?.id ?? sJson?.biz_data?.chat_session?.id ?? sJson?.biz_data?.id;
      if (!sessionId) throw new ProviderRequestError("deepseek", "no chat_session id in create response");
    }

    // 3. completion (SSE)
    let parentMessageId: number | null = null;
    if (
      existingConvId &&
      opts.parentMessageId !== undefined &&
      opts.parentMessageId !== null &&
      opts.parentMessageId !== ""
    ) {
      const parsedParent = Number(opts.parentMessageId);
      if (Number.isFinite(parsedParent)) parentMessageId = parsedParent;
    }
    const turnMessages = existingConvId && messages.length > 0 ? [messages[messages.length - 1]!] : messages;
    const prompt = foldHistory(turnMessages);
    const resp = await http(`${DEEPSEEK_ORIGIN}/api/v0/chat/completion`, {
      auth,
      headers: { ...headers, "x-ds-pow-response": powHeader },
      json: {
        chat_session_id: sessionId,
        parent_message_id: parentMessageId,
        model_type: modelType,
        prompt,
        ref_file_ids: [],
        thinking_enabled: thinking,
        search_enabled: opts.webSearch === true,
        action: null,
        preempt: false,
      },
      signal: opts.signal,
    });
    if (resp.status === 401 || resp.status === 403) throw new AuthExpiredError("deepseek", `HTTP ${resp.status}`);
    if (resp.status === 429) throw new ProviderRequestError("deepseek", "rate limited", 429);
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new ProviderRequestError("deepseek", `completion HTTP ${resp.status}: ${t.slice(0, 400)}`, resp.status, t);
    }

    const parser = new DeepSeekStreamParser();
    for await (const ev of sseEvents(resp, opts.signal)) {
      if (!ev.data || ev.data === "[DONE]") continue;
      let parsed: unknown;
      try { parsed = JSON.parse(ev.data); } catch { continue; }
      const frame = parsed as DSFrame;
      if (frame?.response_message_id && !parser.messageId) parser.messageId = frame.response_message_id;
      if (frame?.finish_reason) parser.finished = true;
      for (const chunk of parser.feed(frame)) yield chunk;
      if (parser.failed) break;
      if (parser.finished) break;
    }
    if (emitSession && !parser.failed) {
      yield {
        content: "",
        session: { conversationId: sessionId, parentMessageId: parser.messageId },
      };
    }
  },
};

/** Single prompt per completion round; fold history into it. */
export function foldHistory(messages: ChatMessage[]): string {
  if (messages.length === 1 && messages[0]?.role === "user") return messages[0].content;
  return messages
    .map((m) => (m.role === "user" ? m.content : `[${m.role.toUpperCase()}]: ${m.content}`))
    .join("\n\n");
}
