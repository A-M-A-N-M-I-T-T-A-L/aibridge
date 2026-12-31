/**
 * Provider: Kimi — web chat on kimi.moonshot.cn (legacy REST) and
 * www.kimi.com (Connect RPC).
 * Implemented from the code-verified wire spec in research/providers/kimi.md,
 * cross-checked directly against the audited fork xiaoY233/Kimi-Free-API
 * (the original LLM-Red-Team repo contained malicious obfuscated code — never
 * reuse anything from it).
 *
 * Two stable auth shapes decide the path (detectTokenType below):
 * - `refresh_token` (localStorage on kimi.moonshot.cn, payload typ "refresh")
 *   → legacy REST: GET /api/auth/token/refresh → access_token (cached 5 min),
 *   GET /api/user → X-Traffic-Id, POST /api/chat (new conv),
 *   POST /api/chat/{conv}/completion/stream (SSE: cmpl/req/length/search_plus/
 *   all_done/error), then DELETE /api/chat/{conv} to hide the conversation.
 * - `kimi-auth` cookie JWT (payload typ "access") → Connect RPC on
 *   POST www.kimi.com/apiv2/kimi.gateway.chat.v1.ChatService/Chat with binary
 *   frames [u8 flags=0][u32BE len][JSON]. Reasoning channel verified against
 *   XxxXTeam/kimi2api (2026-10-27): mask "block.think" → block.think.content
 *   reasoning deltas; phase via block.text.flags ("thinking"/"answer") and
 *   block.multiStage (STAGE_NAME_THINKING); compressed frames (flag & 0x80)
 *   skipped; error frames abort.
 *
 * Deviations from the reference, on purpose:
 * - Connect path merges multi-round history into the single user message the
 *   upstream accepts (the reference just drops all but the last message).
 * - No automatic `length` continuation on the stream path (reference streaming
 *   path also leaves it at finish_reason "length").
 * - Fabricated usage is char-based (Connect reference) instead of 1/1/2.
 */
import type { ProviderDefinition, ChatChunk, ChatMessage, AuthData, BrowserPage } from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const KIMI_LEGACY_ORIGIN = "https://kimi.moonshot.cn";
export const KIMI_CONNECT_ORIGIN = "https://www.kimi.com";
export const KIMI_CONNECT_URL = `${KIMI_CONNECT_ORIGIN}/apiv2/kimi.gateway.chat.v1.ChatService/Chat`;
/** K1 agents are hard-routed to this kimiplus_id (verified in reference). */
export const K1_KIMIPLUS_ID = "crm40ee9e5jvhsn7ptcg";
/** Verified access_token cache lifetime (seconds). */
const ACCESS_TOKEN_EXPIRES = 300;

export const KIMI_UA_LEGACY =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export const KIMI_UA_CONNECT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

/* ------------------------------------------------------------------ *
 * Token inspection
 * ------------------------------------------------------------------ */

export interface KimiJwtPayload {
  app_id?: string;
  typ?: string;
  sub?: string;
  device_id?: string;
  ssid?: string;
  exp?: number;
}

export function kimiJwtPayload(token: string): KimiJwtPayload {
  try {
    const part = token.split(".")[1] ?? "";
    const norm = part.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(norm, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

/** Verified discriminator: kimi access JWT → "jwt" (Connect), else "refresh" (legacy). */
export function detectTokenType(token: string): "jwt" | "refresh" {
  if (token.startsWith("eyJ") && token.split(".").length === 3) {
    const payload = kimiJwtPayload(token);
    if (payload.app_id === "kimi" && payload.typ === "access") return "jwt";
  }
  return "refresh";
}

/** localStorage refresh_token may surface as a JSON array — join with "." (README note). */
export function normalizeRefreshToken(raw: string): string {
  const v = raw.trim();
  try {
    const j = JSON.parse(v);
    if (Array.isArray(j)) return j.join(".");
  } catch { /* plain string */ }
  return v;
}

/**
 * Multi-account pool, reference-style: a session token may be "T1,T2,T3"
 * (user-assembled in sessions.json) and the adapter rotates members per
 * request (xiaoY233/Kimi-Free-API tokenSplit behavior).
 */
export function splitTokenPool(token: string): string[] {
  return token
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/** Failures that justify rotating to another pool member. */
export function isRotatable(err: unknown): boolean {
  if (err instanceof AuthExpiredError) return true;
  if (err instanceof ProviderRequestError && err.status === 429) return true;
  return false;
}

/* ------------------------------------------------------------------ *
 * Fake client fingerprint (verified from reference)
 * ------------------------------------------------------------------ */

/** Analytics junk cookie exactly as generateCookie() builds it (±30 days). */
export function generateCookie(): string {
  const ts = Math.floor(Date.now() / 1000);
  const back = () => ts - Math.round(Math.random() * 2_592_000);
  const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join("");
  return [
    `Hm_lvt_358cae4815e85d48f7e8ab7f3680a74b=${back()}`,
    `_ga=GA1.1.${digits(10)}.${back()}`,
    `_ga_YXD8W70SZP=GS1.1.${back()}.1.1.${back()}.0.0.0`,
    `Hm_lpvt_358cae4815e85d48f7e8ab7f3680a74b=${back()}`,
  ].join("; ");
}

/** ~19-digit device id, reference recipe: Math.random()*999999999999999999 + 7e18. */
export function mshDeviceId(): string {
  return `${Math.random() * 999_999_999_999_999_999 + 7_000_000_000_000_000_000}`;
}

/** ~19-digit session id, reference recipe: Math.random()*99999999999999999 + 1.7e18. */
export function mshSessionId(): string {
  return `${Math.random() * 99_999_999_999_999_999 + 1_700_000_000_000_000_000}`;
}

function kimiTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** FAKE_HEADERS, lower-cased for clean merging in http(). */
export function fakeLegacyHeaders(): Record<string, string> {
  return {
    accept: "*/*",
    "accept-encoding": "gzip, deflate, br, zstd",
    "accept-language": "en-US,en;q=0.9",
    "cache-control": "no-cache",
    pragma: "no-cache",
    origin: KIMI_LEGACY_ORIGIN,
    cookie: generateCookie(),
    "r-timezone": kimiTimezone(),
    "sec-ch-ua": `"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"`,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": `"Windows"`,
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
    "user-agent": KIMI_UA_LEGACY,
    priority: "u=1, i",
    "x-msh-device-id": mshDeviceId(),
    "x-msh-platform": "web",
    "x-msh-session-id": mshSessionId(),
  };
}

/* ------------------------------------------------------------------ *
 * Message preparation (verified shapes)
 * ------------------------------------------------------------------ */

/** Wrap bare URLs exactly like the web client (helps upstream parsing). */
export function wrapUrlsToTags(content: string): string {
  return content.replace(
    /https?:\/\/(www\.)?[-a-zA-Z0-9@:%._+~#=]{2,256}\.[a-z]{2,6}\b([-a-zA-Z0-9@:%_+.~#?&//=]*)/gi,
    (url) => `<url id="" type="url" status="" title="" wc="">${url}</url>`,
  );
}

/**
 * Legacy path takes exactly ONE user message: this folds the transcript in.
 * Round 1: transparent concat. Round 2+: `${role}:${text}\n` lines with an
 * attention system message ("Focus on the user's latest message") injected before the last
 * entry (verified messagesPrepare behaviour).
 */
export function messagesPrepare(messages: ChatMessage[]): { role: "user"; content: string }[] {
  if (messages.length < 2) {
    let content = "";
    for (const m of messages) content += (m.role === "user" ? wrapUrlsToTags(m.content) : m.content) + "\n";
    return [{ role: "user", content }];
  }
  const withNotice = [...messages];
  withNotice.splice(withNotice.length - 1, 0, { role: "system", content: "Focus on the user's latest message" });
  let content = "";
  for (const m of withNotice) {
    content += `${m.role}:${m.role === "user" ? wrapUrlsToTags(m.content) : m.content}\n`;
  }
  return [{ role: "user", content }];
}

/**
 * Connect path accepts one user message. The reference drops all history —
 * we preserve rounds as role-prefixed lines so multi-turn still works.
 */
export function connectPrepare(messages: ChatMessage[]): string {
  if (messages.length === 0) return "";
  if (messages.length === 1) return messages[0].content;
  const withNotice = [...messages];
  withNotice.splice(withNotice.length - 1, 0, { role: "system", content: "Focus on the user's latest message" });
  return withNotice.map((m) => `${m.role}:${m.content}`).join("\n\n");
}

/* ------------------------------------------------------------------ *
 * Access-token cache (single-flight, 5 min TTL — verified semantics)
 * ------------------------------------------------------------------ */

interface TokenEntry {
  accessToken: string;
  refreshToken: string;
  userId: string;
  refreshTime: number;
}

const accessTokenMap = new Map<string, TokenEntry>();
const accessTokenQueue = new Map<string, Promise<TokenEntry>>();

export function clearKimiTokenCache(): void {
  accessTokenMap.clear();
  accessTokenQueue.clear();
}

function dropToken(refreshToken: string): void {
  accessTokenMap.delete(refreshToken);
  accessTokenQueue.delete(refreshToken);
}

/** Verified error mapping (checkResult in the reference). */
function checkResult(status: number, data: unknown, refreshToken: string): Record<string, unknown> | null {
  if (status === 401 || status === 403) {
    dropToken(refreshToken);
    throw new AuthExpiredError("kimi", `HTTP ${status} — refresh_token dead or forbidden, re-login`);
  }
  if (status === 429) {
    const d = data as { error_type?: unknown; message?: unknown } | null;
    const msg = d?.message ? String(d.message) : d?.error_type ? String(d.error_type) : "rate limited";
    throw new ProviderRequestError("kimi", `HTTP 429: ${msg}`, 429);
  }
  if (data == null) return null;
  const d = data as { error_type?: unknown; message?: unknown };
  if (typeof d.error_type !== "string") return data as Record<string, unknown>;
  if (d.error_type === "auth.token.invalid") {
    dropToken(refreshToken);
    throw new AuthExpiredError("kimi", "auth.token.invalid — refresh_token dead, re-login");
  }
  if (d.error_type === "chat.user_stream_pushing") {
    throw new ProviderRequestError("kimi", "chat.user_stream_pushing — another stream is already pushing", 409);
  }
  throw new ProviderRequestError(
    "kimi",
    `[请求kimi失败]: ${String(d.message ?? d.error_type)}`,
    status >= 400 ? status : undefined,
  );
}

async function requestToken(refreshToken: string): Promise<TokenEntry> {
  const headers = { ...fakeLegacyHeaders(), authorization: `Bearer ${refreshToken}` };
  const r1 = await http(`${KIMI_LEGACY_ORIGIN}/api/auth/token/refresh`, { headers, timeoutMs: 20_000 });
  const b1 = await r1.json().catch(() => null);
  const t = checkResult(r1.status, b1, refreshToken) as { access_token?: string; refresh_token?: string };
  if (!t?.access_token) throw new ProviderRequestError("kimi", "token/refresh returned no access_token");
  const r2 = await http(`${KIMI_LEGACY_ORIGIN}/api/user`, {
    headers: { ...headers, authorization: `Bearer ${t.access_token}` },
    timeoutMs: 20_000,
  });
  const b2 = await r2.json().catch(() => null);
  const u = checkResult(r2.status, b2, refreshToken) as { id?: string };
  if (!u?.id) throw new ProviderRequestError("kimi", "获取用户信息失败 (no user id)");
  const entry: TokenEntry = {
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? refreshToken,
    userId: String(u.id),
    refreshTime: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_EXPIRES,
  };
  accessTokenMap.set(refreshToken, entry);
  return entry;
}

async function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function acquireToken(refreshToken: string, signal?: AbortSignal): Promise<TokenEntry> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
  const cached = accessTokenMap.get(refreshToken);
  if (cached && Math.floor(Date.now() / 1000) <= cached.refreshTime) return cached;
  let pending = accessTokenQueue.get(refreshToken);
  if (!pending) {
    pending = requestToken(refreshToken).finally(() => accessTokenQueue.delete(refreshToken));
    accessTokenQueue.set(refreshToken, pending);
  }
  return awaitWithSignal(pending, signal);
}

/* ------------------------------------------------------------------ *
 * Legacy REST helpers
 * ------------------------------------------------------------------ */

async function legacyCall<T = Record<string, unknown>>(
  refreshToken: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  opts: { json?: unknown; signal?: AbortSignal; referer?: string } = {},
): Promise<T> {
  const { accessToken, userId } = await acquireToken(refreshToken, opts.signal);
  const resp = await http(`${KIMI_LEGACY_ORIGIN}${path}`, {
    method,
    auth: null,
    headers: {
      ...fakeLegacyHeaders(),
      authorization: `Bearer ${accessToken}`,
      "x-traffic-id": userId,
      ...(opts.referer ? { referer: opts.referer } : {}),
    },
    json: opts.json,
    signal: opts.signal,
    timeoutMs: 20_000,
  });
  const data = await resp.json().catch(() => null);
  return checkResult(resp.status, data, refreshToken) as T;
}

/** Random camo call, one of seven, as the reference fires before streaming. */
function fireCamo(fn: () => Promise<unknown>): void {
  void Promise.resolve()
    .then(fn)
    .catch(() => {});
}

function fireCamouflage(refreshToken: string, convId: string, model: string, sendMessages: { role: string; content: string }[]): void {
  const s = opts15s();
  fireCamo(async () => {
    const pick = Math.floor(Math.random() * 7);
    if (pick === 0) await legacyCall(refreshToken, "GET", "/api/user", { signal: s });
    else if (pick === 1) await legacyCall(refreshToken, "POST", "/api/user/usage", { json: { usage: ["kimiv", "math"] }, signal: s });
    else if (pick === 2) await legacyCall(refreshToken, "GET", "/api/chat_1m/user/status", { signal: s });
    else if (pick === 3) await legacyCall(refreshToken, "GET", "/api/kimi_mv/user/status", { signal: s });
    else if (pick === 4) await legacyCall(refreshToken, "POST", "/api/kimiplus/history", { signal: s });
    else if (pick === 5) await legacyCall(refreshToken, "POST", "/api/kimiplus/search", { json: { offset: 0, size: 20 }, signal: s });
    else await legacyCall(refreshToken, "POST", "/api/chat/list", { json: { offset: 0, size: 50 }, signal: s });
  });
  fireCamo(() =>
    legacyCall(refreshToken, "POST", `/api/chat/${convId}/pre-n2s`, {
      json: { is_pro_search: false, kimiplus_id: /^[0-9a-z]{20}$/.test(model) ? model : "kimi", messages: sendMessages, refs: [], use_search: model.includes("search") },
      signal: s,
    }),
  );
  fireCamo(() =>
    legacyCall(refreshToken, "POST", "/api/suggestion", {
      json: { offset: 0, page_referer: "chat", query: sendMessages[0]?.content?.replace("user:", "").replace("assistant:", "") ?? "", scene: "first_round", size: 10 },
      signal: s,
    }),
  );
  fireCamo(() =>
    legacyCall(refreshToken, "POST", `/api/chat/${convId}/token_size`, { json: { content: sendMessages[0]?.content ?? "", refs: [] }, signal: s }),
  );
}

function opts15s(): AbortSignal {
  return AbortSignal.timeout(15_000);
}

/* ------------------------------------------------------------------ *
 * Connect RPC frame codec
 * ------------------------------------------------------------------ */

/** [u8 flags=0][u32BE len][JSON] — verified wire shape. */
export function encodeConnectFrame(payload: unknown): Uint8Array {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  const out = new Uint8Array(5 + json.length);
  out[0] = 0;
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(1, json.length, false);
  out.set(json, 5);
  return out;
}

export interface ConnectMessage {
  op?: "set" | "append";
  eventOffset?: number;
  /** Block selector, e.g. "block.think" (reasoning) / "block.text" (content) */
  mask?: string;
  chat?: { id?: string; name?: string };
  message?: { id?: string; role?: string; status?: string };
  block?: {
    id?: string;
    text?: { content?: string; flags?: string };
    think?: { content?: string };
    multiStage?: { stages?: { name?: string; status?: string }[] };
  };
  heartbeat?: Record<string, never>;
  error?: { message?: string };
  done?: Record<string, never>;
}

/** kimi2api's thinking-stage marker on block.multiStage frames. */
export const KIMI_THINKING_STAGE = "STAGE_NAME_THINKING";

/**
 * Phase tracker for the Connect stream: which phase the current text deltas
 * belong to ("thinking" | "answer"). Code flow mirrors XxxXTeam/kimi2api
 * client.py `_extract_phase` (verified 2026-10-27).
 */
export function kimiPhase(msg: ConnectMessage, current: string | undefined): string | undefined {
  const stage = msg.block?.multiStage?.stages?.[0];
  if (stage?.name === KIMI_THINKING_STAGE) {
    return stage.status === "completed" ? "answer" : "thinking";
  }
  const flags = msg.block?.text?.flags;
  if (flags === "thinking" || flags === "answer") return flags;
  return current;
}

export interface KimiDelta {
  /** Carried-forward phase after this frame (undefined while unknown). */
  phase: string | undefined;
  /** Reasoning delta, when the frame targets the thinking channel. */
  reasoning?: string;
  /** Answer delta, when the frame targets the text channel in answer phase. */
  content?: string;
}

/**
 * Split a Connect frame into reasoning/content per the verified rules:
 * - mask containing "block.think" → reasoning from block.think.content;
 * - block.text with phase "thinking" (flags/multiStage/preceding frames) → reasoning;
 * - otherwise block.text.content → content.
 * heartbeat/done/error frames return only the phase.
 */
export function extractKimiDelta(msg: ConnectMessage, currentPhase: string | undefined): KimiDelta {
  const phase = kimiPhase(msg, currentPhase);
  if (msg.heartbeat) return { phase };
  const mask = msg.mask ?? "";
  if (mask.includes("block.think")) {
    const c = msg.block?.think?.content;
    return c ? { phase, reasoning: c } : { phase };
  }
  const c = msg.block?.text?.content;
  if (c) {
    return phase === "thinking" ? { phase, reasoning: c } : { phase, content: c };
  }
  return { phase };
}

/** Incremental binary-frame parser (the reference buffers everything; we don't). */
export async function* connectFrames(resp: Response, signal?: AbortSignal): AsyncGenerator<ConnectMessage> {
  if (!resp.body) return;
  const reader = resp.body.getReader();
  let buf = Buffer.alloc(0);
  try {
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buf = Buffer.concat([buf, value]);
      for (;;) {
        if (buf.length < 5) break;
        const flag = buf[0] ?? 0;
        const len = buf.readUInt32BE(1);
        if (buf.length < 5 + len) break;
        if (flag & 0x80) {
          // compressed payload (flag bit 7): skip without decoding (kimi2api rule)
          buf = buf.subarray(5 + len);
          continue;
        }
        const json = buf.subarray(5, 5 + len).toString("utf8");
        buf = buf.subarray(5 + len);
        try {
          yield JSON.parse(json) as ConnectMessage;
        } catch { /* skip malformed frame */ }
      }
      if (signal?.aborted) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* noop */ }
  }
}

/* ------------------------------------------------------------------ *
 * Provider definition
 * ------------------------------------------------------------------ */

export const kimiProvider: ProviderDefinition = {
  id: "kimi",
  name: "Kimi (kimi.ai)",
  loginUrl: "https://www.kimi.ai/",
  models: ["kimi", "kimi-silent", "kimi-search", "kimi-research", "kimi-k1", "kimi-math", "kimi-k2-thinking"],
  defaultModel: "kimi",
  notes:
    "Live chat verified 2026-12-26 via `--from-chrome`. " +
    "Session = localStorage 'refresh_token' (kimi.moonshot.cn, full features) or 'kimi-auth' cookie JWT " +
    "(www.kimi.com, basic chat). Model names are route words; a 20-char [0-9a-z] agent id is used as " +
    "kimiplus_id verbatim on the legacy path. ~30 long-text rounds / 3 h on free accounts. " +
    "Multi-account: set token to 'T1,T2,T3' (edit sessions.json) and the adapter rotates members per " +
    "request on 429/auth failures.",

  async isLoggedIn(page: BrowserPage): Promise<boolean> {
    const url = page.url();
    // The token refreshes against any of the three web origins (verified live:
    // kimi.moonshot.cn, www.kimi.ai and www.kimi.com share the session API).
    if (!/kimi\.moonshot\.cn|kimi\.ai|kimi\.com/.test(url)) return false;
    try {
      const raw = await page.evaluate(() => window.localStorage.getItem("refresh_token"));
      if (raw) return true;
    } catch { /* not on moonshot origin */ }
    try {
      const cookie = (await page.evaluate(() => document.cookie)) ?? "";
      if (/(?:^|;\s*)kimi-auth=/.test(cookie)) return true;
    } catch { /* cookie jar unreadable */ }
    return false;
  },

  async capture(page: BrowserPage): Promise<AuthData> {
    let refresh: string | null = null;
    let authJwt: string | null = null;
    try {
      const raw = await page.evaluate(() => window.localStorage.getItem("refresh_token"));
      if (raw) refresh = normalizeRefreshToken(raw);
    } catch { /* wrong origin */ }
    try {
      const cookie = (await page.evaluate(() => document.cookie)) ?? "";
      const m = /(?:^|;\s*)kimi-auth=([^;]+)/.exec(cookie);
      if (m?.[1]) authJwt = decodeURIComponent(m[1]);
    } catch { /* httpOnly or wrong origin */ }
    if (authJwt && detectTokenType(authJwt) !== "jwt") authJwt = null;

    // Prefer refresh_token: the legacy API has the complete feature set
    // (conversations, files, kimiplus agents); Connect/kimi-auth is basic chat.
    const token = refresh ?? authJwt;
    if (!token) {
      throw new Error(
        "kimi: no refresh_token (localStorage) or kimi-auth cookie found. " +
          "Log in at kimi.moonshot.cn, or copy the kimi-auth cookie from DevTools if it is httpOnly.",
      );
    }
    return {
      provider: "kimi",
      origin: detectTokenType(token) === "jwt" ? KIMI_CONNECT_ORIGIN : KIMI_LEGACY_ORIGIN,
      cookies: {},
      token,
      headers: {},
      meta: {
        tokenType: detectTokenType(token),
        alternate: refresh && authJwt ? authJwt : undefined,
      },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth): Promise<void> {
    const token = auth.token ?? "";
    if (!token) throw new AuthExpiredError("kimi", "no token on session");
    const type = detectTokenType(token);
    if (type === "jwt") {
      const p = kimiJwtPayload(token);
      if (p.app_id !== "kimi" || p.typ !== "access") {
        throw new AuthExpiredError("kimi", "kimi-auth JWT malformed");
      }
      if (typeof p.exp === "number" && p.exp * 1000 < Date.now()) {
        throw new AuthExpiredError("kimi", "JWT exp passed");
      }
      return;
    }
    // legacy: the refresh exchange IS the cheap probe (verified getTokenLiveStatus)
    try {
      await requestToken(token);
    } catch (err) {
      dropToken(token);
      throw err;
    }
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const pool = splitTokenPool(auth.token ?? "");
    if (pool.length === 0) throw new AuthExpiredError("kimi", "no token on session");
    // Mixed pools: prefer refresh_token members (legacy API has the complete
    // feature set) — same preference capture() applies to a single token.
    const members = pool.some((t) => detectTokenType(t) !== "jwt")
      ? pool.filter((t) => detectTokenType(t) !== "jwt")
      : pool;

    let pending = [...members];
    let lastErr: unknown;
    while (pending.length > 0) {
      const idx = Math.floor(Math.random() * pending.length);
      const tok = pending[idx] as string;
      pending = pending.filter((_, i) => i !== idx);
      let emitted = false;
      try {
        if (detectTokenType(tok) === "jwt") {
          for await (const c of chatConnect(tok, messages, opts)) {
            emitted = true;
            yield c;
          }
        } else {
          for await (const c of chatLegacy(tok, messages, opts)) {
            emitted = true;
            yield c;
          }
        }
        return;
      } catch (err) {
        lastErr = err;
        // rotate only while nothing was streamed (a partial stream must not
        // be duplicated) and only for member-level failures
        if (emitted || pending.length === 0 || !isRotatable(err)) throw err;
      }
    }
    throw lastErr;
  },
};

/* ------------------------------------------------------------------ *
 * Legacy streaming implementation
 * ------------------------------------------------------------------ */

interface LegacyStreamEvent {
  event?: string;
  text?: string;
  id?: string;
  msg?: { type?: string; title?: string; url?: string };
}

async function* chatLegacy(refreshToken: string, messages: ChatMessage[], opts: ChatOpts): AsyncGenerator<ChatChunk> {
  const model = opts.model || kimiProvider.defaultModel;
  const isMath = model.includes("math");
  const isSearch = model.includes("search") || opts.webSearch === true;
  const isResearch = model.includes("research");
  const isK1 = model.includes("k1");
  const kimiplusId = isK1 ? K1_KIMIPLUS_ID : /^[0-9a-z]{20}$/.test(model) ? model : "kimi";

  const { accessToken, userId } = await acquireToken(refreshToken, opts.signal);
  const baseHeaders = (): Record<string, string> => ({
    ...fakeLegacyHeaders(),
    authorization: `Bearer ${accessToken}`,
    "x-traffic-id": userId,
  });

  const existingConvId =
    typeof opts.conversationId === "string" && opts.conversationId.trim()
      ? opts.conversationId.trim()
      : undefined;
  const keepConversation =
    opts.keepConversation === true || (Boolean(existingConvId) && opts.keepConversation !== false);
  const emitSession = opts.keepConversation === true || Boolean(existingConvId);

  // 1) throwaway conversation unless reusing an existing one
  let convId = existingConvId;
  if (!convId) {
    const convData = await legacyCall<{ id?: string }>(refreshToken, "POST", "/api/chat", {
      json: { enter_method: "new_chat", is_example: false, kimiplus_id: /^[0-9a-z]{20}$/.test(model) ? model : "kimi", name: "未命名会话" },
      signal: opts.signal,
    });
    convId = convData?.id;
    if (!convId) throw new ProviderRequestError("kimi", "conversation create returned no id");
  }

  const turnMessages = existingConvId && messages.length > 0 ? [messages[messages.length - 1]!] : messages;
  const sendMessages = messagesPrepare(turnMessages);
  let segmentId = "";
  let lengthExceed = false;

  try {
    // 2) camouflage traffic (sponsor-style, errors swallowed — verified)
    if (!existingConvId) {
      fireCamouflage(refreshToken, convId, model, sendMessages);
    }

    // 3) research quota (verified blocking check)
    if (isResearch) {
      const u = await legacyCall<{ total?: number; used?: number }>(refreshToken, "GET", "/api/chat/research/usage", { signal: opts.signal });
      if (typeof u?.total === "number" && typeof u?.used === "number" && u.used >= u.total) {
        throw new ProviderRequestError("kimi", "探索版使用量已达到上限 (research quota exhausted)", 429);
      }
    }

    // 4) completion stream
    const resp = await http(`${KIMI_LEGACY_ORIGIN}/api/chat/${convId}/completion/stream`, {
      method: "POST",
      headers: { ...baseHeaders(), referer: `${KIMI_LEGACY_ORIGIN}/chat/${convId}` },
      json: {
        kimiplus_id: kimiplusId,
        messages: sendMessages,
        refs: [],
        refs_file: [],
        use_math: isMath,
        use_research: isResearch,
        use_search: isSearch,
        extend: { sidebar: true },
      },
      signal: opts.signal,
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => null);
      checkResult(resp.status, data, refreshToken);
      const t = JSON.stringify(data) ?? "";
      throw new ProviderRequestError("kimi", `completion/stream HTTP ${resp.status}: ${t.slice(0, 300)}`, resp.status, t);
    }

    // 5) parse events
    let webSearchCount = 0;
    let searchFlag = false;
    const promptLen = sendMessages[0]?.content?.length ?? 0;
    let emittedText = "";

    for await (const ev of sseEvents(resp, opts.signal)) {
      if (!ev.data) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(ev.data); } catch { continue; }
      const r = parsed as LegacyStreamEvent;

      if (r.event === "cmpl" && r.text) {
        if (searchFlag) {
          emittedText += "\n";
          yield { content: "\n" };
          searchFlag = false;
        }
        emittedText += r.text;
        yield { content: r.text };
      } else if (r.event === "req") {
        segmentId = r.id ?? "";
      } else if (r.event === "length") {
        lengthExceed = true; // streamed reference path does not auto-continue
      } else if (r.event === "search_plus" && r.msg?.type === "get_res") {
        webSearchCount += 1;
        searchFlag = true;
        const title = r.msg.title ?? "";
        const url = r.msg.url ?? "";
        const line = `【检索 ${webSearchCount}】 [${title}](${url})\n`;
        emittedText += line;
        yield { content: line, citations: [{ title, url }] };
      } else if (r.event === "all_done" || r.event === "error") {
        if (r.event === "error") {
          const notice = "\n[内容由于不合规被停止生成，我们换个话题吧]";
          emittedText += notice;
          yield { content: notice };
        }
        // usage is fabricated upstream-free (reference: 1/1/2; we use char counts)
        yield {
          content: "",
          usage: { prompt_tokens: promptLen, completion_tokens: emittedText.length, total_tokens: promptLen + emittedText.length },
        };
        break;
      }
    }
    if (emitSession) {
      yield {
        content: "",
        session: {
          conversationId: convId,
          ...(segmentId ? { parentMessageId: segmentId } : {}),
        },
      };
    }
  } finally {
    // 6) hide the conversation (async cleanup, errors ignored — verified) unless keeping it
    if (!keepConversation) {
      fireCamo(() => legacyCall(refreshToken, "DELETE", `/api/chat/${convId}`, { signal: opts15s() }));
    }
  }
  void segmentId; // continuation (action:'continue') intentionally not implemented for streams
  void lengthExceed;
}

/* ------------------------------------------------------------------ *
 * Connect RPC streaming implementation
 * ------------------------------------------------------------------ */

async function* chatConnect(jwt: string, messages: ChatMessage[], opts: ChatOpts): AsyncGenerator<ChatChunk> {
  const model = opts.model || kimiProvider.defaultModel;
  let scenario = "SCENARIO_K2";
  if (model.includes("search")) scenario = "SCENARIO_SEARCH";
  else if (model.includes("research")) scenario = "SCENARIO_RESEARCH";
  else if (model.includes("k1")) scenario = "SCENARIO_K1";
  const thinking = model.includes("thinking") || opts.thinking === true;

  const payload = kimiJwtPayload(jwt);
  const content = connectPrepare(messages);
  const requestData = {
    scenario,
    message: {
      role: "user",
      blocks: [{ message_id: "", text: { content } }],
      scenario,
    },
    options: { thinking },
  };

  const resp = await http(KIMI_CONNECT_URL, {
    method: "POST",
    body: encodeConnectFrame(requestData),
    headers: {
      "content-type": "application/connect+json",
      "connect-protocol-version": "1",
      "accept-language": "en-US,en;q=0.9",
      origin: KIMI_CONNECT_ORIGIN,
      referer: `${KIMI_CONNECT_ORIGIN}/`,
      "r-timezone": kimiTimezone(),
      "x-language": "en-US",
      "x-msh-platform": "web",
      "user-agent": KIMI_UA_CONNECT,
      authorization: `Bearer ${jwt}`,
      ...(payload.device_id ? { "x-msh-device-id": String(payload.device_id) } : {}),
      ...(payload.ssid ? { "x-msh-session-id": String(payload.ssid) } : {}),
      ...(payload.sub ? { "x-traffic-id": String(payload.sub) } : {}),
    },
    signal: opts.signal,
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    if (resp.status === 401 || resp.status === 403) {
      throw new AuthExpiredError("kimi", `Connect RPC ${resp.status}: ${t.slice(0, 200)}`);
    }
    throw new ProviderRequestError("kimi", `Connect RPC HTTP ${resp.status}: ${t.slice(0, 300)}`, resp.status, t);
  }

  let completionLen = 0;
  let phase: string | undefined;
  for await (const msg of connectFrames(resp, opts.signal)) {
    if (msg.error) {
      const m = msg.error.message ?? JSON.stringify(msg.error).slice(0, 200);
      throw new ProviderRequestError("kimi", `Connect stream error frame: ${m}`);
    }
    const d = extractKimiDelta(msg, phase);
    phase = d.phase;
    if (d.reasoning) yield { reasoning: d.reasoning };
    if (d.content) {
      completionLen += d.content.length;
      yield { content: d.content };
    }
    if (msg.done) {
      yield {
        content: "",
        usage: { prompt_tokens: content.length, completion_tokens: completionLen, total_tokens: content.length + completionLen },
      };
      return;
    }
    // heartbeat / chat / message metadata frames ignored
  }
}

type ChatOpts = import("../core/types.js").ChatOptions;
