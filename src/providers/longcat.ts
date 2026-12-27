/**
 * Provider: LongCat — longcat.chat web endpoint, Meituan LongCat models.
 * Implemented from the live-verified wire spec in research/providers/longcat.md
 * (probed live 2026-10-26 against POST /api/v1/chat-completion-oversea-V2).
 *
 * Key facts:
 * - Anonymous: NO cookie, NO mtgsig/H5guard, NO session-create on the oversea
 *   route. Rate limiting is IP-level and aggressive (>~4 rapid calls, >50 s window),
 *   surfaced as HTTP 200 + body {"code":429,...}, so success responses must be
 *   body-checked despite the 200.
 * - History folds into `content` (flattened transcript); `messages` is only a
 *   2-entry display scaffold that mirrors `content`.
 * - SSE: `data:{...}` frames (no space), discriminator nested in `event.type`.
 *   Content Δ lives in `event.content` (append-only); reasoning in `event.type
 *   === "reason"`; terminal `event.type === "finish"` carries authoritative
 *   `finalContentX` + real token usage.
 * - Reasoning mode has multiple content "runs" where all-but-last is preamble —
 *   since stream deltas cannot be retracted (see zai holdback note), thinking
 *   mode holds content and emits `finalContentX` once at finish.
 */
import type { ProviderDefinition, ChatChunk, ChatMessage, AuthData } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { ProviderRequestError } from "../core/errors.js";

export const LONGCAT_ORIGIN = "https://longcat.chat";
export const LONGCAT_CHAT_URL = `${LONGCAT_ORIGIN}/api/v1/chat-completion-oversea-V2`;

/** Headers verified live against the oversea endpoint (repo OVERSEA_HEADERS). */
export const LONGCAT_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "x-requested-with": "XMLHttpRequest",
  "x-client-language": "zh",
  accept: "text/event-stream,application/json",
  origin: LONGCAT_ORIGIN,
  referer: `${LONGCAT_ORIGIN}/t`,
};

/** Fold a transcript into the single `content` string the endpoint reads. */
export function flattenTranscript(messages: ChatMessage[]): string {
  const label: Record<string, string> = { system: "System", user: "User", assistant: "Assistant" };
  return messages
    .map((m) => `[${label[m.role] ?? m.role}]\n${m.content}`)
    .join("\n\n");
}

/** Display scaffold: one finished user event mirroring `content` + loading assistant. */
export function buildScaffold(content: string): unknown[] {
  return [
    {
      role: "user",
      events: [{ type: "userMsg", content, status: "FINISHED" }],
      chatStatus: "FINISHED",
      messageId: 1,
      idType: "custom",
    },
    {
      role: "assistant",
      events: [],
      chatStatus: "LOADING",
      messageId: 2,
      idType: "custom",
    },
  ];
}

interface LongcatEvent {
  eventId?: string;
  type?: string;
  content?: string;
  status?: string;
  responseId?: string;
  timestamp?: number;
  finishType?: string;
  finalContentX?: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

interface LongcatFrame {
  event?: LongcatEvent;
  events?: unknown[];
  lastOne?: boolean;
  sensitive?: boolean;
  content?: unknown;
  model?: string;
  conversationId?: string | null;
}

export const longcatProvider: ProviderDefinition = {
  id: "longcat",
  name: "LongCat (longcat.chat)",
  loginUrl: "https://longcat.chat/",
  models: ["longcat-chat", "longcat-thinking"],
  defaultModel: "longcat-chat",
  anonymous: true,
  notes:
    "No login needed: the oversea web endpoint takes plain headers (verified live 2026-10-26). " +
    "IP-level rate limit is aggressive; serialize calls. 'longcat-thinking'/opts.thinking enables the reason stream.",

  async isLoggedIn() {
    return false; // anonymous — never interactive
  },

  async capture() {
    throw new Error("longcat: browser capture not applicable (anonymous provider)");
  },

  async captureNoBrowser(): Promise<AuthData> {
    // Nothing to mint: the endpoint requires no session at all. The AuthData
    // exists so the session store / gateway flow stays uniform.
    return {
      provider: "longcat",
      origin: LONGCAT_ORIGIN,
      cookies: {},
      headers: { ...LONGCAT_HEADERS },
      meta: { endpoint: LONGCAT_CHAT_URL, verifiedAt: "2026-10-26" },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth) {
    // No session token to check. Do NOT probe the chat endpoint here: the
    // IP-level rate limit makes a "cheap probe" expensive (body-429 after ~4
    // rapid calls, window > 50 s).
    if (auth?.origin !== LONGCAT_ORIGIN) {
      throw new ProviderRequestError("longcat", "session data malformed (origin mismatch)");
    }
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const model = opts.model || this.defaultModel;
    const thinking = opts.thinking === true || /thinking/i.test(model);
    const content = flattenTranscript(messages);

    const body = {
      content,
      agentId: "1",
      messages: buildScaffold(content),
      reasonEnabled: thinking ? 1 : 0,
      searchEnabled: opts.webSearch === true ? 1 : 0,
      regenerate: 0,
    };

    // Empty-junk retry (upstream can return 200 + no content): the reference
    // implementation retries empty outputs. One silent retry, only if nothing
    // was emitted, is safe for the consumer.
    for (let attempt = 0; attempt < 2; attempt++) {
      const resp = await http(LONGCAT_CHAT_URL, {
        auth,
        headers: { ...LONGCAT_HEADERS, ...(auth?.headers ?? {}) },
        json: body,
        signal: opts.signal,
      });
      if (resp.status === 401 || resp.status === 403) {
        throw new ProviderRequestError("longcat", `HTTP ${resp.status}: blocked`, resp.status);
      }

      // Oversea failure mode: HTTP 200 + JSON body {"code":429|501,...} instead
      // of SSE. Content-type check first; search events can't be trusted blind.
      const ctype = resp.headers.get("content-type") ?? "";
      if (!resp.ok || ctype.includes("application/json")) {
        const t = await resp.text().catch(() => "");
        let code = resp.status;
        let message = t.slice(0, 300);
        try {
          const j = JSON.parse(t) as { code?: number; message?: string };
          if (typeof j.code === "number") code = j.code;
          message = j.message ?? message;
        } catch { /* keep raw text */ }
        if (code === 429) {
          throw new ProviderRequestError(
            "longcat",
            `IP-level rate limit: "${message}". Back off >60 s; serialize subsequent calls. (HTTP 200 body-code 429)`,
            429,
            t,
          );
        }
        throw new ProviderRequestError("longcat", `HTTP ${resp.status} body-code ${code}: ${message}`, resp.status, t);
      }

      let emitted = false;
      try {
        for await (const chunk of streamOversea(resp, opts, thinking)) {
          if (chunk.content || chunk.reasoning) emitted = true;
          yield chunk;
        }
      } catch (err) {
        // rate limit (429), content filter (451), and caller aborts are deterministic — never retried
        const status = err instanceof ProviderRequestError ? err.status : undefined;
        if (emitted || attempt === 1 || opts.signal?.aborted || status === 429 || status === 451) throw err;
        continue;
      }
      if (emitted || attempt === 1 || opts.signal?.aborted) return;
    }
  },
};

/** Stream one `chat-completion-oversea-V2` response into ChatChunks. */
async function* streamOversea(
  resp: Response,
  opts: { signal?: AbortSignal },
  thinking: boolean,
): AsyncGenerator<ChatChunk> {
  let contentEmitted = false; // streamed under non-thinking mode
  let sawFinishSensitive = false;

  for await (const ev of sseEvents(resp, opts.signal)) {
    if (!ev.data) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(ev.data); } catch { continue; }
    const p = parsed as LongcatFrame;
    const e = p?.event;

    if (!e) {
      // Some frames have top-level mirrors on errors (eventError case)
      if (p?.sensitive === true && typeof p?.content === "string" && p.content.includes("服务出错")) {
        throw new ProviderRequestError("longcat", `eventError: ${p.content}`, 502, ev.data);
      }
      continue;
    }

    switch (e.type) {
      case "create":
        break; // responseId/timestamp only
      case "content": {
        const delta = e.content ?? "";
        if (!delta) continue;
        if (thinking) continue; // held: emitted from finalContentX at finish
        contentEmitted = true;
        yield { content: delta };
        break;
      }
      case "reason": {
        const delta = e.content ?? "";
        if (delta) yield { reasoning: delta };
        break;
      }
      // search chatter (common_search/general_search/local_life_search): status
      // frames + result lists without stable URLs in the web payload — not
      // surfaced into the OpenAI stream.
      case "finish": {
        if (e.finishType === "sensitive") sawFinishSensitive = true;
        if (e.finalContentX && (thinking || !contentEmitted)) {
          // thinking mode: held deltas are emitted here (streams can't retract);
          // plain mode: only when no deltas streamed at all
          contentEmitted = true;
          yield { content: e.finalContentX };
        }
        const u = e.usage;
        const ti = (parsed as { tokenInfo?: { promptTokens?: number; completionTokens?: number; totalTokens?: number } }).tokenInfo;
        if (u || ti) {
          yield {
            content: "",
            usage: {
              prompt_tokens: u?.inputTokens ?? ti?.promptTokens,
              completion_tokens: u?.outputTokens ?? ti?.completionTokens,
              total_tokens: u?.totalTokens ?? ti?.totalTokens,
            },
          };
        }
        return;
      }
      case "eventError": {
        throw new ProviderRequestError(
          "longcat",
          `eventError (${e.status ?? "upstream"}): ${e.content ?? "服务出错啦"}`,
          502,
          ev.data,
        );
      }
      default:
        break; // heartbeats/unknown types ignored defensively
    }

    if (p.lastOne) return;
  }

  if (sawFinishSensitive && !contentEmitted) {
    throw new ProviderRequestError(
      "longcat",
      "finishType=sensitive with no output: the prompt/reply was blocked by the upstream content filter",
      451,
    );
  }
}
