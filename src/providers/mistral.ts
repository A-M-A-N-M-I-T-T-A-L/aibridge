/**
 * Provider: Mistral chat (chat.mistral.ai) — Work / Vibe web app.
 * Live-verified 2026-12-26 from a signed-in Brave session:
 *
 * - Auth = the `chat.mistral.ai` / `.mistral.ai` cookie jar (`csrftoken` is
 *   mirrored into the `x-csrftoken` header; `_cfuvid`, `cf_clearance`,
 *   `__cf_bm`, `ory_session_*`, ... are replayed verbatim).
 * - Chat: POST `/api/chat` with a single `content` part list, `mode:"create"`,
 *   `productType:"work"`, `model`, `incognito:true` and `clientPromptData`.
 *   The response is newline-delimited length-prefixed JSON:
 *     `<len>:{"json":{...}}` / `8:null`
 *   `bootstrap` frames describe the chat, `message` frames carry JSON-Patch
 *   `patches` over the assistant message (`replace /contentChunks` opens the
 *   chunk list, `append /contentChunks/<n>/text` streams text, `add
 *   /contentChunks/<n>` adds a chunk, `replace /generationStatus` ⇒
 *   `"success"` terminates). Chunks whose `_context.type === "reasoning"` map
 *   to the reasoning channel; the rest are content.
 * - Node/undici fetch is rejected by Cloudflare (`403` HTML "Just a moment"),
 *   so the adapter automatically falls back to a real headless Chromium context
 *   with the captured cookies injected (src/core/browser-http.ts). Plain Node
 *   fetch is tried first and works where the edge does not challenge.
 */
import type {
  AuthData,
  BrowserPage,
  ChatChunk,
  ChatMessage,
  ChatOptions,
  ProviderDefinition,
} from "../core/types.js";
import { http } from "../core/http.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";
import { browserFetch, type BrowserFetcher } from "../core/browser-http.js";

export const MISTRAL_ORIGIN = "https://chat.mistral.ai";
export const MISTRAL_WORK_URL = `${MISTRAL_ORIGIN}/work`;
export const MISTRAL_CHAT_URL = `${MISTRAL_ORIGIN}/api/chat`;
export const MISTRAL_TRPC_URL = `${MISTRAL_ORIGIN}/api/trpc`;
export const MISTRAL_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

/** Model aliases exposed by the Mistral Work web app / API (captured 2026-12-26). */
export const mistralModels = [
  "mistral-large-latest",
  "mistral-medium-latest",
  "mistral-small-latest",
  "mistral-mini-5-0-2",
  "magistral-medium-latest",
  "magistral-small-latest",
  "codestral-latest",
  "devstral-medium-latest",
] as const;

export const MISTRAL_DEFAULT_MODEL = "mistral-large-latest";

let browserTransport: BrowserFetcher = browserFetch;

/** Test hook: replace the headless-browser transport (pass null to restore). */
export function setMistralBrowserTransport(fn: BrowserFetcher | null): void {
  browserTransport = fn ?? browserFetch;
}

/* ------------------------------------------------------------------ *
 * Auth / request helpers
 * ------------------------------------------------------------------ */

export function mistralCsrfToken(auth: AuthData): string {
  if (auth.cookies["csrftoken"]) return auth.cookies["csrftoken"]!;
  const alt = Object.entries(auth.cookies).find(([k]) => k.startsWith("csrf_token_"));
  return alt?.[1] ?? "";
}

export function mistralHasSession(auth: AuthData): boolean {
  return Object.entries(auth.cookies).some(([k, v]) => /^ory_session_/.test(k) && Boolean(v));
}

/** Browser-consistent headers for the web chat API. */
export function mistralHeaders(auth: AuthData, extra: Record<string, string> = {}): Record<string, string> {
  const csrf = mistralCsrfToken(auth);
  return {
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
    origin: MISTRAL_ORIGIN,
    referer: MISTRAL_WORK_URL,
    ...(csrf ? { "x-csrftoken": csrf } : {}),
    ...extra,
  };
}

/** Read all cookies for a URL from a Playwright-like page, incl. httpOnly. */
async function readJar(page: BrowserPage, url: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const ctx = (
    page as unknown as {
      context?: () => { cookies?: (u?: string) => Promise<Array<{ name: string; value: string }>> };
    }
  ).context;
  if (typeof ctx === "function") {
    try {
      const jar = (await ctx.call(page).cookies?.(url)) ?? [];
      for (const c of jar) if (c?.name && typeof c.value === "string") out[c.name] = c.value;
    } catch {
      /* fall back to document.cookie */
    }
  }
  try {
    const raw = (await page.evaluate(() => document.cookie)) ?? "";
    for (const part of raw.split(/;\s*/)) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        const k = part.slice(0, eq).trim();
        if (!(k in out)) out[k] = part.slice(eq + 1).trim();
      }
    }
  } catch {
    /* page unreadable */
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Prompt / body
 * ------------------------------------------------------------------ */

/** Fold OpenAI-style messages into the single text content part the web app sends. */
export function buildMistralPrompt(messages: ChatMessage[]): string {
  if (messages.length === 0) return "";
  if (messages.length === 1) return messages[0]!.content;
  const labels: Record<string, string> = { system: "System", user: "User", assistant: "Assistant" };
  return messages.map((m) => `[${labels[m.role] ?? m.role}]\n${m.content}`).join("\n\n");
}

export interface MistralChatBodyInput {
  messages: ChatMessage[];
  model: string;
  stableAnonymousIdentifier?: string;
  userTimezone?: string;
  currentDate?: string;
  incognito?: boolean;
}

/** Exact POST /api/chat body captured from the web app. */
export function buildMistralChatBody(input: MistralChatBodyInput): Record<string, unknown> {
  const date = input.currentDate ?? new Date().toISOString().slice(0, 10);
  return {
    content: [{ type: "text", text: buildMistralPrompt(input.messages) }],
    mode: "create",
    productType: "work",
    model: input.model,
    stableAnonymousIdentifier: input.stableAnonymousIdentifier ?? "aibridge",
    features: [],
    incognito: input.incognito ?? true,
    files: [],
    clientPromptData: {
      currentDate: date,
      userTimezone: input.userTimezone ?? "UTC",
    },
    disabledFeatures: [],
  };
}

/* ------------------------------------------------------------------ *
 * Length-prefixed JSON line framing
 * ------------------------------------------------------------------ */

/** Parse one `<len>:<json>` line; returns undefined for blank/blank-ish lines. */
export function parseMistralFrameLine(line: string): unknown {
  const raw = line.replace(/\r$/, "").trim();
  if (!raw) return undefined;
  const idx = raw.indexOf(":");
  if (idx <= 0) return undefined;
  const prefix = raw.slice(0, idx);
  if (!/^\d+$/.test(prefix)) return undefined;
  try {
    return JSON.parse(raw.slice(idx + 1)) as unknown;
  } catch {
    return undefined;
  }
}

/** Parse a complete buffered response body into frames. */
export function* mistralFramesFromText(text: string): Generator<unknown> {
  for (const line of text.split(/\r?\n/)) {
    const frame = parseMistralFrameLine(line);
    if (frame !== undefined) yield frame;
  }
}

/** Incrementally parse a streamed response body line by line. */
export async function* mistralFramesFromResponse(resp: Response, signal?: AbortSignal): AsyncGenerator<unknown> {
  if (!resp.body) return;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const frame = parseMistralFrameLine(line);
        if (frame !== undefined) yield frame;
      }
    }
    const tail = parseMistralFrameLine(buf);
    if (tail !== undefined) yield tail;
  } finally {
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      /* noop */
    }
  }
}

/* ------------------------------------------------------------------ *
 * Message patch state machine
 * ------------------------------------------------------------------ */

type Channel = "content" | "reasoning";

interface PatchState {
  chunkChannel: Map<number, Channel>;
  chunkText: Map<number, string>;
  contentText: string;
  terminal: boolean;
}

function newPatchState(): PatchState {
  return { chunkChannel: new Map(), chunkText: new Map(), contentText: "", terminal: false };
}

function channelOfValue(value: unknown): Channel {
  if (value && typeof value === "object") {
    const ctx = (value as { _context?: { type?: unknown } })._context;
    if (ctx && ctx.type === "reasoning") return "reasoning";
  }
  return "content";
}

function chunkDelta(channel: Channel, delta: string): ChatChunk | null {
  if (!delta) return null;
  return channel === "reasoning" ? { reasoning: delta } : { content: delta };
}

/** Diff a new snapshot of a stream against what was already emitted (append-only). */
function snapshotDelta(prev: string, next: string): string {
  if (!next || next === prev) return "";
  if (next.startsWith(prev)) return next.slice(prev.length);
  if (prev.startsWith(next)) return ""; // lagging snapshot
  return next; // rewritten; upstream gave us no way to retract
}

/**
 * Apply one `message` frame's JSON-Patch list and return the text deltas.
 * Exported for unit tests.
 */
export function applyMistralPatchFrame(state: PatchState, patches: unknown[]): ChatChunk[] {
  const out: ChatChunk[] = [];
  for (const raw of patches) {
    if (!raw || typeof raw !== "object") continue;
    const patch = raw as { op?: unknown; path?: unknown; value?: unknown };
    const op = typeof patch.op === "string" ? patch.op : "";
    const path = typeof patch.path === "string" ? patch.path : "";

    if (path === "/" && op === "replace") {
      state.chunkChannel.clear();
      state.chunkText.clear();
      state.contentText = "";
      continue;
    }

    if (path === "/contentChunks" && (op === "replace" || op === "add")) {
      const arr = Array.isArray(patch.value) ? patch.value : [];
      arr.forEach((entry, i) => {
        if (!entry || typeof entry !== "object") return;
        const chunk = entry as { text?: unknown };
        const ch = channelOfValue(entry);
        state.chunkChannel.set(i, ch);
        const next = typeof chunk.text === "string" ? chunk.text : "";
        const prev = state.chunkText.get(i) ?? "";
        state.chunkText.set(i, next);
        const delta = snapshotDelta(prev, next);
        const c = chunkDelta(ch, delta);
        if (c) out.push(c);
      });
      continue;
    }

    const chunkTextAppend = /^\/contentChunks\/(\d+)\/text$/.exec(path);
    if (chunkTextAppend) {
      const idx = Number(chunkTextAppend[1]);
      if (op === "append" && typeof patch.value === "string") {
        const prev = state.chunkText.get(idx) ?? "";
        state.chunkText.set(idx, prev + patch.value);
        const c = chunkDelta(state.chunkChannel.get(idx) ?? "content", patch.value);
        if (c) out.push(c);
      } else if (op === "replace" && typeof patch.value === "string") {
        const prev = state.chunkText.get(idx) ?? "";
        state.chunkText.set(idx, patch.value);
        const c = chunkDelta(state.chunkChannel.get(idx) ?? "content", snapshotDelta(prev, patch.value));
        if (c) out.push(c);
      }
      continue;
    }

    const chunkContext = /^\/contentChunks\/(\d+)\/_context(?:\/type)?$/.exec(path);
    if (chunkContext) {
      const idx = Number(chunkContext[1]);
      if (patch.value === "reasoning" || (patch.value && typeof patch.value === "object" && (patch.value as { type?: unknown }).type === "reasoning")) {
        state.chunkChannel.set(idx, "reasoning");
      } else if (patch.value === "content" || (patch.value && typeof patch.value === "object" && (patch.value as { type?: unknown }).type === "content")) {
        state.chunkChannel.set(idx, "content");
      }
      continue;
    }

    const chunkEntry = /^\/contentChunks\/(\d+)$/.exec(path);
    if (chunkEntry && (op === "add" || op === "replace")) {
      const idx = Number(chunkEntry[1]);
      const entry = patch.value;
      if (!entry || typeof entry !== "object") continue;
      const ch = channelOfValue(entry);
      state.chunkChannel.set(idx, ch);
      const next = typeof (entry as { text?: unknown }).text === "string" ? (entry as { text: string }).text : "";
      const prev = state.chunkText.get(idx) ?? "";
      state.chunkText.set(idx, next);
      const c = chunkDelta(ch, snapshotDelta(prev, next));
      if (c) out.push(c);
      continue;
    }

    if (path === "/content" && (op === "replace" || op === "append")) {
      if (typeof patch.value === "string") {
        if (op === "append") {
          state.contentText += patch.value;
          const c = chunkDelta("content", patch.value);
          if (c) out.push(c);
        } else {
          const prev = state.contentText;
          state.contentText = patch.value;
          const c = chunkDelta("content", snapshotDelta(prev, patch.value));
          if (c) out.push(c);
        }
      }
      continue;
    }

    if (path === "/generationStatus" && (op === "replace" || op === "add")) {
      state.terminal = true;
      if (patch.value === "error") {
        throw new ProviderRequestError("mistral", "generation failed (generationStatus=error)");
      }
      continue;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Provider definition
 * ------------------------------------------------------------------ */

function isCloudflareHtml(resp: Response): boolean {
  if (resp.status !== 403 && resp.status !== 503) return false;
  return /text\/html/i.test(resp.headers.get("content-type") ?? "");
}

async function callBrowserTransport(
  opts: Parameters<BrowserFetcher>[0],
  signal?: AbortSignal,
): ReturnType<BrowserFetcher> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
  const reqOpts = signal ? ({ ...opts, signal } as Parameters<BrowserFetcher>[0]) : opts;
  if (!signal) return browserTransport(reqOpts);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    browserTransport(reqOpts).then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function* chatFrames(frames: AsyncIterable<unknown> | Iterable<unknown>): AsyncGenerator<ChatChunk> {
  const state = newPatchState();
  for await (const frame of frames as AsyncIterable<unknown>) {
    if (frame === null || frame === undefined) return;
    if (typeof frame !== "object") continue;
    const f = frame as Record<string, unknown>;
    if (f.category === "rate_limit") {
      throw new ProviderRequestError("mistral", `rate limited: ${JSON.stringify(f).slice(0, 200)}`, 429, JSON.stringify(f));
    }
    if (f.error) {
      const msg = typeof f.error === "string" ? f.error : JSON.stringify(f.error).slice(0, 300);
      throw new ProviderRequestError("mistral", `stream error: ${msg}`);
    }
    const data = (f.json ?? f.data ?? f) as Record<string, unknown>;
    if (!data || typeof data !== "object") continue;
    if (data.type === "bootstrap") continue;
    if (Array.isArray(data.patches)) {
      const chunks = applyMistralPatchFrame(state, data.patches);
      for (const c of chunks) yield c;
      if (state.terminal) return;
    }
    if (typeof data.generationStatus === "string") {
      if (data.generationStatus === "error") {
        throw new ProviderRequestError("mistral", "generation failed (generationStatus=error)");
      }
      if (data.generationStatus === "success") return;
    }
  }
}

export const mistralProvider: ProviderDefinition = {
  id: "mistral",
  name: "Mistral (chat.mistral.ai)",
  loginUrl: MISTRAL_WORK_URL,
  models: mistralModels,
  defaultModel: MISTRAL_DEFAULT_MODEL,
  notes:
    "Live chat verified 2026-12-26 via `--from-chrome` + browser-context fallback. " +
    "Mistral Work/Vibe web app. Capture the chat.mistral.ai cookie jar with " +
    "`aibridge login mistral --from-chrome [port]` (`csrftoken` is also sent as x-csrftoken). " +
    "Node fetch is Cloudflare-403, so chat transparently falls back to a headless Chromium " +
    "context with the captured cookies injected.",

  async isLoggedIn(page: BrowserPage): Promise<boolean> {
    if (!/chat\.mistral\.ai/.test(page.url())) return false;
    try {
      const jar = await readJar(page, `${MISTRAL_ORIGIN}/work`);
      if (!mistralHasSession({ provider: "mistral", origin: MISTRAL_ORIGIN, cookies: jar, capturedAt: "" })) {
        return false;
      }
      // Confirm the session server-side through the web tRPC user endpoint.
      const ok = await page.evaluate(() =>
        fetch("/api/trpc/version.current?batch=1&input=%7B%220%22%3A%7B%22json%22%3Anull%7D%7D", {
          credentials: "include",
        })
          .then((r) => r.ok)
          .catch(() => false),
      );
      return ok === true;
    } catch {
      return false;
    }
  },

  async capture(page: BrowserPage): Promise<AuthData> {
    const jar = await readJar(page, `${MISTRAL_ORIGIN}/work`);
    if (!jar["csrftoken"] && !Object.keys(jar).some((k) => k.startsWith("csrf_token_"))) {
      throw new Error(
        "mistral: no csrftoken cookie in the chat.mistral.ai jar — sign in at https://chat.mistral.ai/work, " +
          "then re-run aibridge login mistral",
      );
    }
    return {
      provider: "mistral",
      origin: MISTRAL_ORIGIN,
      cookies: jar,
      headers: {},
      meta: { userTimezone: "UTC" },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth: AuthData): Promise<void> {
    if (!auth.cookies["csrftoken"] && !Object.keys(auth.cookies).some((k) => k.startsWith("csrf_token_"))) {
      throw new AuthExpiredError("mistral", "no csrftoken cookie on session — re-run aibridge login mistral");
    }
    if (!mistralHasSession(auth)) {
      throw new AuthExpiredError("mistral", "no ory_session cookie on session — re-run aibridge login mistral");
    }
    const headers = mistralHeaders(auth, { accept: "application/json" });
    const url = `${MISTRAL_TRPC_URL}/version.current?batch=1&input=%7B%220%22%3A%7B%22json%22%3Anull%7D%7D`;
    const resp = await http(url, { auth, headers, timeoutMs: 20_000 });
    if (isCloudflareHtml(resp)) {
      await resp.text().catch(() => "");
    } else {
      if (resp.status === 401 || resp.status === 403) {
        throw new AuthExpiredError("mistral", `version.current HTTP ${resp.status}`);
      }
      if (!resp.ok) {
        const t = await resp.text().catch(() => "");
        throw new ProviderRequestError("mistral", `version.current HTTP ${resp.status}: ${t.slice(0, 200)}`, resp.status, t);
      }
      return;
    }
    // Node fetch is Cloudflare-403 here; confirm via the browser context instead.
    const res = await browserTransport({
      origin: MISTRAL_ORIGIN,
      pagePath: "/work",
      cookies: auth.cookies,
      userAgent: auth.headers?.["user-agent"] ?? MISTRAL_UA,
      timeoutMs: 45_000,
      request: { url, method: "GET", headers },
    });
    if (res.status === 401 || res.status === 403) {
      throw new AuthExpiredError("mistral", `version.current HTTP ${res.status}`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProviderRequestError("mistral", `version.current HTTP ${res.status}: ${res.text.slice(0, 200)}`, res.status, res.text);
    }
  },

  async *chat(auth: AuthData, messages: ChatMessage[], opts: ChatOptions): AsyncGenerator<ChatChunk> {
    if (!auth.cookies["csrftoken"] && !Object.keys(auth.cookies).some((k) => k.startsWith("csrf_token_"))) {
      throw new AuthExpiredError("mistral", "no csrftoken cookie on session — re-run aibridge login mistral");
    }
    if (!mistralHasSession(auth)) {
      throw new AuthExpiredError("mistral", "no ory_session cookie on session — re-run aibridge login mistral");
    }
    const model = opts.model || this.defaultModel;
    const body = buildMistralChatBody({
      messages,
      model,
      stableAnonymousIdentifier:
        typeof auth.meta?.["stableAnonymousIdentifier"] === "string" ? (auth.meta["stableAnonymousIdentifier"] as string) : undefined,
      userTimezone: typeof auth.meta?.["userTimezone"] === "string" ? (auth.meta["userTimezone"] as string) : undefined,
    });
    const headers = mistralHeaders(auth, {
      accept: "text/event-stream, application/json",
      "content-type": "application/json",
    });

    const resp = await http(MISTRAL_CHAT_URL, {
      auth,
      method: "POST",
      headers,
      json: body,
      timeoutMs: 300_000,
      signal: opts.signal,
    });

    if (isCloudflareHtml(resp)) {
      await resp.text().catch(() => "");
      const result = await callBrowserTransport(
        {
          origin: MISTRAL_ORIGIN,
          pagePath: "/work",
          cookies: auth.cookies,
          userAgent: auth.headers?.["user-agent"] ?? MISTRAL_UA,
          timeoutMs: 300_000,
          request: { url: MISTRAL_CHAT_URL, method: "POST", headers, body: JSON.stringify(body) },
        },
        opts.signal,
      );
      if (result.status === 401 || result.status === 403) {
        throw new AuthExpiredError("mistral", `/api/chat HTTP ${result.status}: ${result.text.slice(0, 200)}`);
      }
      if (result.status === 429) {
        throw new ProviderRequestError("mistral", `rate limited (429): ${result.text.slice(0, 200)}`, 429, result.text);
      }
      if (result.status < 200 || result.status >= 300) {
        throw new ProviderRequestError(
          "mistral",
          `/api/chat HTTP ${result.status}: ${result.text.slice(0, 300)}`,
          result.status,
          result.text,
        );
      }
      yield* chatFrames(mistralFramesFromText(result.text));
      return;
    }

    if (resp.status === 401 || resp.status === 403) {
      const t = await resp.text().catch(() => "");
      throw new AuthExpiredError("mistral", `/api/chat HTTP ${resp.status}: ${t.slice(0, 200)}`);
    }
    if (resp.status === 429) {
      const t = await resp.text().catch(() => "");
      throw new ProviderRequestError("mistral", `rate limited (429): ${t.slice(0, 200)}`, 429, t);
    }
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new ProviderRequestError("mistral", `/api/chat HTTP ${resp.status}: ${t.slice(0, 300)}`, resp.status, t);
    }
    if (!resp.body) throw new ProviderRequestError("mistral", "/api/chat returned an empty body");
    yield* chatFrames(mistralFramesFromResponse(resp, opts.signal));
  },
};
