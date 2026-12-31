/**
 * Provider: Claude web app — https://claude.ai
 * Implemented from the wire spec in research/providers/claude.md, verified
 * live 2026-12-25 against a captured Brave session (org probe, create/delete
 * conversation, streaming completion with claude-sonnet-5).
 *
 * Key facts:
 * - Auth = full claude.ai cookie jar (`sessionKey` is the credential, plus
 *   `lastActiveOrg`, `anthropic-device-id`, `routingHint`, Cloudflare cookies).
 *   Cookies are passed through verbatim — never synthesized.
 * - Org discovery: GET /api/organizations → [{uuid}]. This is also the cheap
 *   validate probe (401/403 = expired session).
 * - Chat: create a temporary conversation (client-supplied uuid), POST a single
 *   flattened `prompt` to `/completion`, consume Anthropic-shaped SSE
 *   (`thinking_delta` → reasoning, `text_delta` → content, stop on
 *   `message_stop`), then best-effort DELETE the conversation.
 * - Plain Node fetch works from this machine (verified live), though the
 *   Cloudflare edge may challenge other networks — see research §8.
 */
import { randomUUID } from "node:crypto";
import type { AuthData, BrowserPage, ChatChunk, ChatMessage, ProviderDefinition } from "../core/types.js";
import { http } from "../core/http.js";
import { serializeCookies } from "../core/cookies.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const CLAUDE_ORIGIN = "https://claude.ai";
export const CLAUDE_PARENT_SENTINEL = "00000000-0000-4000-8000-000000000000";

/** Live model catalog from `/edge-api/bootstrap/{org}/app_start` (2026-12-25). */
export const claudeModels = [
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-fable-5-2",
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-fable-5-1",
  "claude-opus-5",
  "claude-sonnet-5",
  "claude-fable-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "claude-opus-4-5-20251101",
  "claude-haiku-4-5-20251001",
  "claude-opus-4-1-20250805-claude-ai",
  "claude-3-opus-20240229",
] as const;

export const CLAUDE_DEFAULT_MODEL = "claude-sonnet-5";

// ─── helpers ─────────────────────────────────────────────────────────────────

/** Flatten OpenAI-style messages into claude.ai's single labelled prompt. */
export function buildClaudePrompt(messages: ChatMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    const text = m.content.trim();
    if (!text) continue;
    if (m.role === "system") parts.push(`[System]\n${text}`);
    else if (m.role === "assistant") parts.push(`[Assistant]\n${text}`);
    else parts.push(`[Human]\n${text}`);
  }
  parts.push("[Assistant]\n");
  return parts.join("\n\n");
}

/** Map claude.ai stop reasons onto OpenAI finish reasons (documentation/tests). */
export function mapClaudeStopReason(reason: string | undefined): "stop" | "length" | "content_filter" {
  if (reason === "max_tokens") return "length";
  if (reason === "refusal") return "content_filter";
  return "stop";
}

export function claudeDeviceId(auth: AuthData): string {
  const fromCookie = auth.cookies["anthropic-device-id"];
  if (fromCookie) return fromCookie;
  const fromMeta = typeof auth.meta?.["deviceId"] === "string" ? auth.meta["deviceId"] : "";
  return fromMeta || randomUUID();
}

/** Browser-consistent headers; explicit Cookie header includes a device id. */
export function claudeHeaders(auth: AuthData, extra: Record<string, string> = {}): Record<string, string> {
  const deviceId = claudeDeviceId(auth);
  const cookies: Record<string, string> = { ...auth.cookies };
  if (!cookies["anthropic-device-id"]) cookies["anthropic-device-id"] = deviceId;
  return {
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
    origin: CLAUDE_ORIGIN,
    referer: `${CLAUDE_ORIGIN}/new`,
    "anthropic-client-platform": "web_claude_ai",
    "anthropic-device-id": deviceId,
    cookie: serializeCookies(cookies),
    ...extra,
  };
}

const orgCache = new Map<string, string>();

/** Cache key based on sessionKey (never logged). */
function authKey(auth: AuthData): string {
  return auth.cookies["sessionKey"] ?? auth.token ?? JSON.stringify(auth.cookies).slice(0, 64);
}

export function resetClaudeOrgCache(): void {
  orgCache.clear();
}

/** GET /api/organizations → first org uuid. Throws AuthExpiredError on 401/403. */
export async function claudeOrganizations(auth: AuthData, signal?: AbortSignal): Promise<string> {
  const resp = await http(`${CLAUDE_ORIGIN}/api/organizations`, {
    auth,
    headers: claudeHeaders(auth),
    timeoutMs: 20_000,
    signal,
  });
  if (resp.status === 401 || resp.status === 403) {
    throw new AuthExpiredError("claude", `organizations HTTP ${resp.status}`);
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new ProviderRequestError("claude", `organizations HTTP ${resp.status}: ${body.slice(0, 300)}`, resp.status, body);
  }
  const orgs = (await resp.json().catch(() => null)) as Array<{ uuid?: string }> | null;
  const org = Array.isArray(orgs) ? orgs.find((o) => typeof o?.uuid === "string" && o.uuid)?.uuid ?? "" : "";
  if (!org) throw new AuthExpiredError("claude", "organizations response has no org uuid");
  orgCache.set(authKey(auth), org);
  return org;
}

/** Resolve org id from metadata/cookie first, falling back to the API. */
export async function resolveClaudeOrg(auth: AuthData, signal?: AbortSignal): Promise<string> {
  const metaOrg = typeof auth.meta?.["orgId"] === "string" ? auth.meta["orgId"] : "";
  if (metaOrg) return metaOrg;
  const cookieOrg = auth.cookies["lastActiveOrg"] ?? "";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cookieOrg)) return cookieOrg;
  const hit = orgCache.get(authKey(auth));
  if (hit) return hit;
  return claudeOrganizations(auth, signal);
}

function parseCookieHeader(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// ─── provider ────────────────────────────────────────────────────────────────

export const claudeProvider: ProviderDefinition = {
  id: "claude",
  name: "Claude (claude.ai)",
  loginUrl: `${CLAUDE_ORIGIN}/new`,
  models: claudeModels,
  defaultModel: CLAUDE_DEFAULT_MODEL,
  notes:
    "Live chat verified 2026-12-25 (plain Node fetch + full cookie jar). " +
    "Uses `Continue with Google` on claude.ai — capture the full claude.ai cookie jar (`aibridge login claude --from-chrome [port]`). " +
    "Session cookies rotate; re-capture if validate returns 401.",

  async isLoggedIn(page: BrowserPage): Promise<boolean> {
    if (!page.url().includes("claude.ai")) return false;
    try {
      const ok = await page.evaluate(() =>
        fetch("/api/organizations", { credentials: "include" })
          .then(async (r) => {
            if (!r.ok) return false;
            const j = (await r.json()) as unknown;
            return Array.isArray(j) && j.length > 0;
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
    const cookies = parseCookieHeader(raw);
    let orgId = cookies["lastActiveOrg"] ?? "";
    try {
      const found = await page.evaluate(() =>
        fetch("/api/organizations", { credentials: "include" })
          .then((r) => (r.ok ? r.json() : []))
          .then((j: Array<{ uuid?: string }>) => j?.[0]?.uuid ?? "")
          .catch(() => ""),
      );
      if (typeof found === "string" && found) orgId = found;
    } catch {
      /* resolved lazily by validate/chat */
    }
    return {
      provider: "claude",
      origin: CLAUDE_ORIGIN,
      cookies,
      meta: { orgId, deviceId: cookies["anthropic-device-id"] ?? randomUUID() },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth: AuthData): Promise<void> {
    await claudeOrganizations(auth);
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const model = opts.model || this.defaultModel;
    const thinkingMode = opts.thinking === true ? "auto" : "off";
    const signal = opts.signal;
    const deviceId = claudeDeviceId(auth);
    const reqAuth: AuthData =
      auth.cookies["anthropic-device-id"] || typeof auth.meta?.["deviceId"] === "string"
        ? auth
        : { ...auth, meta: { ...auth.meta, deviceId } };
    const org = await resolveClaudeOrg(reqAuth, signal);
    const existingConvId =
      typeof opts.conversationId === "string" && opts.conversationId.trim()
        ? opts.conversationId.trim()
        : undefined;
    const keepConversation =
      opts.keepConversation === true || (Boolean(existingConvId) && opts.keepConversation !== false);
    const emitSession = opts.keepConversation === true || Boolean(existingConvId);
    const convId = existingConvId ?? randomUUID();

    // 1) create a conversation unless reusing an existing one
    if (!existingConvId) {
      const createRes = await http(`${CLAUDE_ORIGIN}/api/organizations/${org}/chat_conversations`, {
        auth: reqAuth,
        method: "POST",
        headers: claudeHeaders(reqAuth, {
          "content-type": "application/json",
          referer: `${CLAUDE_ORIGIN}/new`,
        }),
        json: { name: "", model, uuid: convId },
        timeoutMs: 30_000,
        signal,
      });
      if (createRes.status === 401 || createRes.status === 403) {
        throw new AuthExpiredError("claude", `create conversation HTTP ${createRes.status}`);
      }
      if (!createRes.ok) {
        const body = await createRes.text().catch(() => "");
        throw new ProviderRequestError(
          "claude",
          `create conversation HTTP ${createRes.status}: ${body.slice(0, 300)}`,
          createRes.status,
          body,
        );
      }
      await createRes.text().catch(() => "");
    }

    const turnMessages = existingConvId && messages.length > 0 ? [messages[messages.length - 1]!] : messages;
    const parentMessageUuid =
      existingConvId && typeof opts.parentMessageId === "string" && opts.parentMessageId.trim()
        ? opts.parentMessageId.trim()
        : CLAUDE_PARENT_SENTINEL;
    const humanUuid = randomUUID();
    const assistantUuid = randomUUID();
    const body: Record<string, unknown> = {
      prompt: buildClaudePrompt(turnMessages),
      parent_message_uuid: parentMessageUuid,
      timezone: "UTC",
      locale: "en-US",
      model,
      effort: "medium",
      thinking_mode: thinkingMode,
      turn_message_uuids: { human_message_uuid: humanUuid, assistant_message_uuid: assistantUuid },
      attachments: [],
      files: [],
      sync_sources: [],
      rendering_mode: "messages",
    };
    if (!existingConvId) {
      body["create_conversation_params"] = {
        name: "",
        model,
        include_conversation_preferences: true,
        is_temporary: !keepConversation,
        enabled_imagine: true,
      };
    }

    let assistantMessageUuid: string | null = null;
    try {
      // 2) stream the completion
      const resp = await http(
        `${CLAUDE_ORIGIN}/api/organizations/${org}/chat_conversations/${convId}/completion`,
        {
          auth: reqAuth,
          method: "POST",
          headers: claudeHeaders(reqAuth, {
            accept: "text/event-stream",
            "content-type": "application/json",
            referer: `${CLAUDE_ORIGIN}/chat/${convId}`,
          }),
          json: body,
          timeoutMs: 300_000,
          signal,
        },
      );
      if (resp.status === 401 || resp.status === 403) {
        throw new AuthExpiredError("claude", `completion HTTP ${resp.status}`);
      }
      if (resp.status === 429) {
        const text = await resp.text().catch(() => "");
        throw new ProviderRequestError("claude", `rate limited (429): ${text.slice(0, 200)}`, 429, text);
      }
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new ProviderRequestError(
          "claude",
          `completion HTTP ${resp.status}: ${text.slice(0, 400)}`,
          resp.status,
          text,
        );
      }
      if (!resp.body) throw new ProviderRequestError("claude", "completion returned an empty body");

      for await (const ev of sseEvents(resp, signal)) {
        const raw = ev.data.trim();
        if (!raw || raw === "[DONE]") continue;
        let j: Record<string, unknown>;
        try {
          j = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue;
        }
        const type = typeof j["type"] === "string" ? (j["type"] as string) : ev.event;
        if (type === "message_start") {
          const msg = (j["message"] ?? {}) as Record<string, unknown>;
          if (typeof msg["uuid"] === "string" && msg["uuid"]) {
            assistantMessageUuid = msg["uuid"];
          }
        } else if (type === "content_block_delta") {
          const delta = (j["delta"] ?? {}) as Record<string, unknown>;
          const dtype = delta["type"];
          if (dtype === "thinking_delta" && typeof delta["thinking"] === "string" && delta["thinking"]) {
            yield { reasoning: delta["thinking"] };
          } else if (dtype === "text_delta" && typeof delta["text"] === "string" && delta["text"]) {
            yield { content: delta["text"] };
          }
        } else if (type === "message_delta") {
          // stop_reason is recorded upstream; gateway synthesizes finish_reason.
        } else if (type === "message_limit") {
          // quota telemetry, non-terminal (research §7.1)
        } else if (type === "error") {
          const err = (j["error"] ?? {}) as Record<string, unknown>;
          const msg =
            (typeof err["message"] === "string" && err["message"]) ||
            (typeof j["message"] === "string" && j["message"]) ||
            raw.slice(0, 300);
          throw new ProviderRequestError("claude", `stream error: ${msg}`);
        } else if (type === "message_stop") {
          break;
        }
        // content_block_start / content_block_stop / ping /
        // conversation_ready / unknown events are safely ignored.
      }
      if (emitSession) {
        yield {
          content: "",
          session: {
            conversationId: convId,
            ...(assistantMessageUuid ? { parentMessageId: assistantMessageUuid } : {}),
          },
        };
      }
    } finally {
      // 3) hide the temporary conversation (best effort) unless keeping it
      if (!keepConversation) {
        try {
          const delRes = await http(`${CLAUDE_ORIGIN}/api/organizations/${org}/chat_conversations/${convId}`, {
            auth: reqAuth,
            method: "DELETE",
            headers: claudeHeaders(reqAuth),
            timeoutMs: 15_000,
          });
          await delRes.text().catch(() => "");
        } catch {
          /* cleanup must never mask the chat result */
        }
      }
    }
  },
};
