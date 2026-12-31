/**
 * Provider: Tencent AI Studio / Hunyuan web — https://aistudio.tencent.ai
 * Implemented from the live-verified wire spec in research/providers/tencent.md
 * (captured 2026-12-26 from a signed-in Brave session: model catalog, SSE
 * create/chat/delete flow with the real web request shape).
 *
 * Key facts:
 * - Auth = the `.tencent.ai` cookie jar (`hunyuan_token` is httpOnly +
 *   `hunyuan_user` / `hunyuan_source`). `--from-chrome` merges the httpOnly
 *   cookie through the raw-CDP Storage.getCookies jar.
 * - API host is `https://api.hy.tencent.ai` (NOT aistudio.tencent.ai/api, which
 *   nginx answers 404/405).
 * - Chat: POST `/api/new-portal/generate/id` → `{id}` (conversation id), then
 *   POST `/api/new-portal/chat/{id}` with the flattened transcript + model &
 *   effort fields, consume `data: {type:"thought"|"text"|"meta"}` SSE frames
 *   (terminated by `data: [DONE]`), then best-effort POST
 *   `/api/new-portal/chat/conversation/delete` so nothing is left in history.
 * - `effort: "high"` streams the chain-of-thought as `thought` frames
 *   (`opts.thinking: true`); `effort: "no_think"` skips it (default).
 */
import type {
  AuthData,
  BrowserPage,
  ChatChunk,
  ChatMessage,
  ProviderDefinition,
} from "../core/types.js";
import { http } from "../core/http.js";
import { parseCookieString } from "../core/cookies.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const TENCENT_ORIGIN = "https://aistudio.tencent.ai";
export const TENCENT_API = "https://api.hy.tencent.ai";
export const TENCENT_AGENT_ID = "HunyuanDefault";
/** The website always sends this legacy `model` value; `chatModelId` selects the real model. */
export const TENCENT_WEB_MODEL = "gpt_175B_0404";
export const TENCENT_DEFAULT_MODEL = "hy4-flash-g";

/** Live catalog from `/api/vision_platform/public/auditOpenAPI/model/modelTabInfo` (2026-12-26). */
export const tencentModels = [
  "hy4-flash-g",
  "hy4-g",
  "hunyuan-translation-pro-chat-g",
  "hunyuan-mt-7b-chat-g",
  "hunyuan-mt-1.8b-chat-g",
] as const;

// ─── helpers ─────────────────────────────────────────────────────────────────

/** Fold OpenAI-style messages into the single prompt string the web app sends. */
export function flattenTencentPrompt(messages: ChatMessage[]): string {
  const label: Record<string, string> = {
    system: "System",
    user: "User",
    assistant: "Assistant",
  };
  return messages
    .map((m) => `[${label[m.role] ?? m.role}]\n${m.content}`)
    .join("\n\n");
}

/** Last human turn (used as `displayPrompt` / conversation title seed). */
export function lastUserPrompt(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user" && messages[i]!.content.trim()) {
      return messages[i]!.content;
    }
  }
  return messages[messages.length - 1]?.content ?? "";
}

export interface TencentChatBodyInput {
  model: string;
  prompt: string;
  displayPrompt: string;
  thinking?: boolean;
  temperature?: number;
}

/** Build the exact `/api/new-portal/chat/{id}` body the web client sends. */
export function buildTencentChatBody(input: TencentChatBodyInput): Record<string, unknown> {
  const thinking = input.thinking === true;
  return {
    model: TENCENT_WEB_MODEL,
    prompt: input.prompt,
    plugin: "Adaptive",
    displayPrompt: input.displayPrompt,
    displayPromptType: 1,
    options: { imageIntention: { needIntentionModel: true, backendUpdateFlag: 2 } },
    targetLang: null,
    targetLangLabel: null,
    sourceLang: null,
    sourceLangLabel: null,
    translateModelList: [],
    podcast: { voices: [] },
    effort: thinking ? "high" : "no_think",
    displayImageIntentionLabels: [],
    multimedia: [],
    agentId: TENCENT_AGENT_ID,
    customParams: {
      temperature: typeof input.temperature === "number" ? input.temperature : 0.9,
      top_p: 1,
      repetition_penalty: 1,
      max_output_tokens: 65536,
    },
    supportHint: 1,
    version: "v2",
    chatModelId: input.model,
  };
}

/** Browser-consistent API headers. Cookie header comes from auth via `http()`. */
export function tencentHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    accept: "application/json, text/plain, */*",
    "accept-language": "en-US,en;q=0.9",
    origin: TENCENT_ORIGIN,
    referer: `${TENCENT_ORIGIN}/`,
    "x-requested-with": "XMLHttpRequest",
    "x-source": "web",
    ...extra,
  };
}

function authLabel(auth: AuthData): string {
  return auth.meta?.["userId"] && typeof auth.meta["userId"] === "string"
    ? auth.meta["userId"]
    : "session";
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

async function generateConversationId(auth: AuthData, signal?: AbortSignal): Promise<string> {
  const resp = await http(`${TENCENT_API}/api/new-portal/generate/id`, {
    auth,
    method: "POST",
    headers: tencentHeaders({ "content-type": "application/json" }),
    json: {},
    timeoutMs: 20_000,
    signal,
  });
  if (resp.status === 401 || resp.status === 403) {
    throw new AuthExpiredError("tencent", `generate/id HTTP ${resp.status}`);
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new ProviderRequestError(
      "tencent",
      `generate/id HTTP ${resp.status}: ${body.slice(0, 300)}`,
      resp.status,
      body,
    );
  }
  const json = await readJsonSafe(resp);
  const id = typeof json?.["id"] === "string" ? json["id"] : "";
  if (!id) throw new ProviderRequestError("tencent", "generate/id returned no conversation id");
  return id;
}

async function deleteConversation(auth: AuthData, conversationId: string): Promise<void> {
  try {
    const resp = await http(`${TENCENT_API}/api/new-portal/chat/conversation/delete`, {
      auth,
      method: "POST",
      headers: tencentHeaders({ "content-type": "application/json" }),
      json: { conversationId },
      timeoutMs: 10_000,
    });
    await resp.text().catch(() => "");
  } catch {
    /* cleanup must never mask the chat result */
  }
}

// ─── provider ────────────────────────────────────────────────────────────────

export const tencentProvider: ProviderDefinition = {
  id: "tencent",
  name: "Tencent AI Studio (aistudio.tencent.ai)",
  loginUrl: `${TENCENT_ORIGIN}/`,
  models: tencentModels,
  defaultModel: TENCENT_DEFAULT_MODEL,
  notes:
    "Tencent Hunyuan web app (`aistudio.tencent.ai`). Capture the `.tencent.ai` cookie jar " +
    "(`hunyuan_token` httpOnly + `hunyuan_user`/`hunyuan_source`) with " +
    "`aibridge login tencent --from-chrome [port]`. API host is api.hy.tencent.ai; " +
    "default model hy4-flash-g (Hy4.1 flash); set thinking:true for effort=high (thought stream), " +
    "otherwise effort=no_think. Temporary conversations are deleted after each call.",
  beta: false,

  async isLoggedIn(page: BrowserPage): Promise<boolean> {
    if (!/aistudio\.tencent\.ai|tencent\.ai/.test(page.url())) return false;
    try {
      const ok = await page.evaluate(() =>
        fetch("https://api.hy.tencent.ai/api/new-portal/getuserinfo", {
          credentials: "include",
          headers: { "x-requested-with": "XMLHttpRequest", "x-source": "web" },
        })
          .then(async (r) => {
            if (!r.ok) return false;
            const j = (await r.json()) as { userId?: unknown };
            return typeof j?.userId === "string" && j.userId.length > 0;
          })
          .catch(() => false),
      );
      return ok === true;
    } catch {
      return false;
    }
  },

  async capture(page: BrowserPage): Promise<AuthData> {
    const raw = (await page.evaluate(() => document.cookie)) ?? "";
    let cookies: Record<string, string> = {};
    try {
      cookies = parseCookieString(raw);
    } catch {
      cookies = {};
    }
    let userId = "";
    try {
      const found = await page.evaluate(() =>
        fetch("https://api.hy.tencent.ai/api/new-portal/getuserinfo", {
          credentials: "include",
          headers: { "x-requested-with": "XMLHttpRequest", "x-source": "web" },
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((j: { userId?: unknown } | null) => (typeof j?.userId === "string" ? j.userId : ""))
          .catch(() => ""),
      );
      if (typeof found === "string") userId = found;
    } catch {
      /* optional metadata */
    }
    return {
      provider: "tencent",
      origin: TENCENT_ORIGIN,
      cookies,
      meta: { userId },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth: AuthData): Promise<void> {
    const resp = await http(`${TENCENT_API}/api/new-portal/getuserinfo`, {
      auth,
      method: "GET",
      headers: tencentHeaders(),
      timeoutMs: 20_000,
    });
    if (resp.status === 401 || resp.status === 403) {
      throw new AuthExpiredError("tencent", `getuserinfo HTTP ${resp.status}`);
    }
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      throw new ProviderRequestError(
        "tencent",
        `getuserinfo HTTP ${resp.status}: ${body.slice(0, 300)}`,
        resp.status,
        body,
      );
    }
    const json = await readJsonSafe(resp);
    if (json?.["error"]) {
      const err = json["error"] as Record<string, unknown>;
      const message = typeof err["message"] === "string" ? err["message"] : "authentication failed";
      throw new AuthExpiredError("tencent", `getuserinfo error: ${message}`);
    }
    if (typeof json?.["userId"] !== "string" || !json["userId"]) {
      throw new AuthExpiredError("tencent", `getuserinfo returned no userId (${authLabel(auth)})`);
    }
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const model = opts.model || this.defaultModel;
    const signal = opts.signal;
    const existingConvId =
      typeof opts.conversationId === "string" && opts.conversationId.trim()
        ? opts.conversationId.trim()
        : undefined;
    const keepConversation =
      opts.keepConversation === true || (Boolean(existingConvId) && opts.keepConversation !== false);
    const emitSession = opts.keepConversation === true || Boolean(existingConvId);
    const turnMessages = existingConvId && messages.length > 0 ? [messages[messages.length - 1]!] : messages;
    const prompt = flattenTencentPrompt(turnMessages);
    const displayPrompt = lastUserPrompt(turnMessages) || prompt;
    const body = buildTencentChatBody({
      model,
      prompt,
      displayPrompt,
      thinking: opts.thinking === true,
      temperature: typeof opts.temperature === "number" ? opts.temperature : undefined,
    });

    // 1) allocate a fresh conversation id unless reusing an existing one
    const conversationId = existingConvId ?? (await generateConversationId(auth, signal));

    try {
      // 2) stream the completion
      const resp = await http(`${TENCENT_API}/api/new-portal/chat/${conversationId}`, {
        auth,
        method: "POST",
        headers: tencentHeaders({
          accept: "text/event-stream",
          "content-type": "application/json",
        }),
        json: body,
        timeoutMs: 300_000,
        signal,
      });
      if (resp.status === 401 || resp.status === 403) {
        throw new AuthExpiredError("tencent", `chat HTTP ${resp.status}`);
      }
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new ProviderRequestError(
          "tencent",
          `chat HTTP ${resp.status}: ${text.slice(0, 400)}`,
          resp.status,
          text,
        );
      }
      const contentType = resp.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const text = await resp.text().catch(() => "");
        let detail = text.slice(0, 400);
        try {
          const j = JSON.parse(text) as Record<string, unknown>;
          const err = j["error"] as Record<string, unknown> | undefined;
          if (typeof err?.["code"] === "string" && (err["code"] === "401" || err["code"] === "999")) {
            throw new AuthExpiredError("tencent", `chat auth error: ${detail}`);
          }
          if (typeof j["msg"] === "string") detail = j["msg"];
          if (typeof err?.["message"] === "string") detail = err["message"];
          if (typeof j["code"] === "number" && j["code"] !== 0 && j["code"] !== 200) {
            throw new ProviderRequestError("tencent", `chat error ${j["code"]}: ${detail}`, j["code"], text);
          }
        } catch (err) {
          if (err instanceof ProviderRequestError || err instanceof AuthExpiredError) throw err;
        }
        throw new ProviderRequestError("tencent", `chat returned JSON instead of SSE: ${detail}`, 200, text);
      }
      if (!resp.body) throw new ProviderRequestError("tencent", "chat returned an empty body");

      for await (const ev of sseEvents(resp, signal)) {
        const raw = ev.data.trim();
        if (!raw) continue;
        if (ev.event === "error") {
          throw new ProviderRequestError("tencent", `stream error: ${raw.slice(0, 300)}`);
        }
        if (raw === "[DONE]") break;
        // `event: speech_type` carries plain markers ("thought" / "text")
        if (ev.event === "speech_type" || raw === "thought" || raw === "text") continue;
        let j: Record<string, unknown>;
        try {
          j = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue;
        }
        const type = typeof j["type"] === "string" ? (j["type"] as string) : "";
        if (type === "thought") {
          if (typeof j["msg"] === "string" && j["msg"]) yield { reasoning: j["msg"] };
        } else if (type === "text") {
          if (typeof j["msg"] === "string" && j["msg"]) yield { content: j["msg"] };
        } else if (type === "error") {
          const err = (j["error"] ?? {}) as Record<string, unknown>;
          const msg =
            (typeof j["msg"] === "string" && j["msg"]) ||
            (typeof j["message"] === "string" && j["message"]) ||
            (typeof err["message"] === "string" && err["message"]) ||
            raw.slice(0, 300);
          throw new ProviderRequestError("tencent", `stream error: ${msg}`);
        }
        // meta / traceId / finish frames are ignored
      }
      if (emitSession) {
        yield { content: "", session: { conversationId } };
      }
    } finally {
      // 3) hide the temporary conversation (best effort) unless keeping it
      if (!keepConversation) {
        await deleteConversation(auth, conversationId);
      }
    }
  },
};
