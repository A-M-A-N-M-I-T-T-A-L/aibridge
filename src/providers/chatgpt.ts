/**
 * Provider: ChatGPT web app — https://chatgpt.com (Google/Apple SSO, v1 logged-in only)
 * Implemented from the wire spec in research/providers/chatgpt.md
 * (code-verified against aurora-develop/aurora @ 2026-10-28, MIT — facts only).
 *
 * Key facts:
 * - Auth: browser jar (`cf_clearance` is born only in a real browser, 15–30 min
 *   TTL) + Bearer `accessToken` from /api/auth/session. v1 never persists fresh
 *   access tokens (session-token refresh ROTATES the cookie upstream — research
 *   §3.1); the rotated value is used in-memory for the process only.
 * - Sentinel gauntlet per turn: 25-el fingerprint config (gAAAAAC) → prepare →
 *   FNV-1a PoW (if required) → finalize → requirements token. Turnstile/SO
 *   branches are refused with explicit errors in v1 (§5.3/§5.4).
 * - Turn = conversation/init → 3× f/conversation/prepare (none→sent→success,
 *   partial_query carries the first 5 runes) → f/conversation with the
 *   SANITIZED body (§7.3: NEVER send supports_buffering / supported_encodings /
 *   client_contextual_info — they change the delivery path and can end turns
 *   early).
 * - SSE: BOTH formats — legacy full-message objects and 2026-07+ JSON-Patch
 *   frames (`{"p","o","v"}`, bare arrays/strings, typed frames). Channel noise
 *   (c:6 search codes, c:7/8 tool, c:11 recap, commentary, thinking preamble)
 *   is skipped; "thoughts" maps to reasoning; assistant text is content.
 * - Citations: PUA-wrapped markers (U+E000–U+F8FF) split across deltas — v1
 *   strips the markers (holdback window 4096) and surfaces /content_references
 *   alts as citation chunks (no in-stream rewriting; research §8.2).
 * - Mid-stream WS handoff (`stream_handoff` / server_ste_metadata): dials the
 *   per-turn URL from /celsius/ws/user and feeds the SAME SSE parser.
 */
import type { AuthData, ChatChunk, ChatMessage, ProviderDefinition } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const CHATGPT_ORIGIN = "https://chatgpt.com";
export const BACKEND = `${CHATGPT_ORIGIN}/backend-api`;

/** Sentinel config[4] must equal the UA actually used on requests (research §15). */
export const CHATGPT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

/** Moving targets — re-verify against the live page before bumping (research §15). */
const OAI_BUILD_NUMBER = "7823760";
const OAI_ECHO_LOGS = "0,943,1,65876,0,68124,1,68930";

export const chatgptModels = ["auto", "gpt-5-6-t-mini", "gpt-5-6-thinking"] as const;

// ─── sentinel: fingerprint config + FNV-1a PoW (research §5.1/§5.2) ──────────

export interface SentinelEnv {
  /** config[0]: screen.width + screen.height (sum) */
  screenSum: number;
  /** config[4]: pinned UA */
  ua: string;
  /** config[5]: homepage script src */
  scriptSrc: string;
  /** config[7]/[8]: navigator language(s) */
  lang: string;
  langs: string;
  /** config[16]: hardwareConcurrency */
  hardwareConcurrency: number;
  /** config[10]: navigator probe string */
  navigatorProbe: string;
}

export function defaultSentinelEnv(): SentinelEnv {
  return {
    screenSum: 2048,
    ua: CHATGPT_UA,
    scriptSrc: "https://chatgpt.com/backend-api/sentinel/sdk.js",
    lang: "en-US",
    langs: "en-US,en",
    hardwareConcurrency: 8,
    navigatorProbe: "vibrate−function vibrate() { [native code] }",
  };
}

const WINDOW_KEYS = [
  "onseeking",
  "onfocus",
  "onblur",
  "requestIdleCallback",
  "webkitRequestAnimationFrame",
  "__oai_so_bc",
  "__oai_so_ly",
] as const;

function randomWindowKey(): string {
  return WINDOW_KEYS[Math.floor(Math.random() * WINDOW_KEYS.length)]!;
}

function reactKey(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let k = "_reactListening";
  for (let i = 0; i < 11; i++) k += chars[Math.floor(Math.random() * chars.length)];
  return k;
}

/**
 * The canonical 25-element fingerprint config (research §5.1).
 * `n3` = context slot ([3]): 1 requirements, 2 sentinel/req, nonce in PoW.
 * `n9` = context slot ([9]): Math.random() for requirements, elapsed ms in PoW.
 */
export function buildSentinelConfig(env: SentinelEnv, deviceId: string, n3: unknown, n9: unknown): unknown[] {
  return [
    env.screenSum, // [0]
    new Date().toString(), // [1] browser-formatted Date
    4294967296, // [2] jsHeapSizeLimit
    n3, // [3] context-specific
    env.ua, // [4]
    env.scriptSrc, // [5]
    null, // [6] documentElement[data-build]
    env.lang, // [7]
    env.langs, // [8]
    n9, // [9] context-specific
    env.navigatorProbe, // [10]
    reactKey(), // [11]
    randomWindowKey(), // [12]
    Math.round((Date.now() % 1_000_000) + Math.random() * 1000), // [13] perf.now-ish
    deviceId, // [14] MUST be non-empty (empty ⇒ mini pool)
    "", // [15] location.search
    env.hardwareConcurrency, // [16]
    Date.now(), // [17] performance.timeOrigin-ish
    0, 0, 0, 0, 0, 0, 0, // [18..24] env probes ("X" in window) — always 0
  ];
}

export function b64json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

export function requirementsToken(env: SentinelEnv, deviceId: string): string {
  return "gAAAAAC" + b64json(buildSentinelConfig(env, deviceId, 1, Math.random() * 1000)) + "~S";
}

/** FNV-1a 32-bit + finalizer avalanche (Math.imul-exact, research §5.2). */
export function fnv1aHex(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i) & 0xff;
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 2246822507) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 3266489909) >>> 0;
  h ^= h >>> 16;
  return h.toString(16).padStart(8, "0");
}

export const POW_PREFIX = "gAAAAAB";

export function decodePowToken(token: string): unknown[] {
  if (!token.startsWith(POW_PREFIX) || !token.endsWith("~S")) throw new Error("not a pow token");
  const inner = token.slice(POW_PREFIX.length, token.length - 2);
  return JSON.parse(Buffer.from(inner, "base64").toString("utf8")) as unknown[];
}

/** Aurora's byte-exact poison fallback (research §5.2) — never invent one. */
export function powErrorToken(): string {
  return POW_PREFIX + "wQ8Lk5FbGpA2NcR9dShT6gYjU7VxZ4D" + Buffer.from('"e"', "utf8").toString("base64") + "~S";
}

/**
 * Solve the FNV-1a PoW: accepted when
 * h[:len(difficulty)] <= difficulty over input = seed + b64(config[3]=nonce, [9]=elapsed).
 */
export function solveChatgptPow(env: SentinelEnv, deviceId: string, seed: string, difficulty: string): string {
  if (!difficulty || difficulty.length > 8) return powErrorToken();
  const elapsed = Math.max(1, Math.floor(Math.random() * 50)); // fixed for the whole run
  for (let nonce = 0; nonce <= 500_000; nonce++) {
    const config = buildSentinelConfig(env, deviceId, nonce, elapsed); // [3]=nonce, [9]=elapsed
    const payload = seed + b64json(config);
    if (fnv1aHex(payload).slice(0, difficulty.length) <= difficulty) {
      return POW_PREFIX + b64json(config) + "~S";
    }
  }
  return powErrorToken();
}

// ─── turn request builders (research §6/§7/§7.3) ──────────────────────────────

const THINKING_EFFORT_MAP: Record<string, string> = {
  none: "standard",
  minimal: "standard",
  low: "standard",
  standard: "standard",
  medium: "extended",
  extended: "extended",
  high: "max",
  xhigh: "max",
  max: "max",
};

/** Only standard/extended/max are valid upstream; native low/medium/high 422s. */
export function normalizeThinkingEffort(effort: string | undefined): string {
  return THINKING_EFFORT_MAP[(effort ?? "standard").toLowerCase()] ?? "standard";
}

/** Fold gateway messages into one user prompt (v1 stateless, like gemini/grok). */
export function buildChatgptPrompt(messages: ChatMessage[]): string {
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

export interface UserMessage {
  id: string;
  author: { role: "user" };
  create_time: number;
  content: { content_type: string; parts: string[] };
  metadata: Record<string, unknown>;
}

export function buildUserMessage(id: string, prompt: string): UserMessage {
  return {
    id,
    author: { role: "user" },
    create_time: Math.floor(Date.now() / 1000),
    content: { content_type: "text", parts: [prompt] },
    metadata: {
      developer_mode_connector_ids: [],
      selected_sources: [],
      selected_github_repos: [],
      selected_all_github_repos: false,
      serialization_metadata: { custom_symbol_offsets: [] },
    },
  };
}

/** First 5 RUNES of the prompt (fallback "h") for the prepare partial_query. */
export function promptHead(prompt: string): string {
  const runes = Array.from(prompt.trim());
  return runes.length ? runes.slice(0, 5).join("") : "h";
}

export type PrepareState = "none" | "sent" | "success";

export function buildConduitBody(opts: {
  state: PrepareState;
  promptHead: string;
  parentMessageId: string;
  conversationId?: string | null;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    action: "next",
    parent_message_id: opts.parentMessageId,
    model: "auto",
    client_prepare_state: opts.state,
    client_prepare_dispatch: "debounced",
    client_prepare_source: "composer_editor_state",
    timezone_offset_min: -480,
    timezone: "America/Los_Angeles",
    conversation_mode: { kind: "primary_assistant" },
    system_hints: [],
    supports_buffering: true,
    supported_encodings: ["v1"],
    client_contextual_info: {
      is_dark_mode: false,
      time_since_loaded: 60,
      page_height: 900,
      app_name: "chatgpt.com",
    },
    local_function_names: ["local.continue_in_work"],
  };
  if (opts.conversationId) body.conversation_id = opts.conversationId;
  if (opts.state !== "none") {
    body.partial_query = {
      id: crypto.randomUUID(),
      author: { role: "user" },
      content: { content_type: "text", parts: [opts.promptHead] },
    };
  }
  return body;
}

/**
 * SANITIZED /f/conversation body (research §7.3): the conduit fields
 * (supports_buffering / supported_encodings / client_contextual_info /
 * enable_message_followups) are deliberately NOT sent — they change the
 * streaming delivery path and previously caused premature turn endings.
 */
export function buildTurnBody(opts: {
  prompt: string;
  userMessageId: string;
  parentMessageId: string;
  model: string;
  conversationId?: string | null;
  systemHints: string[];
  thinkingEffort: string;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    action: "next",
    messages: [buildUserMessage(opts.userMessageId, opts.prompt)],
    parent_message_id: opts.parentMessageId,
    model: opts.model,
    client_prepare_state: "success",
    timezone_offset_min: 420,
    timezone: "America/Los_Angeles",
    conversation_mode: { kind: "primary_assistant" },
    system_hints: opts.systemHints,
    history_and_training_disabled: true,
    paragen_cot_summary_display_override: "allow",
    force_parallel_switch: "auto",
    thinking_effort: opts.thinkingEffort,
    force_use_sse: true,
  };
  if (opts.conversationId) body.conversation_id = opts.conversationId;
  return body;
}

// ─── headers (research §6 + §14) ──────────────────────────────────────────────

function targetHeaders(path: string, auth: AuthData): Record<string, string> {
  return {
    origin: CHATGPT_ORIGIN,
    referer: `${CHATGPT_ORIGIN}/`,
    "oai-language": "en-US",
    "oai-device-id": String(auth.meta?.deviceId ?? "") || crypto.randomUUID(),
    "x-openai-target-path": path,
    "x-openai-target-route": path,
  };
}

// ─── access token (research §3.1) ─────────────────────────────────────────────

const sessionTokenNames = ["__Secure-next-auth.session-token", "__Secure-next-auth.session-token.0"];

/**
 * GET /api/auth/session → access token.
 * NOTE: this ROTATES the session cookie upstream — v1 keeps the fresh bearer in
 * memory for the process and does NOT persist the new cookie (needs store-write
 * plumbing; research §3.1).
 */
export async function exchangeSessionToken(auth: AuthData, signal?: AbortSignal): Promise<string> {
  if (!sessionTokenNames.some((n) => auth.cookies[n])) {
    throw new AuthExpiredError(
      "chatgpt",
      "no access token and no __Secure-next-auth.session-token cookie — log in with `aibridge login chatgpt --from-chrome [port]` or `--cookie \"<Cookie header>\"`",
    );
  }
  const resp = await http(`${CHATGPT_ORIGIN}/api/auth/session`, { auth, signal, timeoutMs: 30_000 });
  if (!resp.ok) throw new AuthExpiredError("chatgpt", `session exchange HTTP ${resp.status}`);
  const j = (await resp.json().catch(() => ({}))) as { accessToken?: string };
  if (!j.accessToken) throw new AuthExpiredError("chatgpt", "session exchange returned no accessToken (expired or anonymous)");
  auth.token = j.accessToken; // fresh bearer for this process
  return j.accessToken;
}

async function ensureToken(auth: AuthData, signal?: AbortSignal): Promise<string> {
  return auth.token ?? (await exchangeSessionToken(auth, signal));
}

// ─── sentinel round trip (research §5) ────────────────────────────────────────

export interface SentinelResult {
  chatRequirementsToken: string;
  prepareToken: string;
  proofToken?: string;
  env: SentinelEnv;
}

function sentinelEnvOf(auth: AuthData): SentinelEnv {
  const m = auth.meta?.sentinel as Partial<SentinelEnv> | undefined;
  return { ...defaultSentinelEnv(), ...(m ?? {}) };
}

/**
 * config[4] must equal the UA used on requests (research §15). Pin it once per
 * process, BEFORE any http() call, preferring a captured page UA.
 */
function pinUserAgent(auth: AuthData): void {
  if (!auth.headers) auth.headers = {};
  if (!auth.headers["user-agent"]) auth.headers["user-agent"] = sentinelEnvOf(auth).ua;
}

export async function runSentinel(auth: AuthData, signal?: AbortSignal): Promise<SentinelResult> {
  const env = sentinelEnvOf(auth);
  const deviceId = String(auth.meta?.deviceId ?? "") || crypto.randomUUID();
  const prepare = await http(`${BACKEND}/sentinel/chat-requirements/prepare`, {
    auth,
    headers: targetHeaders("/backend-api/sentinel/chat-requirements/prepare", auth),
    json: { p: requirementsToken(env, deviceId) },
    signal,
    timeoutMs: 30_000,
  });
  if (prepare.status === 401 || prepare.status === 403) throw new AuthExpiredError("chatgpt", `sentinel prepare HTTP ${prepare.status}`);
  if (!prepare.ok) throw new ProviderRequestError("chatgpt", `sentinel prepare HTTP ${prepare.status}`, prepare.status);
  const req = (await prepare.json().catch(() => ({}))) as {
    token?: string;
    prepare_token?: string;
    proofofwork?: { required?: boolean; difficulty?: string; seed?: string };
    turnstile?: { required?: boolean; dx?: string | null };
    so?: { required?: boolean; collector_dx?: string; snapshot_dx?: string };
    force_login?: boolean;
  };
  if (req.force_login) {
    throw new AuthExpiredError("chatgpt", "sentinel prepare returned force_login (access token dead or session not accepted)");
  }
  if (req.turnstile?.required && req.turnstile.dx) {
    throw new ProviderRequestError(
      "chatgpt",
      "sentinel requires a Turnstile token (XOR-VM program) — not implemented in aibridge v1; see research/providers/chatgpt.md §5.3",
    );
  }
  if (req.so?.required && req.so.collector_dx) {
    throw new ProviderRequestError(
      "chatgpt",
      "sentinel requires an SO token (collector/snapshot) — not implemented in aibridge v1; see research/providers/chatgpt.md §5.4",
    );
  }

  const finalizeBody: Record<string, unknown> = { prepare_token: req.prepare_token };
  let proofToken: string | undefined;
  if (req.proofofwork?.required) {
    proofToken = solveChatgptPow(env, deviceId, req.proofofwork.seed ?? "0", req.proofofwork.difficulty ?? "");
    finalizeBody.proofofwork = proofToken;
  }
  const finalize = await http(`${BACKEND}/sentinel/chat-requirements/finalize`, {
    auth,
    headers: targetHeaders("/backend-api/sentinel/chat-requirements/finalize", auth),
    json: finalizeBody,
    signal,
    timeoutMs: 30_000,
  });
  if (finalize.status === 401 || finalize.status === 403) throw new AuthExpiredError("chatgpt", `sentinel finalize HTTP ${finalize.status}`);
  if (!finalize.ok) throw new ProviderRequestError("chatgpt", `sentinel finalize HTTP ${finalize.status}`, finalize.status);
  const fin = (await finalize.json().catch(() => ({}))) as { token?: string };
  if (!fin.token) throw new ProviderRequestError("chatgpt", "sentinel finalize returned no requirements token");
  return { chatRequirementsToken: fin.token, prepareToken: req.prepare_token ?? "", proofToken, env };
}

// ─── SSE state machine (research §8) ──────────────────────────────────────────

const PUA_RE = /[\uE000-\uF8FF]/;
const MAX_CITE_HOLD = 4096;

export function stripPua(s: string): string {
  return s.replace(/[\uE000-\uF8FF]/g, "");
}

/** Markdown link from content_references alt → title + url. */
export function citationFromAlt(alt: string): { title: string; url: string } | null {
  const m = /\[([^\]]+)\]\(([^)\s]+)\)/.exec(alt);
  if (m) return { title: m[1]!, url: m[2]! };
  if (alt.startsWith("http")) return { title: alt, url: alt };
  return null;
}

export interface ChatgptMsg {
  id: string;
  role?: string;
  recipient?: string;
  channel?: string;
  contentType?: string;
  messageType?: string;
  modelSlug?: string;
  finish?: Record<string, unknown> | null;
  endTurn?: boolean | null;
  isThinkingPreamble?: boolean;
  parts: unknown[];
}

function freshMsg(): ChatgptMsg {
  return { id: "", parts: [] };
}

/** Which chunk lane a message state feeds (research §8.2 noise table). */
export function classifyChatgptMessage(msg: ChatgptMsg): "content" | "reasoning" | "skip" {
  if (msg.role === "tool") return "skip";
  const ct = msg.contentType ?? "";
  if (ct === "code") return "skip"; // c:6 search queries (code content type)
  if (ct === "thoughts") return "reasoning"; // c:10 reasoned stream
  if (ct === "reasoning_recap") return "skip"; // c:11
  if (msg.channel === "commentary") return "skip";
  if (msg.isThinkingPreamble) return "skip"; // commentary preamble leak otherwise
  return typeof msg.parts[0] === "string" ? "content" : "skip";
}

/**
 * Incremental parser over the SSE data payloads of one turn. Consumes BOTH
 * formats (§8) and emits content/reasoning/citations chunks. Emission is
 * cumulative: apply patches to the current message, then flush the stable
 * prefix of the classified channel.
 */
export class ChatgptStreamParser {
  private msg = freshMsg();
  private sentContent = 0;
  private sentReasoning = 0;
  private citationsSeen = new Set<string>();
  handoffTopic: string | null = null;
  finished = false;

  constructor(private readonly emit: (chunk: ChatChunk) => void) {}

  /** Feed one SSE `data:` payload (the chunk after "data: "). */
  push(data: string): void {
    if (data === "[DONE]") {
      this.finished = true;
      this.flushFinal();
      return;
    }
    let j: unknown;
    try {
      j = JSON.parse(data) as unknown;
    } catch {
      return; // non-JSON noise frame
    }
    if (typeof (j as Record<string, unknown>).type === "string") {
      this.pushTyped(j as Record<string, unknown>);
      this.flushVisible();
      return;
    }
    if ((j as Record<string, unknown>).message !== undefined) {
      // legacy full-message frame
      this.applyWholeMessage((j as Record<string, unknown>).message as Record<string, unknown>, true);
      this.flushVisible();
    } else {
      this.pushPatchFrames(j);
      this.flushVisible();
    }
  }

  private pushTyped(j: Record<string, unknown>): void {
    const type = String(j.type);
    if (type === "message_stream_complete") {
      this.finished = true;
      this.flushFinal();
      return;
    }
    if (type === "stream_handoff") {
      const options = j.options as Array<{ type?: string; topic_id?: string }> | undefined;
      const topic = options?.find((o) => o.type === "subscribe_ws_topic")?.topic_id;
      if (topic) this.handoffTopic = topic;
    } else if (type === "server_ste_metadata") {
      const id = (j as { turn_exchange_id?: string }).turn_exchange_id;
      if (id) this.handoffTopic = `conversation-turn-${id}`;
    }
    // resume_conversation_token / input_message / message_marker /
    // title_generation / url_moderation / conversation_detail_metadata: ignored
  }

  private pushPatchFrames(j: unknown): void {
    const jv = (j as Record<string, unknown>).v;
    if (Array.isArray(jv) && typeof (j as Record<string, unknown>).p === "undefined") {
      // bare {…, v:[…]} batch — dominant 2026-07+ content frame
      for (const sub of jv) this.applyOne(sub as Record<string, unknown>);
      return;
    }
    if (typeof jv === "string") {
      this.applyParts0("append", jv); // bare-string delta
      return;
    }
    this.applyOne(j as Record<string, unknown>);
  }

  private applyOne(frame: Record<string, unknown>): void {
    const p = typeof frame.p === "string" ? frame.p : "";
    const o = typeof frame.o === "string" ? frame.o : "replace";
    const v = frame.v;

    const segs = p.split("/").slice(1); // "/message/content" → [message, content]
    if (segs.length === 0) {
      if (Array.isArray(v)) {
        for (const sub of v) this.applyOne(sub as Record<string, unknown>); // {"p":"","v":[…]} batch
        return;
      }
      if (typeof v === "string") this.applyParts0("append", v);
      return;
    }
    const head = segs[0]!;
    if (head !== "message") return; // unknown root → ignored (safe)

    const path = segs.slice(1).join("/");
    this.applyMessagePath(path, o, v);
  }

  private applyMessagePath(path: string, o: string, v: unknown): void {
    if (path === "") {
      if (v && typeof v === "object") this.applyWholeMessage(v as Record<string, unknown>, false);
      return;
    }
    if (path === "id") {
      const id = String(v ?? "");
      if (id !== this.msg.id) {
        this.msg = freshMsg();
        this.msg.id = id;
        this.sentContent = 0;
        this.sentReasoning = 0;
      }
      return;
    }
    if (path.startsWith("metadata")) {
      const rest = path === "metadata" ? "" : path.slice("metadata/".length);
      if (rest === "" && v && typeof v === "object") {
        const md = v as Record<string, unknown>;
        if (typeof md.is_thinking_preamble_message === "boolean") this.msg.isThinkingPreamble = md.is_thinking_preamble_message;
        if (typeof md.model_slug === "string") this.msg.modelSlug = md.model_slug;
        if (md.finish_details && typeof md.finish_details === "object") {
          this.msg.finish = md.finish_details as Record<string, unknown>;
        }
        this.collectReferences(md.content_references);
        return;
      }
      if (rest === "is_thinking_preamble_message") this.msg.isThinkingPreamble = v === true;
      else if (rest === "model_slug") this.msg.modelSlug = typeof v === "string" ? v : this.msg.modelSlug;
      else if (rest === "finish_details") this.msg.finish = (v ?? null) as Record<string, unknown> | null;
      else if (rest.startsWith("content_references")) this.collectReferences(v);
      return;
    }
    if (path === "channel") this.msg.channel = String(v ?? "");
    else if (path === "author/role") this.msg.role = String(v ?? "");
    else if (path === "recipient") this.msg.recipient = String(v ?? "");
    else if (path === "content/content_type") this.msg.contentType = typeof v === "string" ? v : this.msg.contentType;
    else if (path === "message_type") this.msg.messageType = typeof v === "string" ? v : this.msg.messageType;
    else if (path === "end_turn") this.msg.endTurn = v as boolean | null;
    else if (path === "content/parts") {
      this.msg.parts = Array.isArray(v) ? v : [];
      this.sentContent = 0;
      this.sentReasoning = 0;
    } else if (path === "content/parts/0") {
      if (typeof v !== "string") return; // multimodal/annotation arrays ignored (text only)
      this.applyParts0(o, v);
    }
    // content/parts/0/type annotations, content_refs under parts, ... ignored
  }

  /** Cumulative-vs-incremental normalization (research §8.2): a delta that
   *  starts with the accumulated text is a FULL rewrite. */
  private applyParts0(o: string, v: string): void {
    const cur = typeof this.msg.parts[0] === "string" ? this.msg.parts[0] : "";
    if (cur && v.startsWith(cur)) {
      this.msg.parts[0] = v;
      return;
    }
    this.msg.parts[0] = o === "append" ? cur + v : v;
  }

  private applyWholeMessage(raw: Record<string, unknown>, resetSent: boolean): void {
    const author = (raw.author ?? {}) as Record<string, unknown>;
    const content = (raw.content ?? {}) as Record<string, unknown>;
    const metadata = (raw.metadata ?? {}) as Record<string, unknown>;
    const id = String(raw.id ?? "");
    if (id && id !== this.msg.id) {
      this.msg = freshMsg();
      this.msg.id = id; // a different message id ⇒ streaming state resets
      if (resetSent) {
        this.sentContent = 0;
        this.sentReasoning = 0;
      }
    } else if (id) {
      this.msg.id = id;
    }
    if (typeof author.role === "string") this.msg.role = author.role;
    if (typeof author.recipient === "string") this.msg.recipient = author.recipient;
    if (typeof content.content_type === "string") this.msg.contentType = content.content_type;
    if (Array.isArray(content.parts)) this.msg.parts = content.parts;
    if (typeof metadata.message_type === "string") this.msg.messageType = metadata.message_type;
    if (typeof metadata.model_slug === "string") this.msg.modelSlug = metadata.model_slug;
    if (metadata.finish_details && typeof metadata.finish_details === "object") {
      this.msg.finish = metadata.finish_details as Record<string, unknown>;
    }
    if (typeof metadata.is_thinking_preamble_message === "boolean") {
      this.msg.isThinkingPreamble = metadata.is_thinking_preamble_message;
    }
    this.collectReferences(metadata.content_references);
    if (typeof raw.channel === "string") this.msg.channel = raw.channel;
  }

  private collectReferences(refs: unknown): void {
    if (!Array.isArray(refs)) return;
    for (const ref of refs) {
      const r = (ref ?? {}) as Record<string, unknown>;
      const alt = typeof r.alt === "string" ? r.alt : "";
      const cit = alt ? citationFromAlt(alt) : null;
      const url = cit?.url ?? (typeof r.url === "string" ? r.url : "");
      const title = cit?.title ?? (typeof r.title === "string" ? r.title : "");
      if (!url || !title || this.citationsSeen.has(url)) continue;
      this.citationsSeen.add(url);
      this.emit({ citations: [{ title, url }] });
    }
  }

  private visibleText(): string {
    return typeof this.msg.parts[0] === "string" ? this.msg.parts[0] : "";
  }

  /**
   * Emit the stable prefix of the current channel. Content holds back text at
   * the first PUA char in the unsent tail (a citation marker may still be
   * arriving/splitting; window capped at MAX_CITE_HOLD); reasoning has no
   * markers and needs no holdback.
   */
  private flushVisible(): void {
    const kind = classifyChatgptMessage(this.msg);
    const text = this.visibleText();
    if (kind === "content" && text.length > this.sentContent) {
      const tail = text.slice(this.sentContent);
      const pua = PUA_RE.exec(tail);
      if (!pua) {
        this.emit({ content: tail });
        this.sentContent = text.length;
      } else if (pua.index > 0) {
        this.emit({ content: tail.slice(0, pua.index) });
        this.sentContent += pua.index;
        const rest = tail.slice(pua.index);
        if (rest.length >= MAX_CITE_HOLD) {
          const cleaned = stripPua(rest);
          if (cleaned) this.emit({ content: cleaned });
          this.sentContent = text.length;
        }
      } else if (tail.length >= MAX_CITE_HOLD) {
        const cleaned = stripPua(tail);
        if (cleaned) this.emit({ content: cleaned });
        this.sentContent = text.length;
      }
    } else if (kind === "reasoning" && text.length > this.sentReasoning) {
      const seg = text.slice(this.sentReasoning);
      this.emit({ reasoning: seg });
      this.sentReasoning = text.length;
    }
  }

  /** End of stream: drop the hold, strip PUA markers, flush the rest. */
  flushFinal(): void {
    const kind = classifyChatgptMessage(this.msg);
    const text = this.visibleText();
    if (kind === "content" && text.length > this.sentContent) {
      const rest = text.slice(this.sentContent);
      const want = stripPua(rest);
      if (want) this.emit({ content: want });
      this.sentContent = text.length;
    } else if (kind === "reasoning" && text.length > this.sentReasoning) {
      this.emit({ reasoning: text.slice(this.sentReasoning) });
      this.sentReasoning = text.length;
    }
  }
}

// ─── mid-stream WebSocket handoff (research §10) ──────────────────────────────

export interface HandoffFrame {
  id: number;
  command?: { type?: string; topic_id?: string; offset?: string; presence?: { type?: string; state?: string } };
}

interface WsInbound {
  type?: string;
  topic_id?: string;
  payload?: { type?: string; payload?: { encoded_item?: string } };
}

/** Fetch the per-turn WSS url (one-shot, dynamic hostname). */
export async function fetchHandoffUrl(auth: AuthData, signal?: AbortSignal): Promise<string> {
  const resp = await http(`${BACKEND}/celsius/ws/user`, {
    auth,
    headers: targetHeaders("/backend-api/celsius/ws/user", auth),
    signal,
    timeoutMs: 20_000,
  });
  if (!resp.ok) throw new ProviderRequestError("chatgpt", `celsius ws url HTTP ${resp.status}`, resp.status);
  const j = (await resp.json().catch(() => ({}))) as { websocket_url?: string };
  if (!j.websocket_url) throw new ProviderRequestError("chatgpt", "celsius ws url missing websocket_url");
  return j.websocket_url;
}

async function pumpHandoffSocket(
  wsUrl: string,
  topic: string,
  auth: AuthData,
  feed: (ssePayload: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const { WebSocket } = await import("ws");
  if (signal?.aborted) return;
  const ws = new WebSocket(wsUrl, {
    headers: { "user-agent": auth.headers?.["user-agent"] ?? CHATGPT_UA, origin: CHATGPT_ORIGIN },
    handshakeTimeout: 20_000,
  });
  const onAbort = (): void => {
    try {
      ws.close();
    } catch {
      /* noop */
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const done = new Promise<void>((resolve) => {
    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify([
          { id: 1, command: { type: "connect", presence: { type: "presence", state: "background" } } },
          { id: 2, command: { type: "subscribe", topic_id: "calpico-chatgpt" } },
          { id: 3, command: { type: "subscribe", topic_id: "conversations" } },
          { id: 4, command: { type: "subscribe", topic_id: "app_notifications" } },
          { id: 5, command: { type: "subscribe", topic_id: topic, offset: "0" } },
        ] satisfies HandoffFrame[]),
      );
    });
    ws.addEventListener("message", (ev) => {
      const raw = String((ev as { data?: unknown }).data ?? "");
      let frames: WsInbound | WsInbound[];
      try {
        frames = JSON.parse(raw) as WsInbound | WsInbound[];
      } catch {
        return;
      }
      for (const frame of Array.isArray(frames) ? frames : [frames]) {
        if (frame.topic_id && frame.topic_id !== topic) continue;
        const encoded = frame.payload?.payload?.encoded_item;
        if (encoded) {
          // encoded_item is raw SSE text ("data: {…}\n") — same parser pipeline
          for (const line of encoded.split("\n")) {
            if (line.startsWith("data:")) feed(line.slice(5).trim());
          }
        } else if (frame.payload?.type === "conversation-update") {
          feed(JSON.stringify(frame.payload.payload ?? {}));
        }
      }
    });
    ws.addEventListener("close", () => resolve());
    ws.addEventListener("error", () => resolve());
  });
  const heartbeat = setInterval(() => {
    try {
      ws.send('{"id":0,"command":{"type":"ping"}}');
    } catch {
      /* closing */
    }
  }, 25_000);
  try {
    await done;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    clearInterval(heartbeat);
    try {
      ws.close();
    } catch {
      /* noop */
    }
  }
}

// ─── provider ─────────────────────────────────────────────────────────────────

function looksLikeChallenge(body: string): boolean {
  return body.includes("cf-challenge") || body.includes("Just a moment") || body.includes("challenge-platform");
}

async function errorFromResponse(provider: string, resp: Response): Promise<Error> {
  const bodyText = await resp.text().catch(() => "");
  if (looksLikeChallenge(bodyText)) {
    return new ProviderRequestError(
      provider,
      "Cloudflare challenge — the browser jar (cf_clearance) is stale; re-run `aibridge login chatgpt --from-chrome [port]` (or `--cookie`) from the same network",
      resp.status,
      bodyText.slice(0, 400),
    );
  }
  if (resp.status === 401) return new AuthExpiredError(provider, `HTTP 401: ${bodyText.slice(0, 200)}`);
  let detail = bodyText.slice(0, 200);
  try {
    detail = String((JSON.parse(bodyText) as Record<string, unknown>).detail ?? detail);
  } catch {
    /* keep raw slice */
  }
  return new ProviderRequestError(
    provider,
    resp.status === 422 ? `HTTP 422 Invalid conversation body: ${detail}` : `HTTP ${resp.status}: ${detail}`,
    resp.status,
    bodyText,
  );
}

export const chatgptProvider: ProviderDefinition = {
  id: "chatgpt",
  name: "ChatGPT (chatgpt.com)",
  loginUrl: "https://chatgpt.com/",
  models: chatgptModels,
  defaultModel: "auto",
  notes:
    "Login offers Continue with Google — use `aibridge login chatgpt --from-chrome [port]` or `--cookie \"<Cookie header>\"`. The browser jar carries cf_clearance, minted only by a real browser; re-login when the jar ages out (15–30 min TTL noted upstream).",
  beta: true,

  async isLoggedIn(page) {
    const url = page.url();
    if (!url.includes("chatgpt.com")) return false;
    try {
      const ok = await page.evaluate(() =>
        fetch("/api/auth/session", { credentials: "include" })
          .then((r) => r.json())
          .then((j: { user?: unknown; accessToken?: string }) => Boolean(j?.user) && Boolean(j?.accessToken))
          .catch(() => false),
      );
      return ok === true;
    } catch {
      return false;
    }
  },

  async capture(page) {
    // document.cookie shows only visible cookies; login.ts merges the FULL jar
    // (session-token + cf cookies are httpOnly).
    const rawCookie = (await page.evaluate(() => document.cookie)) ?? "";
    const cookies: Record<string, string> = {};
    for (const part of rawCookie.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) cookies[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    let accessToken = "";
    let sentinelMeta: Record<string, unknown> = {};
    try {
      const harvested = await page.evaluate(() =>
        fetch("/api/auth/session", { credentials: "include" })
          .then((r) => r.json())
          .then((j: { accessToken?: string; user?: { email?: string } }) => ({
            accessToken: j.accessToken ?? "",
            email: j.user?.email ?? "",
            ua: navigator.userAgent,
            lang: navigator.language ?? "",
            langs: (navigator.languages ?? []).join(","),
            screenSum: window.screen.width + window.screen.height,
            hardwareConcurrency: navigator.hardwareConcurrency ?? 8,
            scriptSrc:
              Array.from(document.scripts)
                .map((s) => s.src)
                .filter((src) => src.startsWith("https://"))[0] ?? "",
          }))
          .catch(() => null),
      );
      if (harvested) {
        accessToken = harvested.accessToken ?? "";
        sentinelMeta = { ...harvested, navigatorProbe: "vibrate−function vibrate() { [native code] }" };
      }
    } catch {
      /* resolved by exchangeSessionToken later */
    }
    return {
      provider: "chatgpt",
      origin: CHATGPT_ORIGIN,
      cookies,
      token: accessToken || undefined,
      meta: { deviceId: crypto.randomUUID(), sentinel: sentinelMeta },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth) {
    pinUserAgent(auth);
    if (!auth.token) await ensureToken(auth);
    const resp = await http(`${BACKEND}/models`, {
      auth,
      headers: targetHeaders("/backend-api/models", auth),
      timeoutMs: 20_000,
    });
    if (resp.status === 401 || resp.status === 403) throw new AuthExpiredError("chatgpt", `models probe HTTP ${resp.status}`);
    if (!resp.ok) throw new ProviderRequestError("chatgpt", `models probe HTTP ${resp.status}`, resp.status);
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    pinUserAgent(auth);
    const slug = opts.model || this.defaultModel;
    const thinking = opts.thinking === true;
    const prompt = buildChatgptPrompt(messages);
    const effortRaw = opts["thinking_effort"];
    const effortStr = typeof effortRaw === "string" ? effortRaw : "standard";

    const token = await ensureToken(auth, opts.signal);

    // ① conversation/init (cheap + idempotent)
    const init = await http(`${BACKEND}/conversation/init`, {
      auth,
      headers: targetHeaders("/backend-api/conversation/init", auth),
      json: { requested_default_model: null, conversation_id: null, timezone_offset_min: -480, conversation_origin: null },
      signal: opts.signal,
      timeoutMs: 20_000,
    });
    if (!init.ok) {
      const err = await errorFromResponse("chatgpt", init);
      if (init.status === 401) {
        await exchangeSessionToken(auth, opts.signal); // refreshed in-memory; surface original guidance on retry failure
        const retry = await http(`${BACKEND}/conversation/init`, {
          auth,
          headers: targetHeaders("/backend-api/conversation/init", auth),
          json: { requested_default_model: null, conversation_id: null, timezone_offset_min: -480, conversation_origin: null },
          signal: opts.signal,
          timeoutMs: 20_000,
        });
        if (!retry.ok) throw await errorFromResponse("chatgpt", retry);
      } else {
        throw err;
      }
    }

    // ② sentinel gauntlet
    let sentinel: SentinelResult;
    try {
      sentinel = await runSentinel(auth, opts.signal);
    } catch (e) {
      if (e instanceof AuthExpiredError) {
        await exchangeSessionToken(auth, opts.signal);
        sentinel = await runSentinel(auth, opts.signal);
      } else {
        throw e;
      }
    }

    const parentMessageId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    // ③ conduit prepare ×3 (none → sent → success)
    let conduitToken = "";
    for (const state of ["none", "sent", "success"] as PrepareState[]) {
      const headers = targetHeaders("/backend-api/f/conversation/prepare", auth);
      if (conduitToken) headers["x-conduit-token"] = conduitToken;
      const resp = await http(`${BACKEND}/f/conversation/prepare`, {
        auth,
        headers,
        json: buildConduitBody({ state, promptHead: promptHead(prompt), parentMessageId, conversationId: null }),
        signal: opts.signal,
        timeoutMs: 20_000,
      });
      if (!resp.ok) throw await errorFromResponse("chatgpt", resp);
      const j = (await resp.json().catch(() => ({}))) as { conduit_token?: string };
      if (j.conduit_token) conduitToken = j.conduit_token;
    }

    // ④ the turn
    const convHeaders: Record<string, string> = {
      ...targetHeaders("/backend-api/f/conversation", auth),
      accept: "text/event-stream",
      authorization: `Bearer ${auth.token ?? token}`,
      "x-conduit-token": conduitToken,
      "x-oai-turn-trace-id": crypto.randomUUID(),
      "oai-echo-logs": OAI_ECHO_LOGS,
      "oai-telemetry": "[1,null]",
      "oai-client-build-number": OAI_BUILD_NUMBER,
      "openai-sentinel-chat-requirements-prepare-token": sentinel.prepareToken,
      "openai-sentinel-chat-requirements-token": sentinel.chatRequirementsToken,
    };
    if (sentinel.proofToken) convHeaders["openai-sentinel-proof-token"] = sentinel.proofToken;

    const resp = await http(`${BACKEND}/f/conversation`, {
      auth,
      headers: convHeaders,
      json: buildTurnBody({
        prompt,
        userMessageId,
        parentMessageId,
        model: slug,
        conversationId: null,
        systemHints: thinking ? ["reason"] : [],
        thinkingEffort: normalizeThinkingEffort(effortStr),
      }),
      signal: opts.signal,
      timeoutMs: 180_000,
    });
    if (!resp.ok) throw await errorFromResponse("chatgpt", resp);
    if (!resp.body) throw new ProviderRequestError("chatgpt", "empty conversation body");

    // ── stream: HTTP SSE + (on handoff) the WS topic, both into one parser ──
    const queued: ChatChunk[] = [];
    let notify: (() => void) | null = null;
    const wake = (): void => notify?.();
    let sourcesOpen = 0;
    let startedHandoff = false;
    let handoffPromise: Promise<void> | null = null;
    let httpTask: Promise<void> | null = null;
    let httpErr: unknown = null;

    const parser = new ChatgptStreamParser((c) => {
      queued.push(c);
      wake();
    });

    const ensureHandoff = (): void => {
      if (startedHandoff || !parser.handoffTopic) return;
      startedHandoff = true;
      sourcesOpen++;
      const topic = parser.handoffTopic;
      handoffPromise = (async () => {
        try {
          const url = await fetchHandoffUrl(auth, opts.signal);
          await pumpHandoffSocket(url, topic, auth, (payload) => parser.push(payload), opts.signal);
        } catch {
          /* the HTTP stream keeps flowing */
        } finally {
          sourcesOpen--;
          wake();
        }
      })();
    };

    const readHttp = async (): Promise<void> => {
      for await (const ev of sseEvents(resp, opts.signal)) {
        parser.push(ev.data);
        ensureHandoff();
        if (parser.finished) return;
      }
    };

    sourcesOpen++; // the HTTP SSE source is open from the start of the loop
    try {
      for (;;) {
        while (queued.length) yield queued.shift()!;
        if (queued.length === 0 && (parser.finished || sourcesOpen === 0)) {
          if (!parser.finished) parser.flushFinal(); // premature close — lose nothing
          while (queued.length) yield queued.shift()!;
          break;
        }
        if (!httpTask && !startedHandoff) {
          httpTask = readHttp()
            .catch((err: unknown) => {
              httpErr = err;
            })
            .finally(() => {
              sourcesOpen--;
              wake();
            });
        }
        ensureHandoff();
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            notify = null;
            resolve();
          }, 100);
          notify = () => {
            clearTimeout(t);
            notify = null;
            resolve();
          };
        });
      }
    } finally {
      // the sseEvents reader may still hold the lock; cancel is best-effort and
      // must never turn into an unhandled rejection
      try {
        resp.body?.cancel()?.catch?.(() => {}) as unknown as void;
      } catch {
        /* locked or already closed */
      }
    }
    await Promise.allSettled([httpTask ?? Promise.resolve(), handoffPromise ?? Promise.resolve()]);
    if (!parser.finished && httpErr !== null) throw httpErr;
  },
};

