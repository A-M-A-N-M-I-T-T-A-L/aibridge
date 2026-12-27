/**
 * Provider: Xiaomi MiMo Studio — https://mimo.mi.com/studio
 * Live-verified 2026-12-26 against a signed-in Brave session over raw CDP
 * (cookie jar + POST /studio/open-apis/react/chat SSE captured from the real
 * web UI and replayed from plain Node fetch).
 *
 * History: the old anonymous free-ai API (`api.xiaomimimo.com`) retired the
 * V2.5 models on 2026-10-21. The free quota now lives in the MiMo Studio web
 * app (previously documented as aistudio.xiaomimimo.com; the live host is
 * `mimo.mi.com/studio`).
 *
 * Key facts:
 * - Auth = the `mimo.mi.com` cookie jar: `mimo-mi-st_serviceToken` (httpOnly,
 *   the credential), `mimo-mi-st_ph` (anti-tamper token, also sent as the
 *   `?mimo-mi-st_ph=` query param), `mimo-mi-st_slh` + `userId` (on `.mi.com`).
 *   `--from-chrome` merges the full jar (incl. httpOnly) through
 *   Storage.getCookies.
 * - Validate: GET `/studio/open-apis/user/mi/get` → `{code:0,data:{userId,...}}`.
 * - Chat: POST `/studio/open-apis/react/chat?mimo-mi-st_ph=<ph>` with a fresh
 *   hex32 `conversationId`/`msgId`, the flattened transcript as `query`, and
 *   `modelConfig:{webSearchStatus, model, enableThinking?}`. SSE events:
 *   `dialogId`, `message` (`reasoningContent` / `content`), `usage`, `finish`.
 * - Catalog: GET `/studio/open-apis/bot/config` → `data.modelConfigList[].model`.
 */
import { randomBytes } from "node:crypto";
import type { ProviderDefinition, ChatChunk, ChatMessage, AuthData, BrowserPage } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const MIMO_ORIGIN = "https://mimo.mi.com";
export const MIMO_STUDIO = `${MIMO_ORIGIN}/studio`;
export const MIMO_CHAT_URL = `${MIMO_STUDIO}/open-apis/react/chat`;
export const MIMO_USER_INFO_URL = `${MIMO_STUDIO}/open-apis/user/mi/get`;
export const MIMO_CONFIG_URL = `${MIMO_STUDIO}/open-apis/bot/config`;

/** Live Studio cookies (captured 2026-12-26). */
export const MIMO_COOKIE_SERVICE_TOKEN = "mimo-mi-st_serviceToken";
export const MIMO_COOKIE_PH = "mimo-mi-st_ph";

export const MIMO_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
export const MIMO_SEC_CH_UA = `"Google Chrome";v="159", "Chromium";v="159", "Not)A;Brand";v="24"`;

/** Live model catalog from `/studio/open-apis/bot/config` (2026-12-26). */
export const mimoModels = [
  "mimo-v2.6-pro",
  "mimo-v2.6-flash",
  "mimo-v2.6-pro-ultraspeed-studio",
  "mimo-v2-pro",
  "mimo-v2-flash-studio",
  "mimo-v2-omni",
  "mimo-v2.5-pro",
  "mimo-v2.5",
] as const;

export const MIMO_DEFAULT_MODEL = "mimo-v2.6-pro";

/* ------------------------------------------------------------------ *
 * Cookie helpers
 * ------------------------------------------------------------------ */

/** Which auth pieces a captured session still needs for chat. */
export function missingMimoCookies(cookies: Record<string, string>): string[] {
  const out: string[] = [];
  if (!cookies[MIMO_COOKIE_SERVICE_TOKEN]) out.push(MIMO_COOKIE_SERVICE_TOKEN);
  if (!cookies[MIMO_COOKIE_PH]) out.push(MIMO_COOKIE_PH);
  return out;
}

/** Drop the irrelevant parent-domain cookies; keep only what the Studio API uses. */
export function pickMimoCookies(jar: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(jar)) {
    if (k.startsWith("mimo-mi-st_") || k === "userId") out[k] = v;
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Model normalization
 * ------------------------------------------------------------------ */

const MIMO_MODEL_ALIASES: Record<string, string> = {
  "": MIMO_DEFAULT_MODEL,
  auto: MIMO_DEFAULT_MODEL,
  mimo: MIMO_DEFAULT_MODEL,
  "mimo-auto": MIMO_DEFAULT_MODEL,
  "mimo-v2.5-omni": "mimo-v2-omni",
  "mimo-v2-pro": "mimo-v2-pro",
  "mimo-v2.5-pro": "mimo-v2.5-pro",
  "mimo-v2.5": "mimo-v2.5",
};

export function normalizeMimoModel(model: string): string {
  const m = String(model || "").toLowerCase().trim();
  if (m in MIMO_MODEL_ALIASES) return MIMO_MODEL_ALIASES[m]!;
  if ((mimoModels as readonly string[]).includes(m)) return m;
  if (m.includes("ultraspeed")) return "mimo-v2.6-pro-ultraspeed-studio";
  if (m.includes("6") && m.includes("flash")) return "mimo-v2.6-flash";
  if (m.includes("6") && m.includes("pro")) return "mimo-v2.6-pro";
  if (m.includes("omni")) return "mimo-v2-omni";
  if (m.includes("pro")) return MIMO_DEFAULT_MODEL;
  return "mimo-v2.6-flash";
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
 * Request body (live-verified shape)
 * ------------------------------------------------------------------ */

export interface MimoChatBodyInput {
  msgId: string;
  conversationId: string;
  query: string;
  model: string;
  thinking?: boolean;
  webSearch?: boolean;
}

export function buildMimoChatBody(input: MimoChatBodyInput): Record<string, unknown> {
  const modelConfig: Record<string, unknown> = {
    webSearchStatus: input.webSearch ? "enabled" : "disabled",
    model: input.model,
  };
  if (input.thinking === true) modelConfig.enableThinking = true;
  return {
    msgId: input.msgId,
    conversationId: input.conversationId,
    query: input.query,
    isEditedQuery: false,
    modelConfig,
    multiMedias: [],
  };
}

/** 32-hex ids (the web UI uses crypto.randomUUID().replaceAll('-', '')). */
function hexId(): string {
  return randomBytes(16).toString("hex");
}

/** Browser-consistent headers; cookies travel via `auth` inside http(). */
export function mimoHeaders(auth: AuthData, extra: Record<string, string> = {}): Record<string, string> {
  const ua = auth.headers?.["user-agent"] ?? MIMO_UA;
  return {
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
    "content-type": "application/json",
    origin: MIMO_ORIGIN,
    referer: `${MIMO_STUDIO}/`,
    "x-timezone": Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    "user-agent": ua,
    ...extra,
  };
}

async function readJsonSafe(resp: Response): Promise<Record<string, unknown> | null> {
  const text = await resp.text().catch(() => "");
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function readJar(page: BrowserPage, url: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const ctx = (
    page as unknown as {
      context?: () => { cookies?: (url?: string) => Promise<Array<{ name: string; value: string }>> };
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
 * Provider definition
 * ------------------------------------------------------------------ */

export const mimoProvider: ProviderDefinition = {
  id: "mimo",
  name: "Xiaomi MiMo Studio",
  loginUrl: `${MIMO_STUDIO}/#/c`,
  models: mimoModels,
  defaultModel: MIMO_DEFAULT_MODEL,
  beta: false,
  notes:
    "Xiaomi MiMo Studio web app (mimo.mi.com/studio). Capture the cookie jar with " +
    "`aibridge login mimo --from-chrome [port]` — `mimo-mi-st_serviceToken` is httpOnly, " +
    "`mimo-mi-st_ph` is also sent as a query param. Models are served from the Studio " +
    "web catalog (mimo-v2.6-pro default; thinking:true sends enableThinking).",

  async isLoggedIn(page: BrowserPage): Promise<boolean> {
    if (!/mimo\.mi\.com\/studio/.test(page.url())) return false;
    try {
      const jar = await readJar(page, `${MIMO_STUDIO}/`);
      return Boolean(jar[MIMO_COOKIE_SERVICE_TOKEN]);
    } catch {
      return false;
    }
  },

  async capture(page: BrowserPage): Promise<AuthData> {
    const jar = await readJar(page, `${MIMO_STUDIO}/`);
    const cookies = pickMimoCookies(jar);
    if (!cookies[MIMO_COOKIE_SERVICE_TOKEN]) {
      throw new Error(
        "mimo: no mimo-mi-st_serviceToken cookie in the mimo.mi.com jar — sign in at https://mimo.mi.com/studio/, " +
          "then re-run aibridge login mimo",
      );
    }
    return {
      provider: "mimo",
      origin: MIMO_ORIGIN,
      cookies,
      headers: {},
      meta: {},
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth: AuthData): Promise<void> {
    if (!auth.cookies[MIMO_COOKIE_SERVICE_TOKEN]) {
      throw new AuthExpiredError("mimo", "no mimo-mi-st_serviceToken cookie on session — re-run aibridge login mimo");
    }
    const resp = await http(MIMO_USER_INFO_URL, {
      auth,
      method: "GET",
      headers: mimoHeaders(auth, { accept: "application/json" }),
      timeoutMs: 20_000,
    });
    if (resp.status === 401 || resp.status === 403 || resp.status === 461) {
      throw new AuthExpiredError("mimo", `user/mi/get HTTP ${resp.status}`);
    }
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      throw new ProviderRequestError("mimo", `user/mi/get HTTP ${resp.status}: ${body.slice(0, 300)}`, resp.status, body);
    }
    const json = await readJsonSafe(resp);
    if (typeof json?.["code"] === "number" && json["code"] !== 0) {
      throw new AuthExpiredError("mimo", `user/mi/get code=${json["code"]} ${String(json["msg"] ?? "")}`);
    }
    const data = (json?.["data"] ?? {}) as Record<string, unknown>;
    if (!data["userId"] && !json?.["userId"]) {
      throw new AuthExpiredError("mimo", "user/mi/get returned no userId");
    }
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    if (!auth.cookies[MIMO_COOKIE_SERVICE_TOKEN]) {
      throw new AuthExpiredError("mimo", "no mimo-mi-st_serviceToken cookie on session — re-run aibridge login mimo");
    }
    const ph = auth.cookies[MIMO_COOKIE_PH];
    if (!ph) {
      throw new ProviderRequestError(
        "mimo",
        `no ${MIMO_COOKIE_PH} cookie — open the MiMo Studio web chat, send one message, then re-run aibridge login mimo`,
      );
    }

    const model = normalizeMimoModel(opts.model || this.defaultModel);
    const body = buildMimoChatBody({
      msgId: hexId(),
      conversationId: hexId(),
      query: flattenMimoTranscript(messages),
      model,
      thinking: opts.thinking === true,
      webSearch: opts.webSearch === true,
    });
    const url = `${MIMO_CHAT_URL}?${MIMO_COOKIE_PH}=${encodeURIComponent(ph)}`;

    const resp = await http(url, {
      auth,
      method: "POST",
      headers: mimoHeaders(auth, {
        accept: "text/event-stream, application/json",
        "content-type": "application/json",
      }),
      json: body,
      timeoutMs: 300_000,
      signal: opts.signal,
    });
    if (resp.status === 401 || resp.status === 403 || resp.status === 461) {
      const t = await resp.text().catch(() => "");
      throw new AuthExpiredError("mimo", `react/chat HTTP ${resp.status}: ${t.slice(0, 200)}`);
    }
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new ProviderRequestError("mimo", `react/chat HTTP ${resp.status}: ${t.slice(0, 300)}`, resp.status, t);
    }
    if (!resp.body) throw new ProviderRequestError("mimo", "react/chat returned an empty body");

    let usageSent = false;
    for await (const ev of sseEvents(resp, opts.signal)) {
      const raw = ev.data.trim();
      const event = ev.event ?? "";
      if (!raw) continue;
      if (event === "dialogId") continue;
      if (event === "finish" || raw === "[DONE]") break;
      if (event === "error") {
        let msg = raw.slice(0, 300);
        try {
          const j = JSON.parse(raw) as { content?: string; message?: string };
          msg = j.content ?? j.message ?? msg;
        } catch {
          /* raw text */
        }
        throw new ProviderRequestError("mimo", `stream error: ${msg}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (event === "usage") {
        if (usageSent) continue;
        const u = parsed as {
          promptTokens?: number;
          completionTokens?: number;
          totalTokens?: number;
        };
        if (typeof u.totalTokens === "number") {
          usageSent = true;
          yield {
            content: "",
            usage: {
              prompt_tokens: u.promptTokens ?? 0,
              completion_tokens: u.completionTokens ?? 0,
              total_tokens: u.totalTokens,
            },
          };
        }
        continue;
      }
      // event:message frames: {messageType:"assistant", reasoningContent|content}
      const m = parsed as { messageType?: string; reasoningContent?: string; content?: string };
      if (m.reasoningContent) yield { reasoning: m.reasoningContent.replace(/\u0000/g, "") };
      if (m.content) yield { content: m.content.replace(/\u0000/g, "") };
    }
  },
};
