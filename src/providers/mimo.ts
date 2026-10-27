/**
 * Provider: Xiaomi MiMo — MiMo AI Studio web app (aistudio.xiaomimimo.com).
 * Implemented from the wire spec in research/providers/mimo.md §3 (v2,
 * code-verified against wtz44/mimo-free-api internal/mimo/web_client.go,
 * updated 2026-10-26).
 *
 * History: the old anonymous path (POST /api/free-ai/bootstrap + openai/chat,
 * model "mimo-auto") died on 2026-10-21 when Xiaomi retired the V2.5 free
 * tier; every model id on that endpoint now answers 400 "Unsupported model".
 * The free quota moved to the AI Studio WEB UI, which speaks:
 *
 * - POST /open-apis/bot/chat?xiaomichatbot_ph=<ph>   (SSE; cookie session)
 *     cookie: userId + serviceToken + xiaomichatbot_ph (serviceToken/ph
 *     are quoted values; httpOnly, captured from the browser jar at login)
 *     body: {msgId, conversationId, query, messages:[], parentId, save,
 *            isEditedQuery, source:"STATION", scene:"STATION", isLocal,
 *            modelConfig:{enableThinking, webSearchStatus, model,
 *                         temperature, topP}, multiMedias:[]}
 * - GET /open-apis/user/info                          (validate probe)
 * - POST /open-apis/chat/conversation/save?…           (fire-and-forget)
 *
 * SSE events (event:/id:/data: triples): `message` {type:"text",content},
 * `usage` {promptTokens,completionTokens,totalTokens,nativeUsage}, `dialogId`.
 * Thinking arrives inline inside content wrapped in …; we convert
 * those to reasoning chunks (state machine + partial-tag holdback).
 *
 * Context: the upstream keeps server-side conversations. We send a FRESH
 * conversationId per request with parentId "0" and fold the whole transcript
 * into `query` (same approach as longcat / legacy kimi).
 */
import { randomUUID } from "node:crypto";
import type { ProviderDefinition, ChatChunk, ChatMessage, AuthData } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const MIMO_ORIGIN = "https://aistudio.xiaomimimo.com";
export const MIMO_CHAT_URL = `${MIMO_ORIGIN}/open-apis/bot/chat`;
export const MIMO_USER_INFO_URL = `${MIMO_ORIGIN}/open-apis/user/info`;
export const MIMO_SAVE_URL = `${MIMO_ORIGIN}/open-apis/chat/conversation/save`;

export const MIMO_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
export const MIMO_SEC_CH_UA = `"Google Chrome";v="149", "Chromium";v="149", "Not)A;Brand";v="24"`;

/** Web models (novac 2026-10-27 spec §3.2; omni = v2.5 multimodal). */
export const MIMO_MODEL_V25 = "mimo-v2.5";
export const MIMO_MODEL_V25_PRO = "mimo-v2.5-pro";

/** Verified defaults from the reference client. */
export const MIMO_TEMPERATURE = 0.8;
export const MIMO_TOP_P = 0.95;

/* ------------------------------------------------------------------ *
 * Cookie assembly (verified shapes)
 * ------------------------------------------------------------------ */

/**
 * Header values exactly as the reference writes them: userId bare,
 * serviceToken + xiaomichatbot_ph RFC-quoted (Go %q formatting).
 */
export function mimoCookieHeader(cookies: Record<string, string>): string {
  const uid = cookies["userId"] ?? "";
  const tok = cookies["serviceToken"] ?? "";
  const ph = cookies["xiaomichatbot_ph"] ?? "";
  const parts: string[] = [];
  if (uid) parts.push(`userId=${uid}`);
  if (tok) parts.push(`serviceToken=${JSON.stringify(tok)}`);
  if (ph) parts.push(`xiaomichatbot_ph=${JSON.stringify(ph)}`);
  return parts.join("; ");
}

/** Which pieces a captured session still needs for chat. */
export function missingCookiePieces(cookies: Record<string, string>): string[] {
  const out: string[] = [];
  if (!cookies["userId"]) out.push("userId");
  if (!cookies["serviceToken"]) out.push("serviceToken");
  if (!cookies["xiaomichatbot_ph"]) out.push("xiaomichatbot_ph");
  return out;
}

/* ------------------------------------------------------------------ *
 * Model normalization (verified normalizeModel)
 * ------------------------------------------------------------------ */

export function normalizeMimoModel(model: string): string {
  const m = String(model || "").toLowerCase().trim();
  if (m === "" || m === "auto" || m === "mimo-auto" || m === "mimo") return MIMO_MODEL_V25_PRO;
  switch (m) {
    case "mimo-v2.5":
    case "mimo-v2.5-omni":
    case "mimo-v2-omni":
      return MIMO_MODEL_V25;
    case "mimo-v2.5-pro":
    case "mimo-v2-pro":
      return MIMO_MODEL_V25_PRO;
    default:
      if (m.includes("omni") || (m.includes("v2.5") && !m.includes("pro"))) return MIMO_MODEL_V25;
      if (m.includes("pro")) return MIMO_MODEL_V25_PRO;
      return MIMO_MODEL_V25_PRO;
  }
}

/* ------------------------------------------------------------------ *
 * Transcript folding (fresh-conversation mode)
 * ------------------------------------------------------------------ */

/** Fold the transcript into the single `query` string the endpoint takes. */
export function flattenMimoTranscript(messages: ChatMessage[]): string {
  if (messages.length === 0) return "";
  if (messages.length === 1 && messages[0].role === "user") return messages[0].content;
  let rest = messages;
  let out = "";
  if (rest[0].role === "system") {
    out += `${rest[0].content}\n`;
    rest = rest.slice(1);
  }
  for (const m of rest) {
    out += `${m.role === "user" ? "[User]" : "[Assistant]"}\n${m.content}\n\n`;
  }
  return out.trimEnd();
}

/* ------------------------------------------------------------------ *
 * Thinking-tag state machine (inline  content)
 * ------------------------------------------------------------------ */

const ANGLE_OPEN = String.fromCharCode(60); // "<" (avoids literal tag text in source)
const ANGLE_CLOSE = String.fromCharCode(62); // ">"
/** Inline reasoning wrapper the web stream embeds inside text content. */
const THINK_OPEN = ANGLE_OPEN + "think" + ANGLE_CLOSE;
const THINK_CLOSE = ANGLE_OPEN + "/" + "think" + ANGLE_CLOSE;

/** Exposed for tests. */
export const MIMO_THINK_OPEN = THINK_OPEN;
export const MIMO_THINK_CLOSE = THINK_CLOSE;

/**
 * Split a delta into content/reasoning parts given the current state.
 * Never retracts: text before  is content, inside → reasoning, after
 * the close → content again. Returns {content, reasoning, inThinking}.
 */
export function splitThinkingChunk(
  chunk: string,
  inThinking: boolean,
): { content: string; reasoning: string; inThinking: boolean } {
  let content = "";
  let reasoning = "";
  for (;;) {
    const wanted = inThinking ? THINK_CLOSE : THINK_OPEN;
    const idx = chunk.indexOf(wanted);
    if (idx === -1) {
      if (inThinking) reasoning += chunk;
      else content += chunk;
      break;
    }
    if (inThinking) reasoning += chunk.slice(0, idx);
    else content += chunk.slice(0, idx);
    chunk = chunk.slice(idx + wanted.length);
    inThinking = !inThinking;
  }
  return { content, reasoning, inThinking };
}

/**
 * Hold back a suffix that could be the start of a thinking tag so tags never
 * split across emitted chunks (same problem as zai's holdbackRunes).
 */
export function holdbackPartialTag(text: string): { emit: string; hold: string } {
  const max = THINK_OPEN.length - 1;
  for (let keep = Math.min(max, text.length); keep > 0; keep--) {
    const suffix = text.slice(text.length - keep);
    if (THINK_OPEN.startsWith(suffix) || THINK_CLOSE.startsWith(suffix)) {
      return { emit: text.slice(0, text.length - keep), hold: suffix };
    }
  }
  return { emit: text, hold: "" };
}

/* ------------------------------------------------------------------ *
 * Provider definition
 * ------------------------------------------------------------------ */

export const mimoProvider: ProviderDefinition = {
  id: "mimo",
  name: "Xiaomi MiMo (AI Studio)",
  loginUrl: `${MIMO_ORIGIN}/`,
  models: [MIMO_MODEL_V25_PRO, MIMO_MODEL_V25],
  defaultModel: MIMO_MODEL_V25_PRO,
  beta: true, // v2 web protocol code-verified vs wtz44/mimo-free-api; live smoke pending
  notes:
    "Free quota of the MiMo AI Studio web app, driven with your browser session " +
    "(serviceToken is httpOnly and taken from the cookie jar at login). The old " +
    "anonymous free-ai API was retired with the V2.5 models on 2026-10-21.",

  async isLoggedIn(page): Promise<boolean> {
    try {
      if (!/aistudio\.xiaomimimo\.com/.test(page.url())) return false;
      const jarFn = (
        page as unknown as {
          context?: () => { cookies: () => Promise<{ name: string; value: string; domain: string }[]> };
        }
      ).context;
      if (typeof jarFn !== "function") {
        // structural page (tests): fall back to readable cookies
        const cookie = (await page.evaluate(() => document.cookie)) ?? "";
        return /(?:^|;\s*)userId=/.test(cookie);
      }
      const jar = await jarFn.call(page).cookies();
      // serviceToken is the auth marker; it is httpOnly so document.cookie lies
      return jar.some((c) => c.name === "serviceToken");
    } catch {
      return false;
    }
  },

  async capture(page): Promise<AuthData> {
    const rawCookie = (await page.evaluate(() => document.cookie)) ?? "";
    const cookies: Record<string, string> = {};
    for (const part of rawCookie.split(/;\s*/)) {
      const eq = part.indexOf("=");
      if (eq > 0) cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    // httpOnly pieces (serviceToken, often the ph) arrive via the login-flow
    // jar merge in src/core/login.ts; nothing else needed here.
    if (!cookies["userId"] && !cookies["serviceToken"]) {
      throw new Error(
        "mimo: no userId/serviceToken cookies on aistudio.xiaomimimo.com — log in with your Xiaomi account, send one message in the web chat, then re-run websession login mimo",
      );
    }
    return {
      provider: "mimo",
      origin: MIMO_ORIGIN,
      cookies,
      token: undefined,
      headers: {},
      meta: {},
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth): Promise<void> {
    const cookie = mimoCookieHeader(auth.cookies);
    if (!cookie) throw new AuthExpiredError("mimo", "no cookies on session — re-run websession login mimo");
    const resp = await http(MIMO_USER_INFO_URL, {
      auth: { ...auth, token: undefined },
      headers: {
        cookie,
        origin: MIMO_ORIGIN,
        referer: `${MIMO_ORIGIN}/`,
        "x-timezone": "Asia/Shanghai",
        "user-agent": MIMO_UA,
        "sec-ch-ua": MIMO_SEC_CH_UA,
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
      },
      timeoutMs: 15_000,
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new AuthExpiredError("mimo", `user/info ${resp.status}: ${t.slice(0, 200)}`);
    }
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const missing = missingCookiePieces(auth.cookies);
    if (missing.length === 3) {
      throw new AuthExpiredError("mimo", "no cookies on session — re-run websession login mimo");
    }
    if (missing.includes("xiaomichatbot_ph")) {
      throw new ProviderRequestError(
        "mimo",
        "no xiaomichatbot_ph cookie — open the web chat, send one message, then re-run websession login mimo",
      );
    }

    const model = normalizeMimoModel(opts.model || this.defaultModel);
    const query = flattenMimoTranscript(messages);
    const conversationId = randomUUID();
    const msgId = randomUUID();
    // verified: the ph travels both in the cookie and the URL query
    const chatUrl = `${MIMO_CHAT_URL}?xiaomichatbot_ph=${encodeURIComponent(auth.cookies["xiaomichatbot_ph"] ?? "")}`;

    const resp = await http(chatUrl, {
      auth: { ...auth, token: undefined },
      headers: {
        cookie: mimoCookieHeader(auth.cookies),
        origin: MIMO_ORIGIN,
        referer: `${MIMO_ORIGIN}/`,
        "x-timezone": "Asia/Shanghai",
        "user-agent": MIMO_UA,
        "sec-ch-ua": MIMO_SEC_CH_UA,
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
      },
      json: {
        msgId,
        conversationId,
        query,
        messages: [],
        parentId: "0",
        save: true,
        isEditedQuery: false,
        source: "STATION",
        scene: "STATION",
        isLocal: false,
        modelConfig: {
          enableThinking: opts.thinking === true,
          webSearchStatus: opts.webSearch ? "enabled" : "disabled",
          model,
          temperature: typeof opts.temperature === "number" ? opts.temperature : MIMO_TEMPERATURE,
          topP: MIMO_TOP_P,
        },
        multiMedias: [],
      },
      signal: opts.signal,
    });

    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      if (resp.status === 401 || resp.status === 403) {
        throw new AuthExpiredError("mimo", `bot/chat ${resp.status}: ${t.slice(0, 200)}`);
      }
      throw new ProviderRequestError("mimo", `bot/chat HTTP ${resp.status}: ${t.slice(0, 300)}`, resp.status, t);
    }

    let inThinking = false;
    let hold = "";
    let emitted = 0;

    for await (const ev of sseEvents(resp, opts.signal)) {
      if (ev.event === "dialogId") continue;
      if (ev.data === "") continue;
      if (ev.event === "usage" || (!ev.event && ev.data.includes('"completionTokens"'))) {
        let parsed: unknown;
        try { parsed = JSON.parse(ev.data); } catch { continue; }
        const u = parsed as { promptTokens?: number; completionTokens?: number; totalTokens?: number };
        if (typeof u.totalTokens === "number") {
          yield {
            content: "",
            usage: {
              prompt_tokens: u.promptTokens ?? 0,
              completion_tokens: u.completionTokens ?? emitted,
              total_tokens: u.totalTokens,
            },
          };
        }
        continue;
      }
      // message events (and unnamed text events to be safe)
      let parsed: unknown;
      try { parsed = JSON.parse(ev.data); } catch { continue; }
      const m = parsed as { type?: string; content?: string };
      if (m.type !== "text" || !m.content) continue;
      let text = hold + m.content.replace(/\u0000/g, "");
      hold = "";
      // surface everything except a suffix that might be a partial tag opener
      const hb = holdbackPartialTag(text);
      text = hb.emit;
      hold = hb.hold;
      const part = splitThinkingChunk(text, inThinking);
      inThinking = part.inThinking;
      if (part.content) {
        emitted += part.content.length;
        yield { content: part.content };
      }
      if (part.reasoning) yield { reasoning: part.reasoning };
    }
    if (hold) {
      // unterminated tag at stream end → surface verbatim
      yield { content: hold };
    }

    // best-effort save so the web UI history matches (reference does this)
    saveConversation(auth, conversationId, query);
  },
};

/* best-effort conversation save (keeps the web UI history coherent) */
export function saveConversation(auth: AuthData, conversationId: string, query: string): void {
  void Promise.resolve()
    .then(async () => {
      await http(`${MIMO_SAVE_URL}?xiaomichatbot_ph=${encodeURIComponent(auth.cookies["xiaomichatbot_ph"] ?? "")}`, {
        auth: { ...auth, token: undefined },
        headers: {
          cookie: mimoCookieHeader(auth.cookies),
          origin: MIMO_ORIGIN,
          referer: `${MIMO_ORIGIN}/`,
          "x-timezone": "Asia/Shanghai",
          "user-agent": MIMO_UA,
        },
        json: {
          conversationId,
          title: query.slice(0, 30),
          type: "chat",
          multiMedias: [],
        },
        timeoutMs: 15_000,
      });
    })
    .catch(() => {});
}
