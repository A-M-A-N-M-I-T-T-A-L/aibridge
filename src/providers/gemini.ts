/**
 * Provider: Gemini web app — https://gemini.google.com
 * Implemented from the wire spec in research/providers/gemini.md
 * (code-verified against HanaokaYuzu/Gemini-API master @ 2026-10-08 —
 * facts only, no code copied).
 *
 * Key facts:
 * - Auth: Google cookies `__Secure-1PSID` (+ `__Secure-1PSIDTS`) — httpOnly,
 *   so they reach the session via the login-flow jar merge, never document.cookie.
 * - Bootstrap: GET /app harvests `SNlM0e` (at), `cfb2h` (bl), `FdrFJe` (f.sid),
 *   `TuX5cc` (hl) from the page's embedded constants.
 * - Chat: POST …/assistant.lamda.BardFrontendService/StreamGenerate with an
 *   81-slot `f.req` array; the response is NOT SSE — it is an XSSI-prefixed
 *   body of length-prefixed frames (length counts UTF-16 code units) whose
 *   inner JSON carries the FULL cumulative text every frame (z.ai-style
 *   flicker: hold back a tail, emit only stable prefixes).
 * - Fatal stream errors surface at part[5][2][0][1][0] (1013/1037/1050/1052/1060);
 *   the account-status RPC reports 1016 = unauthenticated.
 * - v1 simplifications (documented in research §11): temporary-chat mode
 *   (slot 45 = 1, no server-side history) and conversation flattening for
 *   multi-turn gateway requests; metadata-based multi-turn is v2.
 */
import type { AuthData, ChatChunk, ChatMessage, ProviderDefinition } from "../core/types.js";
import { http } from "../core/http.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";

export const GEMINI_ORIGIN = "https://gemini.google.com";
export const STREAMGEN_PATH = "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
export const BATCHEXECUTE_PATH = "/_/BardChatUi/data/batchexecute";

export const geminiModels = [
  "gemini-auto",
  "gemini-helium",
  "gemini-neon",
  "gemini-flash",
  "gemini-pro",
  "gemini-flash-lite",
] as const;

/**
 * Live-verified model registry (otAQ7b @ boq_gemini-web-uiserver_20261218.13_p0, 2026-12-31)
 * plus legacy fallback entries (research §3.4). Carbon is account-locked (no ID exposed).
 */
export const GEMINI_MODEL_IDS: Record<string, { id: string; number: number; tail: number }> = {
  "gemini-auto": { id: "8c46e95b1a07cecc", number: 6, tail: 2 },
  "gemini-helium": { id: "56fdd199312815e2", number: 1, tail: 2 },
  "gemini-neon": { id: "e6fa609c3fa255c0", number: 3, tail: 2 },
  "gemini-pro": { id: "9d8ca3786ebdfbea", number: 3, tail: 1 },
  "gemini-flash": { id: "fbb127bbb056c959", number: 1, tail: 1 },
  "gemini-flash-lite": { id: "cf41b0e0dd7d53e5", number: 6, tail: 1 },
};

/**
 * Resolve Gemini thinking level code from `otAQ7b` policy (2026-12-31):
 *   1 = Low (fast & efficient), 4 = Medium (balanced depth), 2 = High (extra thorough).
 */
export function resolveGeminiThinkingLevel(opts: {
  thinking?: boolean;
  reasoning_effort?: unknown;
  reasoningEffort?: unknown;
}): number {
  const effort =
    typeof opts.reasoning_effort === "string"
      ? opts.reasoning_effort.trim().toLowerCase()
      : typeof opts.reasoningEffort === "string"
        ? opts.reasoningEffort.trim().toLowerCase()
        : "";
  if (effort === "high" || effort === "xhigh" || effort === "max") return 2;
  if (effort === "medium") return 4;
  if (effort === "low" || effort === "none" || effort === "minimal") return 1;
  return opts.thinking === true ? 2 : 1;
}

const STREAM_ERROR_CODES: Record<number, string> = {
  1013: "temporary upstream error — retry",
  1037: "usage limit exceeded for this model (quota bucket exhausted)",
  1050: "model inconsistent with conversation history",
  1052: "model header invalid / request structure outdated",
  1060: "IP temporarily blocked (region/proxy) — not auth expiry",
};

// ─── bootstrap ───────────────────────────────────────────────────────────────

export interface GeminiBoot {
  at: string;
  bl: string;
  fsid: string;
  hl: string;
  harvestedAt: number;
}

const bootCache = new Map<string, GeminiBoot>();
const BOOT_TTL_MS = 30 * 60_000;

export function resetGeminiBootCache(): void {
  bootCache.clear();
}

function pickConst(html: string, name: string): string {
  return new RegExp(`"${name}":"([^"]*)"`, "i").exec(html)?.[1] ?? "";
}

/** GET /app and harvest the page constants (research §2). Guests (no SNlM0e) ⇒ AuthExpiredError. */
export async function geminiBootstrap(auth: AuthData, signal?: AbortSignal): Promise<GeminiBoot> {
  const key = auth.cookies["__Secure-1PSID"] ?? "guest";
  const hit = bootCache.get(key);
  if (hit && Date.now() - hit.harvestedAt < BOOT_TTL_MS) return hit;
  const resp = await http(`${GEMINI_ORIGIN}/app`, {
    auth,
    headers: { "x-same-domain": "1", origin: GEMINI_ORIGIN, referer: `${GEMINI_ORIGIN}/` },
    timeoutMs: 30_000,
    signal,
  });
  if (resp.status === 401 || resp.status === 403) {
    throw new AuthExpiredError("gemini", `init GET /app HTTP ${resp.status}`);
  }
  if (resp.status === 429) {
    throw new ProviderRequestError("gemini", "init GET 429 — IP temporarily flagged; retry later or from another network", 429);
  }
  if (!resp.ok) throw new ProviderRequestError("gemini", `init GET /app HTTP ${resp.status}`, resp.status);
  const html = await resp.text();
  const at = pickConst(html, "SNlM0e");
  if (!at) throw new AuthExpiredError("gemini", "no SNlM0e on /app — Google session missing (log in with Google)");
  const boot: GeminiBoot = {
    at,
    bl: pickConst(html, "cfb2h") || "boq_bard-server_20260101.00_p0",
    fsid: pickConst(html, "FdrFJe"),
    hl: pickConst(html, "TuX5cc") || "en",
    harvestedAt: Date.now(),
  };
  bootCache.set(key, boot);
  return boot;
}

// ─── framing (NOT SSE — UTF-16 length-prefixed frames, research §4) ─────────

/**
 * Parse a complete XSSI-prefixed frame body into top-level parts.
 * Framing: `<N>\n<payload>` where **N counts payload + 2** — the serializer
 * bills both CRLF units but the wire carries LF only (verified live
 * 2026-10-29: prefixes 9477/57/26 over 9475/55/24-unit payloads). Slice the
 * payload at N-2 UTF-16 code units; N itself (not N-2) also bounds the frame.
 */
export function parseGeminiFrames(body: string): unknown[] {
  const s = body.startsWith(")]}'") ? body.slice(body.indexOf("\n") + 1) : body;
  const parts: unknown[] = [];
  let i = 0;
  while (i < s.length) {
    const nl = s.indexOf("\n", i);
    if (nl < 0) break;
    const n = Number.parseInt(s.slice(i, nl), 10);
    if (!Number.isFinite(n) || n <= 2) {
      i = nl + 1;
      continue;
    }
    const len = n - 2;
    if (nl + 1 + len > s.length) break; // incomplete trailing frame
    const payload = s.slice(nl + 1, nl + 1 + len);
    i = nl + 1 + len;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (Array.isArray(parsed)) {
        if (parsed.length > 0 && Array.isArray(parsed[0])) parts.push(...(parsed as unknown[]));
        else parts.push(parsed);
      }
    } catch {
      /* skip malformed frame */
    }
  }
  return parts;
}

/** Incremental reader for streaming frame bodies (prefix counts payload + 2). */
export class GeminiFrameReader {
  private buf = "";
  private stripped = false;

  /** Feed one decoded chunk; returns the top-level parts completed by it. */
  push(chunk: string): unknown[] {
    this.buf += chunk;
    if (!this.stripped) {
      if (this.buf.startsWith(")]}'")) {
        const nl = this.buf.indexOf("\n");
        if (nl < 0) return []; // prefix not fully arrived yet
        this.buf = this.buf.slice(nl + 1);
        this.stripped = true;
      } else if (this.buf.length >= 4) {
        this.stripped = true; // decided: no XSSI prefix
      }
    }
    const parts: unknown[] = [];
    let i = 0;
    for (;;) {
      const nl = this.buf.indexOf("\n", i);
      if (nl < 0) break;
      const n = Number.parseInt(this.buf.slice(i, nl), 10);
      if (!Number.isFinite(n) || n <= 2) {
        i = nl + 1;
        continue;
      }
      const len = n - 2;
      if (nl + 1 + len > this.buf.length) break;
      const payload = this.buf.slice(nl + 1, nl + 1 + len);
      const next = nl + 1 + len;
      try {
        const parsed = JSON.parse(payload) as unknown;
        if (Array.isArray(parsed)) {
          if (parsed.length > 0 && Array.isArray(parsed[0])) parts.push(...(parsed as unknown[]));
          else parts.push(parsed);
        }
      } catch {
        /* skip malformed frame */
      }
      i = next;
    }
    this.buf = this.buf.slice(i);
    return parts;
  }
}

/**
 * research §4: non-final frames can flicker with a transient `"\n```"` tail or
 * a stray `\`+marker` escape near the end — strip both before diffing.
 */
export function cleanGeminiText(s: string): string {
  return s.replace(/\n```$/, "").replace(/\\?\+[`*_~][\s\S]*$/, "");
}

/**
 * Cumulative-rewrite delta tracker (z.ai holdback pattern, research §4):
 * text arrives as a FULL rewrite per frame; emit only stable prefixes and
 * flush the tail when the candidate completes.
 */
export class GeminiDeltaTracker {
  private lastText = "";
  private lastReasoning = "";
  private sentContent = 0;
  private sentReasoning = 0;
  private hold: number;

  constructor(holdbackRunes = 24) {
    this.hold = holdbackRunes;
  }

  feed(text: string, reasoning: string): ChatChunk[] {
    this.lastText = cleanGeminiText(text);
    this.lastReasoning = reasoning;
    const out: ChatChunk[] = [];
    const cLimit = Math.max(0, this.lastText.length - this.hold);
    const rLimit = Math.max(0, this.lastReasoning.length - this.hold);
    // a shrink means the rewrite retracted text we already sent — clamp only
    if (this.lastText.length < this.sentContent) this.sentContent = this.lastText.length;
    if (this.lastReasoning.length < this.sentReasoning) this.sentReasoning = this.lastReasoning.length;
    if (cLimit > this.sentContent) {
      out.push({ content: this.lastText.slice(this.sentContent, cLimit) });
      this.sentContent = cLimit;
    }
    if (rLimit > this.sentReasoning) {
      out.push({ reasoning: this.lastReasoning.slice(this.sentReasoning, rLimit) });
      this.sentReasoning = rLimit;
    }
    return out;
  }

  flush(): ChatChunk[] {
    const out: ChatChunk[] = [];
    if (this.lastText.length > this.sentContent) {
      out.push({ content: this.lastText.slice(this.sentContent) });
      this.sentContent = this.lastText.length;
    }
    if (this.lastReasoning.length > this.sentReasoning) {
      out.push({ reasoning: this.lastReasoning.slice(this.sentReasoning) });
      this.sentReasoning = this.lastReasoning.length;
    }
    return out;
  }
}

// ─── request builders (exported for tests) ──────────────────────────────────

/** Flatten the OpenAI-style messages into one Gemini prompt (research §11). */
export function buildGeminiPrompt(messages: ChatMessage[]): string {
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

export function buildStreamFreq(opts: {
  prompt: string;
  hl: string;
  thinking?: boolean;
  thinkingLevel?: number;
  modelNumber?: number;
  slot59: string;
}): string {
  const arr: unknown[] = new Array(81).fill(null);
  arr[0] = [opts.prompt, 0, null, null, null, null, 0];
  arr[1] = [opts.hl];
  arr[2] = ["", "", "", null, null, null, null, null, null, ""]; // DEFAULT_METADATA (10 slots)
  arr[6] = [1];
  arr[7] = 1; // streaming flag
  arr[10] = 1;
  arr[11] = 0;
  arr[17] = [[0]];
  arr[18] = 0;
  arr[27] = 1;
  arr[30] = [4];
  arr[41] = [1];
  arr[45] = 1; // temporary chat — no server-side history
  arr[53] = 0;
  arr[59] = opts.slot59;
  arr[61] = [];
  arr[68] = 1;
  if (opts.modelNumber) arr[79] = opts.modelNumber;
  arr[80] = opts.thinkingLevel ?? (opts.thinking ? 2 : 1);
  return JSON.stringify([null, JSON.stringify(arr)]);
}

/** `x-goog-ext-525001261-jspb` header (research §3.4); null = let Google pick. */
export function buildModelHeader(
  model: string,
  thinking: boolean | number,
  sessionId: string,
): string | null {
  const mh = GEMINI_MODEL_IDS[model];
  if (!mh) return null;
  const level = typeof thinking === "number" ? thinking : thinking ? 2 : 1;
  const base: unknown[] = [1, null, null, null, mh.id, null, null, 0, [4, 5, 6, 8], null, null, mh.tail, null, null, mh.number];
  base.push(level);
  base.push(sessionId);
  return JSON.stringify(base);
}

// ─── account status (validate probe — research §5/§7) ───────────────────────

/** GET_USER_STATUS (rpcid otAQ7b) → status code at payload[14]. */
export async function geminiUserStatus(auth: AuthData, boot: GeminiBoot, signal?: AbortSignal): Promise<number> {
  const freq = JSON.stringify([[["otAQ7b", "[]", null, "generic"]]]);
  const q = new URLSearchParams({
    rpcids: "otAQ7b",
    hl: boot.hl,
    _reqid: "100001",
    rt: "c",
    "source-path": "/app",
    bl: boot.bl,
    ...(boot.fsid ? { "f.sid": boot.fsid } : {}),
  });
  const resp = await http(`${GEMINI_ORIGIN}${BATCHEXECUTE_PATH}?${q.toString()}`, {
    auth,
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded;charset=utf-8",
      origin: GEMINI_ORIGIN,
      referer: `${GEMINI_ORIGIN}/`,
      "x-same-domain": "1",
    },
    body: new URLSearchParams({ at: boot.at, "f.req": freq }).toString(),
    timeoutMs: 30_000,
    signal,
  });
  if (resp.status === 401 || resp.status === 403) throw new AuthExpiredError("gemini", `user-status HTTP ${resp.status}`);
  if (!resp.ok) throw new ProviderRequestError("gemini", `user-status HTTP ${resp.status}`, resp.status);
  const text = await resp.text();
  for (const part of parseGeminiFrames(text)) {
    const p = part as unknown[];
    if (!Array.isArray(p)) continue;
    if (p[1] === "otAQ7b" && typeof p[2] === "string") {
      const payload = JSON.parse(p[2]) as unknown[];
      // live wire (2026-10-29): the status code sits at payload[0] (1 = signed
      // in); payload[14] became the model catalog. Older captures keep [14].
      const first = payload[0];
      const code = typeof first === "number" ? first : payload[14];
      return typeof code === "number" ? code : -1;
    }
    if ((p[5] as unknown[] | undefined)?.[0] === 7) {
      throw new AuthExpiredError("gemini", "permission denied (unauthenticated)");
    }
  }
  throw new ProviderRequestError("gemini", "user-status payload not found in batchexecute response");
}

// ─── provider ────────────────────────────────────────────────────────────────

export const geminiProvider: ProviderDefinition = {
  id: "gemini",
  name: "Gemini (gemini.google.com)",
  loginUrl: "https://gemini.google.com/app",
  models: geminiModels,
  defaultModel: "gemini-auto",
  notes:
    "Live chat verified 2026-12-25 (stream + non-stream via `--from-chrome`). " +
    "Login IS a Google account — use `aibridge login gemini --from-chrome [port]` or `--cookie \"<Cookie header>\"`. " +
    "Cookies are httpOnly and sessions rotate ~40 min; re-capture with `--from-chrome` or `--cookie`.",

  async isLoggedIn(page) {
    const url = page.url();
    if (!url.includes("gemini.google.com")) return false;
    try {
      const ok = await page.evaluate(() =>
        fetch("/app", { credentials: "include" })
          .then((r) => r.text())
          .then((t) => t.includes('"SNlM0e"'))
          .catch(() => false),
      );
      if (ok === true) return true;
    } catch {
      /* fall through to the jar check */
    }
    // Fallback: the real cookie jar. SID/__Secure-1PSID only exist on a
    // signed-in Google session (verified live: a signed-out profile jar has
    // neither), which makes this the robust signal when the fetch probe
    // returns boilerplate (consent interstitial, regional wall, etc.).
    try {
      const jar = (await page.context?.().cookies?.("https://gemini.google.com/")) ?? [];
      const names = new Set(jar.filter((c) => c.expires < 0 || c.expires > Date.now() / 1000).map((c) => c.name));
      return names.has("__Secure-1PSID") || names.has("SID");
    } catch {
      return false;
    }
  },

  async capture(page) {
    // __Secure-1PSID* are httpOnly — document.cookie shows only the visible
    // cookies; login.ts merges the full jar restricted to gemini.google.com.
    const rawCookie = (await page.evaluate(() => document.cookie)) ?? "";
    const cookies: Record<string, string> = {};
    for (const part of rawCookie.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) cookies[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return {
      provider: "gemini",
      origin: GEMINI_ORIGIN,
      cookies,
      meta: {},
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth) {
    const boot = await geminiBootstrap(auth);
    const status = await geminiUserStatus(auth, boot);
    if (status === 1000 || status === 1) return; // 1000 classic wire / 1 live wire (2026-10-29)
    if (status === 1014 || status === 1016) throw new AuthExpiredError("gemini", `account status ${status} (unauthenticated)`);
    if (status === 1060) throw new ProviderRequestError("gemini", "location rejected (status 1060) — region-gated");
    throw new ProviderRequestError("gemini", `account status ${status} — see research/providers/gemini.md §5`);
  },

  async *chat(auth, messages, opts): AsyncGenerator<ChatChunk> {
    const model = opts.model || this.defaultModel;
    const thinkingLevel = resolveGeminiThinkingLevel(opts);
    const boot = await geminiBootstrap(auth, opts.signal);
    const sessionId = crypto.randomUUID().toUpperCase();
    const slot59 = crypto.randomUUID().toUpperCase();
    const reqid = 10000 + Math.floor(Math.random() * 90000);
    const prompt = buildGeminiPrompt(messages);

    const q = new URLSearchParams({
      hl: boot.hl,
      _reqid: String(reqid),
      rt: "c",
      bl: boot.bl,
      ...(boot.fsid ? { "f.sid": boot.fsid } : {}),
    });
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded;charset=utf-8",
      origin: GEMINI_ORIGIN,
      referer: `${GEMINI_ORIGIN}/`,
      "x-same-domain": "1",
      "x-goog-ext-73010989-jspb": "[0]",
      "x-goog-ext-73010990-jspb": "[0,0,0]",
      "x-goog-ext-525005358-jspb": JSON.stringify([slot59, 1]),
    };
    const mh = buildModelHeader(model, thinkingLevel, sessionId);
    if (mh) headers["x-goog-ext-525001261-jspb"] = mh;

    const resp = await http(`${GEMINI_ORIGIN}${STREAMGEN_PATH}?${q.toString()}`, {
      auth,
      method: "POST",
      headers,
      body: new URLSearchParams({
        at: boot.at,
        "f.req": buildStreamFreq({
          prompt,
          hl: boot.hl,
          thinkingLevel,
          modelNumber: GEMINI_MODEL_IDS[model]?.number,
          slot59,
        }),
      }).toString(),
      signal: opts.signal,
    });
    if (resp.status === 401 || resp.status === 403) throw new AuthExpiredError("gemini", `StreamGenerate HTTP ${resp.status}`);
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new ProviderRequestError("gemini", `StreamGenerate HTTP ${resp.status}: ${t.slice(0, 300)}`, resp.status, t);
    }
    if (!resp.body) throw new ProviderRequestError("gemini", "empty StreamGenerate body");

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    const frames = new GeminiFrameReader();
    const tracker = new GeminiDeltaTracker();
    let finished = false;
    try {
      while (!finished) {
        const { done, value } = await reader.read();
        if (done) break;
        const parts = frames.push(decoder.decode(value, { stream: true }));
        for (const part of parts) {
          const p = part as unknown[];
          if (!Array.isArray(p)) continue;
          // fatal error: part[5][2][0][1][0] (research §5)
          const fatal = p[5] as unknown[] | undefined;
          const fatalInner = fatal?.[2] as unknown[] | undefined;
          const fatalLeaf = fatalInner?.[0] as unknown[] | undefined;
          const code = fatalLeaf?.[1] as unknown[] | undefined;
          const errCode = code?.[0];
          if (typeof errCode === "number") {
            throw new ProviderRequestError(
              "gemini",
              `stream error ${errCode}: ${STREAM_ERROR_CODES[errCode] ?? "unknown"}`,
            );
          }
          const inner = p[2];
          if (typeof inner !== "string") continue;
          let pj: unknown[];
          try {
            pj = JSON.parse(inner) as unknown[];
          } catch {
            continue;
          }
          const cands = pj[4] as unknown[] | undefined;
          if (!Array.isArray(cands) || cands.length === 0) continue;
          const cand = cands[0] as unknown[];
          const text = (cand[1] as unknown[] | undefined)?.[0] as string | undefined;
          const thoughts = ((cand[37] as unknown[] | undefined)?.[0] as unknown[] | undefined)?.[0] as
            | string
            | undefined;
          for (const c of tracker.feed(text ?? "", thoughts ?? "")) yield c;
          if (((cand[8] as unknown[] | undefined)?.[0] as number | undefined) === 2) {
            finished = true;
            break;
          }
        }
      }
    } finally {
      // do NOT await cancel: on a not-fully-consumed body (we break at the
      // final frame) some stream impls never resolve cancel — release and move on
      void reader.cancel().catch(() => {});
    }
    for (const c of tracker.flush()) yield c;
  },
};
