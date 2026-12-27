/**
 * Provider: Qwen web chat — https://chat.qwen.ai
 * Implemented from verified wire spec in research/providers/qwen.md
 * (cross-checked: angyedz/QwenFreeApi, Godde3s/qwen-free-api, youssefvdel/qwengate).
 *
 * Key facts:
 * - JWT stored in localStorage `token`/`active_token`; upstream auth = cookie `token=<JWT>`
 *   (no Authorization header).
 * - Flow: POST /api/v2/chats/new -> {data.id}; POST /api/v2/chat/completions?chat_id= (SSE).
 * - Body must match the live SPA shape exactly or Aliyun WAF answers FAIL_SYS_USER_VALIDATE.
 * - SSE: delta.phase "thinking_summary"|"answer"; ends with `data: true` / `[DONE]` /
 *   frame with delta.status "finished".
 */
import type { ProviderDefinition, ChatChunk, ChatMessage } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";
import { sleep } from "../core/config.js";

export const QWEN_ORIGIN = "https://chat.qwen.ai";

/** SPA build id for the `version` header — scraped at capture when possible. */
const FALLBACK_SPA_VERSION = "0.3.74";

const DEFAULT_UA_QWEN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

const CLIENT_HINTS: Record<string, string> = {
  "accept-language": "en-US,en;q=0.9",
  "sec-ch-ua": `"Chromium";v="150", "Google Chrome";v="150", "Not-A?Brand";v="24"`,
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": `"Windows"`,
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "same-origin",
};

export const qwenModels = [
  "qwen3.8-max",
  "qwen3.7-max",
  "qwen3.7-plus",
  "qwen3.6-plus",
  "qwen3.5-plus",
  "qwen3-coder-plus",
  "qwen3.8-max-preview",
  "qwen3-vl-plus",
  "qwen3.5-flash",
] as const;

function jwtPayload(token: string): { id?: string; exp?: number } {
  try {
    const part = token.split(".")[1];
    const norm = part.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(norm, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

function nowMs(): number {
  return Date.now();
}

interface QueryStash {
  spaVersion?: string;
}

/** Module-scoped SPA version (refreshed at capture). */
const stash: QueryStash = {};

export const qwenProvider: ProviderDefinition = {
  id: "qwen",
  name: "Qwen (chat.qwen.ai)",
  loginUrl: "https://chat.qwen.ai/",
  models: qwenModels,
  defaultModel: "qwen3.8-max",
  beta: true,
  notes:
    "JWT in localStorage['token']. Cookie-based auth (token=<JWT>). ~60-day tokens. " +
    "Live session capture/validate verified; completions are currently blocked upstream by the " +
    "Aliyun WAF FAIL_SYS_USER_VALIDATE captcha on this network (also blocks the real web UI).",

  async isLoggedIn(page) {
    const url = page.url();
    if (!url.includes("chat.qwen.ai")) return false;
    try {
      const token =
        (await page.evaluate(() => window.localStorage.getItem("token"))) ??
        (await page.evaluate(() => window.localStorage.getItem("active_token")));
      return Boolean(token);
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
    // Try to learn the live SPA build id for the `version` header.
    let spaVersion = stash.spaVersion ?? FALLBACK_SPA_VERSION;
    try {
      const htmlRaw = await page.evaluate(() =>
        fetch(`${location.origin}/`, { credentials: "include" })
          .then((r) => r.text())
          .catch(() => ""),
      );
      // The `version` header the SPA sends is its build id (e.g. 0.3.74),
      // which appears in the bundle path `qwen-chat-fe/<build>/`. The root
      // HTML also contains an unrelated `"version":"0.4.4"` config value, so
      // match the bundle build first.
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
    // /api/v1/auths/ requires the SPA's client headers (`source` + `version`);
    // without them it answers 401 even for a valid token. /api/v2/auths/ is the
    // same identity endpoint in the wrapped envelope, but v1 is cheap and flat.
    const spaVersion = String((auth.meta?.spaVersion as string) ?? stash.spaVersion ?? FALLBACK_SPA_VERSION);
    const resp = await http(`${QWEN_ORIGIN}/api/v1/auths/`, {
      auth,
      headers: {
        ...CLIENT_HINTS,
        "user-agent": DEFAULT_UA_QWEN,
        authorization: `Bearer ${auth.token}`,
        source: "web",
        version: spaVersion,
        "x-request-id": crypto.randomUUID(),
        origin: QWEN_ORIGIN,
        referer: `${QWEN_ORIGIN}/`,
      },
      timeoutMs: 20_000,
    });
    if (!resp.ok) throw new AuthExpiredError("qwen", `HTTP ${resp.status}`);
    const body = await resp.text().catch(() => "");
    // A valid token returns the user object; a WAF/expired reply comes back as
    // 200 with an envelope instead.
    let parsed: { success?: boolean; data?: { code?: string }; code?: string; id?: string } | null = null;
    try { parsed = JSON.parse(body) as { success?: boolean; data?: { code?: string }; code?: string; id?: string }; } catch { /* non-JSON is fine */ }
    if (parsed && (parsed.success === false || parsed.code === "Unauthorized" || parsed.data?.code === "Unauthorized")) {
      throw new AuthExpiredError("qwen", `auths rejected the session (${parsed.data?.code ?? parsed.code ?? "unauthorized"})`);
    }
  },

  async *chat(auth, messages, opts) {
    const model = opts.model || this.defaultModel;
    const spaVersion = String((auth.meta?.spaVersion as string) ?? stash.spaVersion ?? FALLBACK_SPA_VERSION);
    const ts = nowMs();
    const reqId = crypto.randomUUID();

    const folded = foldHistory(messages);

    // 1. create a throwaway chat
    const chatNew = await http(`${QWEN_ORIGIN}/api/v2/chats/new`, {
      auth,
      headers: {
        ...CLIENT_HINTS,
        "user-agent": DEFAULT_UA_QWEN,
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
      throw new ProviderRequestError("qwen", `chats/new HTTP ${chatNew.status}: ${t.slice(0, 300)}`, chatNew.status, t);
    }
    const newChat = (await chatNew.json()) as { success?: boolean; data?: { id?: string } };
    const chatId = newChat?.data?.id;
    if (!chatId) throw new ProviderRequestError("qwen", `chats/new returned no id: ${JSON.stringify(newChat).slice(0, 300)}`);

    // 2. completions (SSE)
    const body = {
      stream: true,
      version: "2.1",
      incremental_output: true,
      chat_id: chatId,
      chat_mode: "normal",
      model,
      parent_id: null,
      timestamp: nowMs(),
      messages: [
        {
          id: null as unknown,
          fid: crypto.randomUUID(),
          parentId: null,
          childrenIds: [] as string[],
          role: "user",
          content: folded,
          user_action: "chat",
          files: [],
          timestamp: nowMs(),
          models: [model],
          model: "",
          chat_type: "t2t",
          feature_config: {
            thinking_enabled: opts.thinking === true,
            output_schema: "phase",
            research_mode: "normal",
            auto_thinking: false,
            thinking_mode: opts.thinking === true ? "Thinking" : "Auto",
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
          parent_id: null,
        },
      ],
    };

    const resp = await http(`${QWEN_ORIGIN}/api/v2/chat/completions?chat_id=${encodeURIComponent(chatId)}`, {
      auth,
      headers: {
        ...CLIENT_HINTS,
        "user-agent": DEFAULT_UA_QWEN,
        accept: "application/json, text/event-stream",
        source: "web",
        version: spaVersion,
        "x-request-id": reqId,
        "x-accel-buffering": "no",
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
        origin: QWEN_ORIGIN,
        referer: `${QWEN_ORIGIN}/c/${chatId}`,
      },
      json: body,
      signal: opts.signal,
    });
    if (!resp.ok && (resp.status === 401 || resp.status === 403)) {
      throw new AuthExpiredError("qwen", `HTTP ${resp.status}`);
    }
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new ProviderRequestError("qwen", `completions HTTP ${resp.status}: ${t.slice(0, 400)}`, resp.status, t);
    }

    let thoughtEmitted = 0;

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
        // SSE served with a non-SSE content type.
        frames = text
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .filter((d) => d && d !== "true" && d !== "[DONE]");
      } else if (text) {
        let jsonOk = true;
        try { JSON.parse(text); } catch { jsonOk = false; }
        if (!jsonOk) {
          const waf = /RGV587|FAIL_SYS_USER_VALIDATE|aliyun_waf|punish|_____tmd_____/i.test(text);
          throw new ProviderRequestError(
            "qwen",
            waf
              ? "Qwen anti-bot WAF challenge — open chat.qwen.ai in your browser, clear the captcha, then retry"
              : `unexpected non-SSE response: ${text.slice(0, 300)}`,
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
      try { parsed = JSON.parse(raw); } catch { continue; }
      const p = parsed as {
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
        const msg =
          code === "FAIL_SYS_USER_VALIDATE"
            ? "Qwen anti-bot WAF challenge (FAIL_SYS_USER_VALIDATE) — open chat.qwen.ai in your browser, clear the captcha, then retry"
            : `upstream ${code}`;
        throw new ProviderRequestError("qwen", msg, 403, raw);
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
        throw new ProviderRequestError("qwen", `upstream ${code}: ${p?.error?.message ?? p?.data?.details ?? ""}`, undefined, raw);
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
 * faithfully reconstructed from chat_id. Verified approach (angyedz): fold the
 * client's history into the first/only message of a fresh throwaway chat.
 */
export function foldHistory(messages: ChatMessage[]): string {
  if (messages.length === 1 && messages[0]?.role === "user") return messages[0].content;
  const history = messages.slice(0, -1);
  const current = messages[messages.length - 1];
  const lines = history.map((m) => JSON.stringify({ role: m.role, content: m.content })).join("\n");
  const body = [`# Conversation history (JSONL)`, lines, ``, `# Current message`, current?.content ?? ""].join("\n");
  return body;
}

export { sleep };
