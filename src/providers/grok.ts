/**
 * Provider: Grok web app — https://grok.com (login via accounts.x.ai, Google SSO ok)
 * Implemented from the wire spec in research/providers/grok.md
 * (code-verified against chenyme/grok2api + anojndr/grok.com-to-openai — facts only).
 *
 * Key facts:
 * - Auth: `sso` cookie (+ `sso-rw`, Cloudflare `cf_clearance`) — httpOnly, captured
 *   via the login-flow jar merge. `x-userid` (uuid) comes from /api/auth/session.
 * - Validate: GET /api/auth/session → status "authenticated" | "unauthenticated" |
 *   "blocked" (cheap, no statsig header needed).
 * - Chat (Oct 2026): mgw WebSocket gateway `wss://grok.com/ws/mgw/?uid=<uuid>` —
 *   session.create → (session.created + conversation.attached) →
 *   conversation.item.create + response.create → event pump. NO x-statsig-id on WSS
 *   (that signer is REST-only), which is why we ride the WSS transport.
 * - Event channels: response.chunk text channels — REASONING/ANALYSIS substrings ⇒
 *   reasoning; ASSISTANT_RESPONSE/empty ⇒ content; anything else is UI chrome.
 * - v1: stateless fresh session per request, history folded into one prompt.
 */
import type { AuthData, ChatChunk, ChatMessage, ProviderDefinition } from "../core/types.js";
import { http, DEFAULT_UA } from "../core/http.js";
import { serializeCookies } from "../core/cookies.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const GROK_ORIGIN = "https://grok.com";
export const GROK_WS_URL = "wss://grok.com/ws/mgw/";

export const grokModels = ["grok-chat-fast", "grok-chat-auto", "grok-chat-expert", "grok-chat-heavy"] as const;

/** session.x_grok blob per research §4.3 (temporary by default; persistent or resumed when requested). */
export function grokXGrokBlob(opts?: {
  keepConversation?: boolean;
  resumeConversationId?: string;
}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    protocol_capabilities: ["conversation_attached", "custom_methods_v1"],
    use_chunk: true,
    enable_side_by_side: true,
    force_side_by_side: false,
    enable_image_generation: true,
    image_generation_count: 2,
    disable_text_follow_ups: false,
    disable_artifact: true,
    force_concise: false,
  };
  if (opts?.resumeConversationId) {
    return {
      ...base,
      conversation_id: opts.resumeConversationId,
      load_existing: true,
      needs_history: false,
    };
  }
  if (opts?.keepConversation) {
    return {
      ...base,
      keep_context: true,
      is_temporary: false,
      disable_memory: true,
    };
  }
  return {
    ...base,
    keep_context: false,
    is_temporary: true,
    disable_memory: true,
  };
}

/** Uppercase + substring channel classification (research §5). */
export function classifyChannel(channel: string | undefined): "reasoning" | "content" | "skip" {
  const c = (channel ?? "").toUpperCase();
  if (c.includes("REASONING") || c.includes("ANALYSIS")) return "reasoning";
  if (c === "" || c.includes("ASSISTANT_RESPONSE")) return "content";
  return "skip";
}

/** Strip legacy inline render tokens that still leak into text chunks. */
export function stripGrokRenderTokens(s: string): string {
  return s.replace(/<grok:render[\s\S]*?<\/grok:render>/g, "");
}

/** Fold messages into a single prompt (stateless v1, like the gemini adapter). */
export function buildGrokPrompt(messages: ChatMessage[]): string {
  const sys = messages.filter((m) => m.role === "system").map((m) => m.content.trim());
  const convo = messages.filter((m) => m.role !== "system");
  if (!sys.length && convo.length === 1) return convo[0]?.content ?? "";
  const parts: string[] = [];
  if (sys.length) parts.push(`[System instructions]\n${sys.join("\n\n")}`);
  if (convo.length > 1) {
    parts.push(
      "[Conversation so far]\n" +
        convo.map((m) => (m.role === "user" ? "User: " : "Assistant: ") + m.content.trim()).join("\n\n"),
    );
    parts.push("Respond to the latest user message above.");
  } else {
    parts.push(convo[0]?.content ?? "");
  }
  return parts.join("\n\n");
}

// ─── session probe (validate + uid resolution) ───────────────────────────────

export interface GrokSession {
  status: string;
  uid: string;
  email?: string;
}

/** GET /api/auth/session — cheap NextAuth probe, no statsig needed (research §3). */
export async function grokSession(auth: AuthData, signal?: AbortSignal): Promise<GrokSession> {
  const resp = await http(`${GROK_ORIGIN}/api/auth/session`, {
    auth,
    headers: { accept: "*/*" },
    timeoutMs: 20_000,
    signal,
  });
  if (resp.status === 403) {
    const body = await resp.text().catch(() => "");
    if (body.includes("anti-bot") || body.includes('"code":7') || body.includes("Cloudflare")) {
      throw new ProviderRequestError(
        "grok",
        "403 anti-bot — Cloudflare clearance/statsig rejected; re-run `aibridge login grok --from-chrome [port]` (or `--cookie`) from the same network to refresh the jar",
        403,
        body.slice(0, 300),
      );
    }
    throw new ProviderRequestError("grok", `session probe HTTP 403: ${body.slice(0, 200)}`, 403);
  }
  if (resp.status === 401) throw new AuthExpiredError("grok", "session probe HTTP 401");
  if (!resp.ok) throw new ProviderRequestError("grok", `session probe HTTP ${resp.status}`, resp.status);
  const j = (await resp.json().catch(() => ({}))) as {
    status?: string;
    session?: { userId?: string; xUserId?: string; email?: string };
    user?: { id?: string; userId?: string; sub?: string; email?: string };
  };
  return {
    status: j.status ?? "unauthenticated",
    // Live 2026-12-26 response: { status, session: { userId: <uuid>, xUserId: "@handle", ... } };
    // older captures also exposed user.userId / user.sub.
    uid: j.session?.userId ?? j.user?.userId ?? j.user?.sub ?? j.user?.id ?? "",
    email: j.session?.email ?? j.user?.email,
  };
}

// ─── ws event plumbing ───────────────────────────────────────────────────────

/**
 * Minimal socket surface used by the pump (satisfied by both the `ws` package —
 * which we need live because native WebSocket cannot set cookie headers — and
 * by test fakes; msw's ws interception only covers globalThis.WebSocket, so it
 * cannot see the `ws` package transport).
 */
export interface GrokSocket {
  addEventListener(type: "open" | "message" | "close" | "error", listener: (ev: unknown) => void): void;
  removeEventListener(type: "open" | "message" | "close" | "error", listener: (ev: unknown) => void): void;
  send(data: string): void;
  close(): void;
}

export type GrokSocketFactory = (url: string, headers: Record<string, string>) => GrokSocket | Promise<GrokSocket>;

let socketFactory: GrokSocketFactory | null = null;

/** Tests inject their fake gateway here; pass null to restore the live transport. */
export function setGrokSocketFactory(factory: GrokSocketFactory | null): void {
  socketFactory = factory;
}

/** Production transport: the `ws` package (headers: cookie, origin, UA). */
export const defaultGrokSocketFactory: GrokSocketFactory = async (url, headers) => {
  const { WebSocket } = await import("ws");
  return new WebSocket(url, { headers, handshakeTimeout: 20_000 }) as unknown as GrokSocket;
};

interface GwEvent {
  session_id?: string;
  event?: {
    type?: string;
    event_id?: string;
    delta?: string;
    text?: string;
    conversation?: { id?: string };
    chunk?: { text?: { text?: string; channel?: string }; render_citation?: { url?: string; title?: string } };
    response?: { id?: string; status?: string; usage?: Record<string, unknown> };
    result?: { url?: string; title?: string };
    error?: { code?: number | string; message?: string };
    output?: { stream_error?: string };
  };
}

function mapUsage(u: Record<string, unknown>): ChatChunk["usage"] {
  const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
  return {
    prompt_tokens: num(u.input_tokens) ?? num(u.prompt_tokens),
    completion_tokens: num(u.output_tokens) ?? num(u.completion_tokens),
    total_tokens: num(u.total_tokens),
  };
}

// ─── provider ────────────────────────────────────────────────────────────────

/** Format Grok `stream_error` payloads (string or structured object) cleanly. */
export function formatGrokStreamError(se: unknown): { message: string; status?: number } {
  let msg = "unknown";
  if (typeof se === "string") {
    msg = se;
  } else if (se && typeof se === "object") {
    const obj = se as Record<string, unknown>;
    const code = typeof obj.code === "string" || typeof obj.code === "number" ? String(obj.code) : "";
    const rawMsg =
      typeof obj.message === "string"
        ? obj.message
        : typeof obj.error === "string"
          ? obj.error
          : typeof obj.detail === "string"
            ? obj.detail
            : typeof obj.reason === "string"
              ? obj.reason
              : "";
    if (rawMsg) msg = code ? `${code}: ${rawMsg}` : rawMsg;
    else {
      try {
        msg = JSON.stringify(se);
      } catch {
        msg = String(se);
      }
    }
  } else if (se !== undefined && se !== null) {
    msg = String(se);
  }
  const status = /usage limit|usage quota|rate limit|too many requests|quota exceeded/i.test(msg) ? 429 : undefined;
  return { message: msg, status };
}

export const grokProvider: ProviderDefinition = {
  id: "grok",
  name: "Grok (grok.com)",
  loginUrl: "https://grok.com/",
  models: grokModels,
  defaultModel: "grok-chat-fast",
  notes:
    "Live chat verified 2026-12-26 via `--from-chrome` (WSS mgw gateway, pong through the stream translator). " +
    "Sign in at grok.com (offers Continue with Google) — `aibridge login grok --from-chrome [port]` captures the sso/sso-rw/cf_clearance cookie jar. The cookies are IP/UA-bound; the uid resolves from /api/auth/session session.userId.",

  async isLoggedIn(page) {
    const url = page.url();
    if (!url.includes("grok.com")) return false;
    try {
      const ok = await page.evaluate(() =>
        fetch("/api/auth/session", { credentials: "include" })
          .then((r) => r.json())
          .then((j: { status?: string }) => j?.status === "authenticated")
          .catch(() => false),
      );
      return ok === true;
    } catch {
      return false;
    }
  },

  async capture(page) {
    const rawCookie = (await page.evaluate(() => document.cookie)) ?? "";
    const cookies: Record<string, string> = {};
    for (const part of rawCookie.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) cookies[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    let uid = "";
    try {
      const sess = await page.evaluate(() =>
        fetch("/api/auth/session", { credentials: "include" })
          .then((r) => r.json())
          .then((j: { session?: { userId?: string }; user?: { id?: string; userId?: string; sub?: string } }) =>
            j?.session?.userId ?? j?.user?.userId ?? j?.user?.sub ?? j?.user?.id ?? "",
          )
          .catch(() => ""),
      );
      uid = typeof sess === "string" ? sess : "";
    } catch {
      /* resolved later in chat() */
    }
    if (!uid) uid = cookies["x-userid"] ?? "";
    return {
      provider: "grok",
      origin: GROK_ORIGIN,
      cookies,
      meta: { uid },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth) {
    const s = await grokSession(auth);
    if (s.status === "authenticated") return;
    if (s.status === "blocked") throw new ProviderRequestError("grok", "account blocked (status=blocked)");
    throw new AuthExpiredError("grok", `session status=${s.status}`);
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const model = opts.model || this.defaultModel;
    const sessionModel = model.replace(/^grok-chat-/, "") || "fast";
    let uid = String(auth.meta?.uid ?? "");
    if (!uid) uid = (await grokSession(auth, opts.signal)).uid;
    if (!uid) throw new ProviderRequestError("grok", "no user id resolved from /api/auth/session");
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }

    const cookieHeader = `${serializeCookies(auth.cookies)}; x-userid=${encodeURIComponent(uid)}`;
    const ws = await (socketFactory ?? defaultGrokSocketFactory)(
      `${GROK_WS_URL}?uid=${encodeURIComponent(uid)}`,
      {
        cookie: cookieHeader,
        origin: GROK_ORIGIN,
        "user-agent": auth.headers?.["user-agent"] ?? DEFAULT_UA,
        "accept-language": "en-US,en;q=0.9",
        "cache-control": "no-cache",
        pragma: "no-cache",
      },
    );
    if (opts.signal?.aborted) {
      try {
        ws.close();
      } catch {
        /* noop */
      }
      throw opts.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }

    const send = (obj: unknown): void => {
      ws.send(JSON.stringify(obj));
    };

    // ── event pump ──
    const pending: GwEvent[] = [];
    let notify: (() => void) | null = null;
    let closed: { err?: Error } | null = null;
    const wake = (): void => {
      const n = notify;
      notify = null;
      n?.();
    };
    ws.addEventListener("message", (ev) => {
      try {
        pending.push(JSON.parse(String((ev as { data?: unknown }).data)) as GwEvent);
      } catch {
        /* non-JSON frame */
      }
      wake();
    });
    ws.addEventListener("close", () => {
      closed ??= {};
      wake();
    });
    ws.addEventListener("error", (e) => {
      closed ??= {
        err: new ProviderRequestError("grok", `ws error: ${String((e as unknown as { message?: string }).message ?? "unknown")}`),
      };
      wake();
    });

    const nextEvent = (timeoutMs: number): Promise<GwEvent> =>
      new Promise<GwEvent>((resolve, reject) => {
        if (pending.length) return resolve(pending.shift()!);
        if (closed) return closed.err ? reject(closed.err) : resolve({ event: { type: "__closed" } });
        const t = setTimeout(() => {
          notify = null;
          reject(new ProviderRequestError("grok", `ws receive timeout (${timeoutMs}ms without a gateway event)`));
        }, timeoutMs);
        notify = () => {
          clearTimeout(t);
          if (pending.length) resolve(pending.shift()!);
          else if (closed) closed.err ? reject(closed.err) : resolve({ event: { type: "__closed" } });
        };
      });

    const opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (e) =>
        reject(
          new ProviderRequestError(
            "grok",
            `ws handshake failed: ${String((e as unknown as { message?: string }).message ?? "error")}`,
          ),
        ),
      );
    });

    const heartbeat = setInterval(() => {
      try {
        send({ event: { type: "ping", event_id: `evt_hb_${Date.now()}` } });
      } catch {
        /* closing */
      }
    }, 20_000);
    const onAbort = (): void => {
      try {
        ws.close();
      } catch {
        /* noop */
      }
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await opened;
      const existingConvId =
        typeof opts.conversationId === "string" && opts.conversationId.trim()
          ? opts.conversationId.trim()
          : undefined;
      const keepConversation =
        opts.keepConversation === true || (Boolean(existingConvId) && opts.keepConversation !== false);
      const emitSession = opts.keepConversation === true || Boolean(existingConvId);
      const parentResponseId =
        existingConvId && typeof opts.parentMessageId === "string" && opts.parentMessageId.trim()
          ? opts.parentMessageId.trim()
          : undefined;
      const turnMessages = existingConvId && messages.length > 0 ? [messages[messages.length - 1]!] : messages;

      // 1) session.create
      send({
        ...(existingConvId ? { session_id: existingConvId } : {}),
        event: {
          type: "session.create",
          event_id: `evt_init_${crypto.randomUUID()}`,
          session: {
            model: sessionModel,
            x_grok: grokXGrokBlob({
              keepConversation,
              resumeConversationId: existingConvId,
            }),
          },
        },
      });
      // 2) wait for session.created (+ conversation.attached)
      let sid = "";
      let convId = existingConvId ?? "";
      let attached = false;
      while (!sid || !attached) {
        const ev = await nextEvent(30_000);
        const type = ev.event?.type ?? "";
        if (type === "session.created") sid = ev.session_id ?? sid;
        else if (type === "conversation.attached") {
          attached = true;
          convId = ev.event?.conversation?.id ?? convId;
        } else if (type === "error") {
          const e = ev.event?.error;
          throw new ProviderRequestError("grok", `session error ${e?.code ?? ""}: ${e?.message ?? "unknown"}`);
        } else if (type === "__closed") {
          throw new ProviderRequestError("grok", "gateway closed during session setup");
        }
      }
      if (!convId) convId = sid;

      // 3) the turn
      send({
        session_id: sid,
        event: {
          type: "conversation.item.create",
          event_id: `evt_msg_${Date.now()}`,
          ...(parentResponseId ? { parent_response_id: parentResponseId } : {}),
          item: {
            type: "message",
            role: "user",
            x_grok: { client_message_id: crypto.randomUUID(), input_chunks: [{ text: { text: buildGrokPrompt(turnMessages) } }] },
          },
        },
      });
      send({ session_id: sid, event: { type: "response.create", event_id: `evt_resp_${Date.now()}` } });

      // 4) pump the response events
      // When resuming an existing conversation, mgw replays the prior turn's
      // chunks + response.done on reconnect; wait for response.created with a
      // new response id before emitting content or closing on response.done.
      let acceptStream = !existingConvId;
      let lastResponseId = "";
      let streamed = false;
      for (;;) {
        const ev = await nextEvent(150_000);
        const type = ev.event?.type ?? "";
        if (type === "response.created") {
          const rid = ev.event?.response?.id ?? "";
          if (!parentResponseId || rid !== parentResponseId) {
            acceptStream = true;
            if (rid) lastResponseId = rid;
          }
          continue;
        }
        if (type === "error") {
          const e = ev.event?.error;
          const msg = e?.message ?? "unknown";
          if (/usage limit|usage quota/i.test(msg)) {
            throw new ProviderRequestError("grok", `tier quota exhausted: ${msg}`, 429);
          }
          throw new ProviderRequestError("grok", `stream error ${e?.code ?? ""}: ${msg}`);
        } else if (type === "session.ended") {
          if (!streamed) throw new ProviderRequestError("grok", "session.ended before completion");
          if (emitSession && convId) {
            yield {
              content: "",
              session: {
                conversationId: convId,
                ...(lastResponseId ? { parentMessageId: lastResponseId } : {}),
              },
            };
          }
          break;
        } else if (type === "__closed") {
          if (!streamed) throw new ProviderRequestError("grok", "gateway closed before completion");
          if (emitSession && convId) {
            yield {
              content: "",
              session: {
                conversationId: convId,
                ...(lastResponseId ? { parentMessageId: lastResponseId } : {}),
              },
            };
          }
          break;
        }
        if (!acceptStream) continue;

        if (type === "response.chunk") {
          const t = ev.event?.chunk?.text;
          if (t?.text) {
            const cls = classifyChannel(t.channel);
            const clean = stripGrokRenderTokens(t.text);
            if (clean && cls !== "skip") {
              if (cls === "reasoning") yield { reasoning: clean };
              else {
                yield { content: clean };
                streamed = true;
              }
            }
          }
          const cit = ev.event?.chunk?.render_citation;
          if (cit?.url) yield { citations: [{ url: cit.url, title: cit.title ?? cit.url }] };
        } else if (type === "response.search.result") {
          const r = ev.event?.result;
          if (r?.url) yield { citations: [{ url: r.url, title: r.title ?? r.url }] };
        } else if (type === "response.output_text.delta") {
          if (!streamed && ev.event?.delta) {
            yield { content: ev.event.delta };
            streamed = true;
          }
        } else if (type === "response.output_text.done") {
          if (!streamed && ev.event?.text) {
            yield { content: ev.event.text };
            streamed = true;
          }
        } else if (type === "response.done") {
          const resp = ev.event?.response;
          const rid = resp?.id ?? lastResponseId;
          if (parentResponseId && rid === parentResponseId) continue;
          if (rid) lastResponseId = rid;
          if (resp?.usage) yield { usage: mapUsage(resp.usage) };
          if (resp?.status && resp.status !== "completed") {
            throw new ProviderRequestError("grok", `response.done status=${resp.status}`);
          }
          if (emitSession && convId) {
            yield {
              content: "",
              session: {
                conversationId: convId,
                ...(lastResponseId ? { parentMessageId: lastResponseId } : {}),
              },
            };
          }
          break;
        } else if (type === "response.grok.output") {
          const se = ev.event?.output?.stream_error;
          if (se) {
            const formatted = formatGrokStreamError(se);
            throw new ProviderRequestError(
              "grok",
              `stream error: ${formatted.message}`,
              formatted.status,
            );
          }
        }
      }
    } finally {
      clearInterval(heartbeat);
      opts.signal?.removeEventListener("abort", onAbort);
      try {
        ws.close();
      } catch {
        /* noop */
      }
    }
  },
};
