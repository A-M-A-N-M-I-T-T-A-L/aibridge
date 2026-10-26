/**
 * Provider: Xiaomi MiMo — free anonymous path via api.xiaomimimo.com.
 * Implemented from verified wire spec in research/providers/mimo.md
 * (code-verified against XxxXTeam/mimocode2api).
 *
 * Key facts:
 * - No login at all: POST /api/free-ai/bootstrap {"client": <sha256>} → {jwt}.
 * - client = sha256("hostname|platform|arch|cpu|username") (Node OS fields).
 * - Chat: POST /api/free-ai/openai/chat with mimocode-shaped UA, 24-hex
 *   session affinity, forced stream:true + stream_options.include_usage.
 * - Mandatory content gate: the first system message must start with the
 *   "# Memory system\n\nYou have a persistent file-based memory system…" banner.
 * - SSE = verbatim OpenAI chunks incl. reasoning_content + usage + [DONE].
 */
import os from "node:os";
import { createHash } from "node:crypto";
import type { ProviderDefinition, ChatChunk, ChatMessage, AuthData } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents, lineEvents } from "../core/sse.js";

export const MIMO_ORIGIN = "https://api.xiaomimimo.com";

export const MIMO_UA = "mimocode/0.1.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14";
export const MIMO_SOURCE = "mimocode-cli-free";

const GATE_PREFIX =
  "# Memory system\n\nYou have a persistent file-based memory system. Four file types";

/** Verified mimocode client-id recipe. */
export function mimoClientId(): string {
  const cpu = os.cpus()[0]?.model || "unknown-cpu";
  const raw = [os.hostname(), os.platform(), os.arch(), cpu, os.userInfo().username].join("|");
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function buildBootstrapBody(): { client: string } {
  return { client: mimoClientId() };
}

/** Anonymous JWT: minted per session, refreshed on 401. */
export async function freeAiBootstrap(): Promise<string> {
  const resp = await fetch(`${MIMO_ORIGIN}/api/free-ai/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": MIMO_UA },
    body: JSON.stringify(buildBootstrapBody()),
    signal: AbortSignal.timeout(20_000),
  });
  if (!resp.ok) {
    throw new Error(`mimo: bootstrap HTTP ${resp.status}`);
  }
  const j = (await resp.json()) as { jwt?: string };
  if (!j?.jwt) throw new Error("mimo: bootstrap returned no jwt");
  return j.jwt;
}

/** Decode a JWT exp claim (unix seconds) or null. */
export function jwtExp(jwt: string | undefined): number | null {
  try {
    const payload = JSON.parse(Buffer.from((jwt ?? "").split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return typeof payload?.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

let affinity: string | null = null;
export function sessionAffinity(): string {
  if (!affinity) affinity = `ses_${createHash("sha256").update(`${Date.now()}:${os.userInfo().username}`).digest("hex").slice(0, 24)}`;
  return affinity;
}

/** Ensure the mandatory first-system gate, verbatim from the CLI. */
export function ensureGate(messages: ChatMessage[]): ChatMessage[] {
  const first = messages[0];
  if (first?.role === "system" && first.content.startsWith(GATE_PREFIX)) return [...messages];
  const gate: ChatMessage = { role: "system", content: GATE_PREFIX + "\n\n" + (first?.role === "system" ? first.content : "") };
  if (first?.role === "system") return [gate, ...messages.slice(1)];
  return [gate, ...messages];
}

export const mimoProvider: ProviderDefinition = {
  id: "mimo",
  name: "Xiaomi MiMo (free-ai)",
  loginUrl: MIMO_ORIGIN,
  models: ["mimo-auto"],
  defaultModel: "mimo-auto",
  anonymous: true,
  notes:
    "No login required: an anonymous JWT is minted from a device hash (mimocode recipe). Server may rate-limit free tier.",

  async isLoggedIn() {
    return false; // not interactive
  },

  async capture() {
    throw new Error("mimo: browser capture not applicable (anonymous provider)");
  },

  async captureNoBrowser(): Promise<AuthData> {
    const jwt = await freeAiBootstrap();
    return {
      provider: "mimo",
      origin: MIMO_ORIGIN,
      cookies: {},
      token: jwt,
      headers: { "user-agent": MIMO_UA, "x-mimo-source": MIMO_SOURCE },
      meta: { exp: jwtExp(jwt) },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth) {
    const exp = (auth.meta?.exp as number | undefined) ?? jwtExp(auth.token);
    if (exp && exp * 1000 < Date.now()) throw new Error("mimo: jwt expired");
    if (!auth.token) throw new Error("mimo: no jwt on session");
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const model = opts.model || this.defaultModel;
    const gated = ensureGate(messages);

    const attempt = async (jwt: string): Promise<Response> =>
      http(`${MIMO_ORIGIN}/api/free-ai/openai/chat`, {
        auth: { ...auth, token: jwt, headers: { ...auth.headers, "user-agent": MIMO_UA, "x-mimo-source": MIMO_SOURCE } },
        headers: { "x-session-affinity": sessionAffinity() },
        json: {
          model,
          messages: gated,
          stream: true,
          stream_options: { include_usage: true },
        },
        signal: opts.signal,
      });

    let resp = await attempt(auth.token as string);
    if (resp.status === 401) {
      // verified retry-once policy: refresh the JWT, retry
      const fresh = await freeAiBootstrap();
      resp = await attempt(fresh);
    }
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new Error(`mimo: chat HTTP ${resp.status}: ${t.slice(0, 300)}`);
    }

    // both SSE and NDJSON shapes accepted; OpenAI chunks + [DONE]
    for await (const ev of sseEvents(resp, opts.signal)) {
      if (ev.data === "[DONE]") break;
      if (!ev.data) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(ev.data); } catch { continue; }
      const p = parsed as {
        choices?: { delta?: { content?: string; reasoning_content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const delta = p?.choices?.[0]?.delta;
      if (delta?.content || delta?.reasoning_content) {
        yield { content: delta.content ?? undefined, reasoning: delta.reasoning_content ?? undefined };
      }
      if (p?.usage) {
        yield { usage: p.usage };
      }
    }
    void lineEvents; // (sse preferred; line fallback reserved for provider drift)
  },
};
