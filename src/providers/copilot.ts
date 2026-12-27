/**
 * Provider: GitHub Copilot Chat — api.githubcopilot.com
 * Implemented from the wire spec in research/providers/copilot.md
 * (community-documented device flow + internal token exchange, 2026-10-29).
 *
 * Key facts:
 * - NO browser login and NO Google SSO: auth is GitHub's OAuth device flow
 *   (client_id Iv1.b507a08c87ecfe98). `anonymous: true` + `captureNoBrowser`
 *   runs the whole flow in the terminal: print the user code, poll until
 *   authorized, then exchange the GitHub OAuth token for a ~30-min Copilot
 *   API token.
 * - The chat/API bearer is the SHORT-LIVED Copilot token (not the GitHub
 *   token): GET /copilot_internal/v2/token with Editor headers + the
 *   `Copilot-Integration-Id: vscode-chat` (required — omitting yields a token
 *   that 400s on some models). On 401/age the token is re-exchanged from the
 *   long-lived GitHub token stored in meta.
 * - POST /chat/completions is OpenAI-compatible SSE. Newer models REJECT
 *   legacy `max_tokens` → aibridge sends `max_completion_tokens` instead.
 *   Known upstream quirks: /chat/completions rejects function-tools +
 *   reasoning_effort combined (we never send tools).
 */
import type { AuthData, ChatChunk, ChatMessage, ProviderDefinition } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const COPILOT_ORIGIN = "https://api.githubcopilot.com";
export const GITHUB_ORIGIN = "https://github.com";
export const COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";

/** Live-resolve the version when pinned upstream gets stale (§2 of the spec). */
export const COPILOT_EDITOR_VERSION = "vscode/1.107.0";
export const COPILOT_PLUGIN_VERSION = "copilot-chat/0.1";
export const COPILOT_UA = "GitHubCopilotChat/0.1";

const GITHUB_DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

// ─── device flow primitives (research §1) ─────────────────────────────────────

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  interval: number;
  expires_in: number;
}

export async function requestDeviceCode(clientId = COPILOT_CLIENT_ID, signal?: AbortSignal): Promise<DeviceCodeResponse> {
  const resp = await http(`${GITHUB_ORIGIN}/login/device/code`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": COPILOT_UA },
    body: new URLSearchParams({ client_id: clientId }).toString(),
    signal,
    timeoutMs: 30_000,
  });
  if (!resp.ok) throw new ProviderRequestError("copilot", `device code HTTP ${resp.status}`, resp.status);
  const j = (await resp.json().catch(() => ({}))) as Partial<DeviceCodeResponse> & { error?: string; error_description?: string };
  if (!j.device_code || !j.user_code || !j.verification_uri) {
    throw new ProviderRequestError("copilot", `device code rejected: ${j.error ?? "no codes"}`, resp.status);
  }
  return { device_code: j.device_code, user_code: j.user_code, verification_uri: j.verification_uri, interval: j.interval ?? 5, expires_in: j.expires_in ?? 900 };
}

export interface GithubTokenLot {
  access_token: string;
  token_type: string;
  scope?: string;
}

export interface PollDeviceOptions {
  /** Abort with an error after N polls (0 = until expiry). */
  maxPolls?: number;
  /** Injectable delay for tests (default sleep helper). */
  sleepFn?: (ms: number) => Promise<void>;
  /** Optional abort signal to stop polling promptly. */
  signal?: AbortSignal;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function sleepWithSignal(
  ms: number,
  sleepFn: ((ms: number) => Promise<void>) | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) {
    return sleepFn ? sleepFn(ms) : new Promise<void>((r) => setTimeout(r, ms));
  }
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    if (sleepFn) {
      sleepFn(ms).then(
        () => done(resolve),
        (err) => done(() => reject(err)),
      );
    } else {
      timer = setTimeout(() => done(resolve), ms);
    }
  });
}

export async function pollDeviceToken(
  device: DeviceCodeResponse,
  opts: PollDeviceOptions = {},
): Promise<GithubTokenLot> {
  let interval = Math.max(device.interval, 1);
  const maxPolls = opts.maxPolls ?? Math.ceil(device.expires_in / interval);
  for (let n = 0; n < maxPolls; n++) {
    if (opts.signal?.aborted) throw abortError(opts.signal);
    const resp = await http(`${GITHUB_ORIGIN}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": COPILOT_UA },
      json: { client_id: COPILOT_CLIENT_ID, device_code: device.device_code, grant_type: GITHUB_DEVICE_GRANT },
      signal: opts.signal,
      timeoutMs: 30_000,
    });
    if (!resp.ok) throw new ProviderRequestError("copilot", `auth poll HTTP ${resp.status}`, resp.status);
    const j = (await resp.json().catch(() => ({}))) as Partial<GithubTokenLot> & { error?: string; error_description?: string };
    if (j.access_token) return j as GithubTokenLot;
    if (j.error === "authorization_pending") {
      await sleepWithSignal(interval * 1000, opts.sleepFn, opts.signal);
      continue;
    }
    if (j.error === "slow_down") {
      interval += 5; // RFC 8628 §3.5
      await sleepWithSignal(interval * 1000, opts.sleepFn, opts.signal);
      continue;
    }
    if (j.error === "expired_token") throw new AuthExpiredError("copilot", "device code expired before authorization");
    throw new ProviderRequestError("copilot", `device flow error: ${j.error ?? "unknown"} (${j.error_description ?? ""})`);
  }
  throw new AuthExpiredError("copilot", "device authorization window elapsed — re-run `aibridge login copilot`");
}

// ─── token exchange (research §2) ─────────────────────────────────────────────

export interface CopilotTokenLot {
  token: string;
  expires_at: number;
  refresh_in_seconds: number;
  endpoints: { api: string } | null;
  tracking_id?: string;
}

export function copilotExchangeHeaders(): Record<string, string> {
  return {
    accept: "application/json",
    "user-agent": COPILOT_UA,
    "copilot-integration-id": "vscode-chat",
    "editor-version": COPILOT_EDITOR_VERSION,
    "editor-plugin-version": COPILOT_PLUGIN_VERSION,
  };
}

export async function exchangeCopilotToken(githubToken: string, signal?: AbortSignal): Promise<CopilotTokenLot> {
  const resp = await http("https://api.github.com/copilot_internal/v2/token", {
    headers: { ...copilotExchangeHeaders(), authorization: `Bearer ${githubToken}` },
    signal,
    timeoutMs: 30_000,
  });
  if (resp.status === 401 || resp.status === 403) {
    throw new AuthExpiredError("copilot", `GitHub token rejected by copilot_internal (HTTP ${resp.status}) — re-run \`aibridge login copilot\``);
  }
  if (!resp.ok) throw new ProviderRequestError("copilot", `token exchange HTTP ${resp.status}`, resp.status);
  const j = (await resp.json().catch(() => ({}))) as Partial<CopilotTokenLot>;
  if (!j.token) throw new ProviderRequestError("copilot", "token exchange returned no token");
  return {
    token: j.token,
    expires_at: j.expires_at ?? Math.floor(Date.now() / 1000) + 1200,
    refresh_in_seconds: j.refresh_in_seconds ?? 1200,
    endpoints: j.endpoints ?? { api: COPILOT_ORIGIN },
  };
}

// ─── auth plumbing ────────────────────────────────────────────────────────────

const REFRESH_MARGIN_S = 300; // refresh 5 min before expiry

export function copilotApiBase(auth: AuthData): string {
  const api = auth.meta?.copilotApi;
  return typeof api === "string" && api.startsWith("https://") ? api.replace(/\/$/, "") : COPILOT_ORIGIN;
}

export function copilotRefreshNeeded(auth: AuthData): boolean {
  const expiresAt = auth.meta?.copilotExpiresAt;
  if (!auth.token) return true;
  return typeof expiresAt !== "number" || expiresAt - REFRESH_MARGIN_S <= Date.now() / 1000;
}

export async function ensureCopilotToken(auth: AuthData, signal?: AbortSignal): Promise<string> {
  if (!copilotRefreshNeeded(auth)) return auth.token!;
  return refreshCopilotToken(auth, signal);
}

export async function refreshCopilotToken(auth: AuthData, signal?: AbortSignal): Promise<string> {
  const githubToken = auth.meta?.githubToken;
  if (typeof githubToken !== "string" || !githubToken.length) {
    throw new AuthExpiredError("copilot", "no GitHub token in session meta — re-run `aibridge login copilot`");
  }
  const lot = await exchangeCopilotToken(githubToken, signal);
  auth.token = lot.token;
  auth.meta = { ...auth.meta, copilotExpiresAt: lot.expires_at, copilotApi: lot.endpoints?.api ?? COPILOT_ORIGIN };
  return lot.token;
}

export function buildCopilotHeaders(auth: AuthData): Record<string, string> {
  return {
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": COPILOT_UA,
    "copilot-integration-id": "vscode-chat",
    "openai-organization": "github-copilot",
    "openai-intent": "conversation-panel",
    "editor-version": COPILOT_EDITOR_VERSION,
    "editor-plugin-version": COPILOT_PLUGIN_VERSION,
    ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}),
  };
}

// ─── prompt fold (stateless v1 like the other adapters) ──────────────────────

export function foldCopilotPrompt(messages: ChatMessage[]): ChatMessage[] {
  const sys = messages.filter((m) => m.role === "system").map((m) => m.content.trim());
  const convo = messages.filter((m) => m.role !== "system");
  if (sys.length && convo.length) {
    return [{ role: "user", content: `${sys.join("\n\n")}\n\n${convo.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.trim()}`).join("\n\n")}` }];
  }
  if (convo.length > 1) {
    return [{ role: "user", content: convo.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.trim()}`).join("\n\n") }];
  }
  return convo.slice(-1);
}

// ─── chat transport ───────────────────────────────────────────────────────────

interface OpenaiChunk {
  choices?: Array<{ delta?: { content?: string; reasoning_content?: string }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

function apiError(provider: string, status: number, bodyText: string): Error {
  if (status === 401) return new AuthExpiredError(provider, `HTTP 401: ${bodyText.slice(0, 200)}`);
  let detail = bodyText.slice(0, 240);
  try {
    detail = String((JSON.parse(bodyText) as Record<string, unknown>).message ?? detail);
  } catch {
    /* keep raw */
  }
  return new ProviderRequestError(provider, `HTTP ${status}: ${detail}`, status, bodyText);
}

/** One /chat/completions POST → ChatChunks (SSE). Returns 401s via a marker for the retry layer. */
async function* chatOnce(
  auth: AuthData,
  messages: ChatMessage[],
  opts: { model?: string; signal?: AbortSignal; maxTokens?: number },
): AsyncGenerator<ChatChunk> {
  const base = copilotApiBase(auth);
  const body: Record<string, unknown> = {
    model: opts.model ?? "gpt-5",
    messages: foldCopilotPrompt(messages),
    stream: true,
  };
  // Newer Copilot catalog models reject legacy max_tokens (HTTP 400,
  // research §4) — always speak the completion-tokens dialect.
  if (opts.maxTokens) body.max_completion_tokens = opts.maxTokens;

  const resp = await http(`${base}/chat/completions`, {
    method: "POST",
    headers: buildCopilotHeaders(auth),
    json: body,
    signal: opts.signal,
    timeoutMs: 180_000,
  });
  if (resp.status === 401) throw new AuthExpiredError("copilot", `chat HTTP 401 (copilot token stale)`);
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw apiError("copilot", resp.status, t);
  }
  if (!resp.body) throw new ProviderRequestError("copilot", "empty chat body");

  for await (const ev of sseEvents(resp, opts.signal)) {
    if (ev.data === "[DONE]") return;
    let j: OpenaiChunk | null = null;
    try {
      j = JSON.parse(ev.data) as OpenaiChunk;
    } catch {
      continue; // comment/keepalive
    }
    const choice = j?.choices?.[0];
    const delta = choice?.delta;
    if (delta?.content) yield { content: delta.content };
    if (delta?.reasoning_content) yield { reasoning: delta.reasoning_content };
    if (j?.usage) {
      yield {
        usage: {
          prompt_tokens: j.usage.prompt_tokens,
          completion_tokens: j.usage.completion_tokens,
          total_tokens: j.usage.total_tokens,
        },
      };
    }
  }
}

// ─── user-code prompt plumbing (CLI/TUI inject their channels) ───────────────

let promptSink: ((line: string) => void) | null = null;

/** Tests/CLI inject a channel for the device-code instructions; null → console. */
export function setCopilotPromptSink(fn: ((line: string) => void) | null): void {
  promptSink = fn;
}

function say(line: string): void {
  try {
    if (promptSink) promptSink(line);
    else console.error(line);
  } catch {
    /* stdout gone (detached) — the flow continues */
  }
}

// ─── provider ────────────────────────────────────────────────────────────────

export const copilotProvider: ProviderDefinition = {
  id: "copilot",
  name: "GitHub Copilot",
  loginUrl: "https://github.com/login/device",
  models: ["gpt-5", "o4-mini", "claude-sonnet-4-5", "gemini-2.5-pro"],
  defaultModel: "gpt-5",
  anonymous: true,
  beta: true,
  notes:
    "Experimental — needs a GitHub account with an active Copilot seat; only the device-flow start has been verified live. " +
    "OAuth device flow (no browser): `aibridge login copilot` prints a code to authorize on github.com/login/device. " +
    "Model catalog refreshes live at validate; " +
    "max_tokens is sent as max_completion_tokens (newer models reject the legacy field).",

  async isLoggedIn() {
    return false; // device flow — never browser-interactive
  },

  async capture(): Promise<AuthData> {
    throw new Error("copilot: browser capture not applicable (device-flow provider)");
  },

  async captureNoBrowser(): Promise<AuthData> {
    const device = await requestDeviceCode();
    say(`GitHub Copilot: open ${device.verification_uri} and enter this code to authorize:`);
    say(`  ${device.user_code}`);
    say("Waiting for authorization… (valid ~15 minutes)");
    const lot = await pollDeviceToken(device);
    say("✓ Authorized. Exchanging for a Copilot API token…");
    const copilot = await exchangeCopilotToken(lot.access_token);
    return {
      provider: "copilot",
      origin: COPILOT_ORIGIN,
      cookies: {},
      token: copilot.token,
      headers: { "user-agent": COPILOT_UA },
      meta: {
        githubToken: lot.access_token,
        copilotExpiresAt: copilot.expires_at,
        copilotApi: copilot.endpoints?.api ?? COPILOT_ORIGIN,
      },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth: AuthData): Promise<void> {
    await ensureCopilotToken(auth);
    const resp = await http(`${copilotApiBase(auth)}/models`, {
      headers: buildCopilotHeaders(auth),
      timeoutMs: 20_000,
    });
    if (resp.status === 401) {
      // one refresh + retry before giving up
      await refreshCopilotToken(auth);
      const retry = await http(`${copilotApiBase(auth)}/models`, {
        headers: buildCopilotHeaders(auth),
        timeoutMs: 20_000,
      });
      if (retry.status === 401) throw new AuthExpiredError("copilot", "models probe 401 after refresh — re-login");
      if (!retry.ok) throw new ProviderRequestError("copilot", `models probe HTTP ${retry.status}`, retry.status);
      return;
    }
    if (!resp.ok) throw new ProviderRequestError("copilot", `models probe HTTP ${resp.status}`, resp.status);
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const model = opts.model || this.defaultModel;
    const maxRaw = opts["max_tokens"];
    const maxTokens = typeof maxRaw === "number" ? maxRaw : undefined;

    const signal = opts.signal;
    await ensureCopilotToken(auth, signal);

    // stream; on a revoked-token 401 we refresh once and replay the turn
    try {
      yield* chatOnce(auth, messages, { model, signal, maxTokens });
      return;
    } catch (err) {
      if (!(err instanceof AuthExpiredError)) throw err;
    }
    await refreshCopilotToken(auth, signal);
    yield* chatOnce(auth, messages, { model, signal, maxTokens });
  },
};
