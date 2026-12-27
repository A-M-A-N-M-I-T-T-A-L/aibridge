/**
 * Provider: Perplexity web (www.perplexity.ai).
 * Implemented from the code-verified spec in research/providers/perplexity.md.
 *
 * - Auth = full www.perplexity.ai cookie jar: `__Secure-next-auth.session-token`
 *   is the credential, `next-auth.csrf-token` rides along. `isLoggedIn` and
 *   `validate` both use GET /api/auth/session (user non-null).
 * - Chat = POST /rest/sse/perplexity_ask with the single `query_str` JSON blob
 *   {instructions[], history[[role,text]], query}, `search_focus:"internet"`,
 *   `use_schematized_api:true`. SSE frames carry `blocks[]`: `ask_text` or
 *   `ask_text_0_markdown` markdown blocks (pin the first seen), `diff_block`
 *   JSON-Patches over the live `workflow_block`, `pro_search_steps`/`plan` →
 *   reasoning, `web_results` → citations. Citations `[n]` are stripped from
 *   content. Terminates on `final` / `text_completed` / `final_sse_message` /
 *   `event: end_of_stream`.
 * - Cloudflare fronts the ask endpoint; plain Node fetch is tried first and a
 *   headless Chromium context (src/core/browser-http.ts) is used as fallback.
 * - Documents/live quota are Cloudflare-gated and intentionally unsupported.
 */
import { randomUUID } from "node:crypto";
import type {
  AuthData,
  BrowserPage,
  ChatChunk,
  ChatMessage,
  ChatOptions,
  ProviderDefinition,
} from "../core/types.js";
import { http } from "../core/http.js";
import { sseEvents, type SseEvent } from "../core/sse.js";
import { AuthExpiredError, ProviderRequestError } from "../core/errors.js";
import { browserFetch, type BrowserFetcher } from "../core/browser-http.js";

export const PERPLEXITY_ORIGIN = "https://www.perplexity.ai";
export const PERPLEXITY_SESSION_URL = `${PERPLEXITY_ORIGIN}/api/auth/session`;
export const PERPLEXITY_ASK_URL = `${PERPLEXITY_ORIGIN}/rest/sse/perplexity_ask`;
export const PERPLEXITY_MODELS_URL = `${PERPLEXITY_ORIGIN}/rest/models/config/v2`;
export const PERPLEXITY_COOKIE_SESSION = "__Secure-next-auth.session-token";
export const PERPLEXITY_COOKIE_CSRF = "next-auth.csrf-token";
export const PERPLEXITY_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

/** Public/internal `model_preference` aliases exposed by `/rest/models/config/v2` (2026-12-26). */
export const perplexityModels = [
  "pplx_pro",
  "pplx_pro_upgraded",
  "turbo",
  "pplx_alpha",
  "pplx_reasoning",
  "gpt56_terra",
  "gpt56_terra_thinking",
  "gpt56_sol",
  "gpt56_sol_thinking",
  "claude50sonnet",
  "claude50sonnetthinking",
  "claude48opus",
  "claude48opusthinking",
  "gemini31pro_high",
  "gemini38flash",
  "grok46low",
  "grok46medium",
  "kimik3",
  "kimik3thinking",
  "glm_5_3_thinking",
] as const;

export const PERPLEXITY_DEFAULT_MODEL = "pplx_pro";

let browserTransport: BrowserFetcher = browserFetch;

/** Test hook: replace the headless-browser transport (pass null to restore). */
export function setPerplexityBrowserTransport(fn: BrowserFetcher | null): void {
  browserTransport = fn ?? browserFetch;
}

/* ------------------------------------------------------------------ *
 * Auth / headers
 * ------------------------------------------------------------------ */

export type PerplexityTier = "free" | "pro" | "max" | "unknown";

/** Reimplementation of the reference tier normalization (research §2.1). */
export function normalizePerplexityTier(user: Record<string, unknown> | null | undefined): PerplexityTier {
  if (!user) return "unknown";
  const str = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
  const st = str(user.subscription_tier);
  const pt = str(user.payment_tier);
  const status = str(user.subscription_status);
  const source = str(user.subscription_source);
  if (st === "max" || pt === "max") return "max";
  if (st === "pro") return "pro";
  if ((status === "active" || status === "trialing") && pt && !pt.startsWith("free")) return "pro";
  if (st === "free" || pt.startsWith("free") || status === "none" || source === "none") return "free";
  return "unknown";
}

export function perplexityHasSession(auth: AuthData): boolean {
  return Boolean(auth.cookies[PERPLEXITY_COOKIE_SESSION]);
}

export function perplexityHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    accept: "text/event-stream, application/json",
    "accept-language": "en-US,en;q=0.9",
    "cache-control": "no-cache",
    pragma: "no-cache",
    origin: PERPLEXITY_ORIGIN,
    referer: `${PERPLEXITY_ORIGIN}/`,
    ...extra,
  };
}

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
 * Request body
 * ------------------------------------------------------------------ */

/**
 * Perplexity takes ONE `query_str` string. Fold the OpenAI transcript into the
 * pplx-proxy JSON shape: {instructions: string[], history: [[role, text]...], query}.
 */
export function buildPerplexityQueryStr(messages: ChatMessage[]): string {
  const instructions: string[] = [];
  const history: [string, string][] = [];
  let query = "";
  let queryIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user") {
      queryIndex = i;
      break;
    }
  }
  if (queryIndex < 0) {
    query = messages[messages.length - 1]?.content ?? "";
    queryIndex = messages.length - 1;
  } else {
    query = messages[queryIndex]!.content;
  }
  for (let i = 0; i < messages.length; i++) {
    if (i === queryIndex) continue;
    const m = messages[i]!;
    if (m.role === "system") instructions.push(m.content);
    else if (i < queryIndex || queryIndex < 0) history.push([m.role, m.content]);
  }
  return JSON.stringify({ instructions, history, query });
}

export interface PerplexityAskBodyInput {
  messages: ChatMessage[];
  model: string;
  timezone?: string;
  webSearch?: boolean;
  incognito?: boolean;
}

const SUPPORTED_BLOCK_USE_CASES = [
  "answer_modes",
  "media_items",
  "knowledge_cards",
  "inline_entity_cards",
  "place_widgets",
  "finance_widgets",
  "sports_widgets",
  "shopping_widgets",
  "search_result_widgets",
];

export function buildPerplexityAskBody(input: PerplexityAskBodyInput): Record<string, unknown> {
  const model = input.model || PERPLEXITY_DEFAULT_MODEL;
  return {
    query_str: buildPerplexityQueryStr(input.messages),
    params: {
      attachments: [],
      frontend_context_uuid: randomUUID(),
      frontend_uuid: randomUUID(),
      is_incognito: input.incognito ?? true,
      language: "en-US",
      mode: model === "pplx_alpha" ? "research" : "copilot",
      model_preference: model,
      source: "default",
      sources: ["web"],
      search_focus: "internet",
      search_recency_filter: null,
      timezone: input.timezone ?? "UTC",
      client_coordinates: null,
      version: "2.18",
      visitor_id: randomUUID(),
      user_nextauth_id: randomUUID(),
      prompt_source: "user",
      query_source: "home",
      browser_history_summary: [],
      is_related_query: false,
      is_sponsored: false,
      is_nav_suggestions_disabled: false,
      use_schematized_api: true,
      send_back_text_in_streaming_api: false,
      supported_block_use_cases: SUPPORTED_BLOCK_USE_CASES,
      skip_search_enabled: input.webSearch === false,
      local_search_enabled: false,
    },
  };
}

/* ------------------------------------------------------------------ *
 * SSE framing
 * ------------------------------------------------------------------ */

export function* sseTextEvents(text: string): Generator<SseEvent> {
  let event: string | undefined;
  let id: string | undefined;
  for (const lineRaw of text.split("\n")) {
    const line = lineRaw.replace(/\r$/, "");
    if (line.startsWith("data:")) {
      yield { data: line.slice(5).trim(), ...(event ? { event } : {}), ...(id ? { id } : {}) };
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("id:")) {
      id = line.slice(3).trim();
    } else if (line === "") {
      event = undefined;
      id = undefined;
    }
  }
}

/* ------------------------------------------------------------------ *
 * Citation / text helpers
 * ------------------------------------------------------------------ */

/** Strip inline `[1]` `[12]` markers from answer text. */
export function stripPerplexityCitations(text: string): string {
  return text.replace(/\[\d{1,2}\]/g, "");
}

function longer(a: string, b: unknown): string {
  if (typeof b !== "string") return a;
  return b.length > a.length ? b : a;
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function citationList(raw: unknown): { title: string; url: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { title: string; url: string }[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    const url = asString(it.url);
    if (!url) continue;
    const title = asString(it.name) || asString(it.title) || url;
    out.push({ title, url });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * JSON-Patch (RFC 6902 subset) for diff_block
 * ------------------------------------------------------------------ */

function pointerTokens(path: string): string[] {
  if (!path || path === "/") return [];
  return path
    .split("/")
    .slice(1)
    .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function deepClone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Apply add/replace/remove patches to a cloned document. Exported for tests. */
export function applyJsonPatch(doc: unknown, patches: unknown[]): unknown {
  let root: unknown = doc === undefined ? {} : deepClone(doc);
  for (const raw of patches) {
    if (!raw || typeof raw !== "object") continue;
    const patch = raw as { op?: unknown; path?: unknown; value?: unknown };
    const op = typeof patch.op === "string" ? patch.op : "";
    const path = typeof patch.path === "string" ? patch.path : "";
    const tokens = pointerTokens(path);
    if (tokens.length === 0) {
      if (op === "replace" || op === "add") root = deepClone(patch.value);
      else if (op === "remove") root = undefined;
      continue;
    }
    let parent: any = root;
    for (let i = 0; i < tokens.length - 1; i++) {
      const key = tokens[i]!;
      if (parent == null || typeof parent !== "object") {
        parent = null;
        break;
      }
      parent = parent[key];
    }
    if (parent == null || typeof parent !== "object") continue;
    const last = tokens[tokens.length - 1]!;
    if (Array.isArray(parent)) {
      if (op === "add") {
        const idx = last === "-" ? parent.length : Number(last);
        if (Number.isInteger(idx) && idx >= 0 && idx <= parent.length) {
          parent.splice(idx, 0, deepClone(patch.value));
        }
      } else if (op === "replace") {
        const idx = Number(last);
        if (Number.isInteger(idx) && idx >= 0 && idx < parent.length) parent[idx] = deepClone(patch.value);
      } else if (op === "remove") {
        const idx = Number(last);
        if (Number.isInteger(idx) && idx >= 0 && idx < parent.length) parent.splice(idx, 1);
      }
    } else {
      if (op === "add" || op === "replace") parent[last] = deepClone(patch.value);
      else if (op === "remove") delete parent[last];
    }
  }
  return root;
}

function extractWorkflowText(workflow: unknown): string {
  if (!workflow || typeof workflow !== "object") return "";
  const steps = (workflow as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return "";
  let out = "";
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const items = (step as { items?: unknown }).items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const payload = (item as { payload?: unknown }).payload;
      if (!payload || typeof payload !== "object") continue;
      const tp = (payload as { text_payload?: unknown }).text_payload;
      if (!tp || typeof tp !== "object") continue;
      const t = tp as { text?: unknown; chunks?: unknown };
      let text = asString(t.text);
      if (Array.isArray(t.chunks) && t.chunks.every((x) => typeof x === "string")) {
        const joined = (t.chunks as string[]).join("");
        if (joined.length >= text.length) text = joined;
      }
      out += text;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Stream parser
 * ------------------------------------------------------------------ */

interface ParserState {
  pinnedBlock: string | null;
  /** Which block family is currently driving the answer stream. */
  answerSource: "workflow" | "markdown" | "legacy" | null;
  markdownChunks: Map<number, string>;
  workflow: unknown;
  answer: string;
  citationsSeen: Set<string>;
  reasoningSeen: Set<string>;
}

function newParserState(): ParserState {
  return {
    pinnedBlock: null,
    answerSource: null,
    markdownChunks: new Map(),
    workflow: null,
    answer: "",
    citationsSeen: new Set(),
    reasoningSeen: new Set(),
  };
}

function emitCitationBlock(state: ParserState, list: unknown): ChatChunk | null {
  const fresh: { title: string; url: string }[] = [];
  for (const c of citationList(list)) {
    if (state.citationsSeen.has(c.url)) continue;
    state.citationsSeen.add(c.url);
    fresh.push(c);
  }
  return fresh.length ? { citations: fresh } : null;
}

function emitReasoningStep(state: ParserState, key: string, text: string): ChatChunk | null {
  if (!text || state.reasoningSeen.has(key)) return null;
  state.reasoningSeen.add(key);
  return { reasoning: text };
}

function emitSnapshot(
  state: ParserState,
  rawCandidate: string,
  progress: string,
  source: "workflow" | "markdown" | "legacy",
): ChatChunk | null {
  const clean = stripPerplexityCitations(rawCandidate);
  if (!clean || clean === state.answer) return null;
  if (clean.startsWith(state.answer)) {
    const delta = clean.slice(state.answer.length);
    state.answer = clean;
    state.answerSource ??= source;
    return delta ? { content: delta } : null;
  }
  if (state.answer.startsWith(clean)) return null; // lagging snapshot
  // A conflicting snapshot from a different block family (e.g. workflow_root
  // vs mirrored ask_text): keep the stream we already pinned and don't throw.
  if (state.answerSource && state.answerSource !== source) return null;
  state.answerSource ??= source;
  // Per-block rewrites: intermediate snapshots may still be catching up, but
  // once the block reports DONE the snapshot must extend what we already sent.
  if (progress === "DONE") {
    throw new ProviderRequestError("perplexity", "Perplexity rewrote text already sent in the stream");
  }
  return null;
}

function markdownCandidate(state: ParserState, block: Record<string, unknown>): string {
  let candidate = "";
  const chunks = block.chunks;
  if (Array.isArray(chunks) || typeof chunks === "string") {
    const arr = Array.isArray(chunks) ? chunks : [chunks];
    const offset = typeof block.chunk_starting_offset === "number" ? block.chunk_starting_offset : 0;
    if (offset === 0) state.markdownChunks.clear();
    arr.forEach((c, i) => {
      if (typeof c === "string") state.markdownChunks.set(offset + i, c);
    });
    const indices = [...state.markdownChunks.keys()].sort((a, b) => a - b);
    candidate = indices.map((i) => state.markdownChunks.get(i) ?? "").join("");
  }
  candidate = longer(candidate, block.text);
  candidate = longer(candidate, block.answer);
  return candidate;
}

function planReasoningChunks(state: ParserState, block: Record<string, unknown>, usage: string): ChatChunk[] {
  const out: ChatChunk[] = [];
  const plan = block.plan_block;
  if (!plan || typeof plan !== "object") return out;
  const p = plan as { steps?: unknown; goals?: unknown };
  if (Array.isArray(p.steps)) {
    for (const rawStep of p.steps) {
      if (!rawStep || typeof rawStep !== "object") continue;
      const step = rawStep as Record<string, unknown>;
      const key = `step:${JSON.stringify(step)}`;
      const type = asString(step.step_type);
      if (type === "SEARCH_WEB") {
        const sw = (step.search_web_content ?? {}) as { queries?: unknown };
        const queries = Array.isArray(sw.queries)
          ? sw.queries
              .map((q) => (q && typeof q === "object" ? asString((q as { query?: unknown }).query) : asString(q)))
              .filter(Boolean)
          : [];
        const text = queries.length ? queries.map((q) => `Searching: ${q}\n`).join("") : "Searching the web\n";
        const c = emitReasoningStep(state, key, text);
        if (c) out.push(c);
      } else if (type === "READ_RESULTS") {
        const rr = (step.read_results_content ?? {}) as { urls?: unknown };
        const urls = Array.isArray(rr.urls)
          ? rr.urls
              .map((u) => (u && typeof u === "object" ? asString((u as { url?: unknown }).url) : asString(u)))
              .filter(Boolean)
          : [];
        const text = urls.length ? urls.map((u) => `Reading: ${u}\n`).join("") : "Reading sources\n";
        const c = emitReasoningStep(state, key, text);
        if (c) out.push(c);
      } else if (type) {
        const c = emitReasoningStep(state, key, `Step: ${type}\n`);
        if (c) out.push(c);
      }
    }
  }
  if (Array.isArray(p.goals)) {
    for (const rawGoal of p.goals) {
      if (!rawGoal || typeof rawGoal !== "object") continue;
      const desc = asString((rawGoal as { description?: unknown }).description);
      if (!desc) continue;
      const c = emitReasoningStep(state, `goal:${desc}`, `Plan: ${desc}\n`);
      if (c) out.push(c);
    }
  }
  void usage;
  return out;
}

function legacyTextChunks(state: ParserState, rawText: unknown): ChatChunk[] {
  const out: ChatChunk[] = [];
  if (typeof rawText !== "string" || !rawText.trim()) return out;
  let steps: unknown;
  try {
    steps = JSON.parse(rawText);
  } catch {
    // Some legacy streams put plain answer text in `text`.
    const c = emitSnapshot(state, rawText, "DONE", "legacy");
    if (c) out.push(c);
    return out;
  }
  if (!Array.isArray(steps)) return out;
  for (const rawStep of steps) {
    if (!rawStep || typeof rawStep !== "object") continue;
    const step = rawStep as { step_type?: unknown; content?: unknown };
    const type = asString(step.step_type);
    if (type === "SEARCH" && step.content != null) {
      const text = typeof step.content === "string" ? step.content : JSON.stringify(step.content);
      const c = emitReasoningStep(state, `legacy-search:${text}`, `Searching: ${text}\n`);
      if (c) out.push(c);
    } else if (type === "FINAL") {
      let content: unknown = step.content;
      if (typeof content === "string") {
        try {
          content = JSON.parse(content);
        } catch {
          /* plain string answer */
        }
      }
      if (typeof content === "string") {
        const c = emitSnapshot(state, content, "DONE", "legacy");
        if (c) out.push(c);
      } else if (content && typeof content === "object") {
        const obj = content as { answer?: unknown; web_results?: unknown };
        let answer: unknown = obj.answer;
        if (typeof answer === "string") {
          try {
            const nested = JSON.parse(answer) as unknown;
            if (nested && typeof nested === "object") {
              const n = nested as { answer?: unknown; web_results?: unknown };
              if (typeof n.answer === "string") answer = n.answer;
              const cit = emitCitationBlock(state, n.web_results);
              if (cit) out.push(cit);
            }
          } catch {
            /* plain answer string */
          }
        }
        if (typeof answer === "string") {
          const c = emitSnapshot(state, answer, "DONE", "legacy");
          if (c) out.push(c);
        }
        const cit = emitCitationBlock(state, obj.web_results);
        if (cit) out.push(cit);
      }
    }
  }
  return out;
}

/**
 * Consume Perplexity SSE events and yield ChatChunks. Exported for unit tests.
 * `promptChars` is used only to synthesize the final usage chunk.
 */
export async function* parsePerplexityEvents(
  events: AsyncIterable<SseEvent> | Iterable<SseEvent>,
  promptChars = 0,
): AsyncGenerator<ChatChunk> {
  const state = newParserState();
  let ended = false;
  let failure: ProviderRequestError | null = null;

  for await (const ev of events as AsyncIterable<SseEvent>) {
    if (ev.event === "end_of_stream") {
      ended = true;
      break;
    }
    const raw = ev.data.trim();
    if (!raw || raw === "[DONE]") continue;
    if (ev.event === "error") {
      throw new ProviderRequestError("perplexity", `stream error: ${raw.slice(0, 300)}`);
    }
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const errorCode = asString(obj.error_code);
    if (errorCode === "FREE_TIER_RATE_LIMITED") {
      throw new ProviderRequestError("perplexity", "free tier rate limited", 429, raw);
    }
    if (obj.status === "failed" || (typeof obj.error === "string" && obj.error)) {
      const msg =
        asString(obj.error) ||
        asString(obj.text) ||
        asString(obj.status) ||
        raw.slice(0, 300);
      failure = new ProviderRequestError("perplexity", `stream failed: ${msg}`);
      break;
    }

    const blocks = obj.blocks;
    if (Array.isArray(blocks)) {
      for (const rawBlock of blocks) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        const usage = asString(block.intended_usage);

        // diff_block patches the live workflow_block (or another named block)
        if (block.diff_block && typeof block.diff_block === "object") {
          const diff = block.diff_block as { field?: unknown; patches?: unknown };
          const field = asString(diff.field);
          if ((!field || field === "workflow_block") && Array.isArray(diff.patches)) {
            state.workflow = applyJsonPatch(state.workflow ?? {}, diff.patches);
            const candidate = extractWorkflowText(state.workflow);
            const status = asString((state.workflow as { status?: unknown })?.status);
            const c = emitSnapshot(
              state,
              candidate,
              status.includes("COMPLETED") ? "DONE" : "IN_PROGRESS",
              "workflow",
            );
            if (c) yield c;
          }
          continue;
        }

        if (usage === "workflow_root" && block.workflow_block && typeof block.workflow_block === "object") {
          state.workflow = block.workflow_block;
          const candidate = extractWorkflowText(state.workflow);
          const status = asString((block.workflow_block as { status?: unknown }).status);
          const c = emitSnapshot(
            state,
            candidate,
            status.includes("COMPLETED") ? "DONE" : "IN_PROGRESS",
            "workflow",
          );
          if (c) yield c;
          continue;
        }

        if (usage === "ask_text" || usage === "ask_text_0_markdown") {
          if (state.pinnedBlock === null) state.pinnedBlock = usage;
          if (state.pinnedBlock !== usage) continue;
          if (!block.markdown_block || typeof block.markdown_block !== "object") continue;
          const md = block.markdown_block as Record<string, unknown>;
          const candidate = markdownCandidate(state, md);
          const progress = asString(md.progress).toUpperCase();
          const c = emitSnapshot(state, candidate, progress, "markdown");
          if (c) yield c;
          continue;
        }

        if (usage === "pro_search_steps" || usage === "plan") {
          for (const c of planReasoningChunks(state, block, usage)) yield c;
          continue;
        }

        if (usage === "web_results" && block.web_result_block && typeof block.web_result_block === "object") {
          const wr = block.web_result_block as { web_results?: unknown };
          const cit = emitCitationBlock(state, wr.web_results);
          if (cit) yield cit;
          continue;
        }
      }
    }

    if (Array.isArray(obj.web_results)) {
      const cit = emitCitationBlock(state, obj.web_results);
      if (cit) yield cit;
    }
    if (obj.text !== undefined) {
      for (const c of legacyTextChunks(state, obj.text)) yield c;
    }

    if (obj.final === true || obj.final_sse_message === true || obj.text_completed === true) {
      ended = true;
      break;
    }
  }

  if (failure) throw failure;
  if (!ended) {
    throw new ProviderRequestError("perplexity", "Perplexity stream ended before end_of_stream");
  }
  if (!state.answer) {
    throw new ProviderRequestError("perplexity", "Perplexity returned an empty answer");
  }
  const completion = state.answer.length;
  yield {
    content: "",
    usage: {
      prompt_tokens: promptChars,
      completion_tokens: completion,
      total_tokens: promptChars + completion,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Provider definition
 * ------------------------------------------------------------------ */

function isCloudflareResponse(status: number, contentType: string, body: string): boolean {
  if (status !== 403 && status !== 503) return false;
  return /text\/html/i.test(contentType) || /just a moment|cloudflare|challenge-platform|cf-chl/i.test(body);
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

export const perplexityProvider: ProviderDefinition = {
  id: "perplexity",
  name: "Perplexity (perplexity.ai)",
  loginUrl: `${PERPLEXITY_ORIGIN}/`,
  models: perplexityModels,
  defaultModel: PERPLEXITY_DEFAULT_MODEL,
  beta: true,
  notes:
    "Web chat at perplexity.ai (Google or email login). Capture the full cookie jar with " +
    "`aibridge login perplexity --from-chrome [port]` — `__Secure-next-auth.session-token` is the credential. " +
    "Chat POSTs /rest/sse/perplexity_ask with search_focus=internet; documents and live quota are Cloudflare-gated.",

  async isLoggedIn(page: BrowserPage): Promise<boolean> {
    if (!/perplexity\.ai/.test(page.url())) return false;
    try {
      const ok = await page.evaluate(() =>
        fetch("/api/auth/session", { credentials: "include" })
          .then((r) => (r.ok ? r.json() : null))
          .then((j: { user?: unknown } | null) => Boolean(j?.user))
          .catch(() => false),
      );
      return ok === true;
    } catch {
      return false;
    }
  },

  async capture(page: BrowserPage): Promise<AuthData> {
    const jar = await readJar(page, `${PERPLEXITY_ORIGIN}/`);
    if (!jar[PERPLEXITY_COOKIE_SESSION]) {
      throw new Error(
        `perplexity: no ${PERPLEXITY_COOKIE_SESSION} cookie in the perplexity.ai jar — ` +
          "sign in at https://www.perplexity.ai/, then re-run aibridge login perplexity",
      );
    }
    let user: Record<string, unknown> | null = null;
    try {
      const res = await page.evaluate(() =>
        fetch("/api/auth/session", { credentials: "include" })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      );
      if (res && typeof res === "object") {
        const u = (res as { user?: unknown }).user;
        if (u && typeof u === "object") user = u as Record<string, unknown>;
      }
    } catch {
      /* tier resolved lazily */
    }
    return {
      provider: "perplexity",
      origin: PERPLEXITY_ORIGIN,
      cookies: jar,
      headers: {},
      meta: {
        userId: user ? asString(user.id) : "",
        tier: user ? normalizePerplexityTier(user) : "unknown",
      },
      capturedAt: new Date().toISOString(),
    };
  },

  async validate(auth: AuthData): Promise<void> {
    if (!perplexityHasSession(auth)) {
      throw new AuthExpiredError("perplexity", `no ${PERPLEXITY_COOKIE_SESSION} cookie on session — re-run aibridge login perplexity`);
    }
    const headers = perplexityHeaders({ accept: "application/json" });
    const resp = await http(PERPLEXITY_SESSION_URL, {
      auth,
      headers,
      timeoutMs: 20_000,
    });
    if (resp.status === 401 || resp.status === 403 || resp.status === 503) {
      const ct = resp.headers.get("content-type") ?? "";
      const text = await resp.text().catch(() => "");
      if (isCloudflareResponse(resp.status, ct, text)) {
        const res = await callBrowserTransport({
          origin: PERPLEXITY_ORIGIN,
          pagePath: "/",
          cookies: auth.cookies,
          userAgent: auth.headers?.["user-agent"] ?? PERPLEXITY_UA,
          timeoutMs: 45_000,
          request: { url: PERPLEXITY_SESSION_URL, method: "GET", headers },
        });
        if (res.status === 401 || res.status === 403) {
          throw new AuthExpiredError("perplexity", `auth/session HTTP ${res.status}`);
        }
        if (res.status < 200 || res.status >= 300) {
          throw new ProviderRequestError("perplexity", `auth/session HTTP ${res.status}: ${res.text.slice(0, 300)}`, res.status, res.text);
        }
        let j: { user?: unknown } | null = null;
        try {
          j = JSON.parse(res.text) as { user?: unknown };
        } catch {
          j = null;
        }
        if (!j || !j.user || typeof j.user !== "object") {
          throw new AuthExpiredError("perplexity", "auth/session returned no user");
        }
        return;
      }
      if (resp.status === 401 || resp.status === 403) {
        throw new AuthExpiredError("perplexity", `auth/session HTTP ${resp.status}`);
      }
      throw new ProviderRequestError("perplexity", `auth/session HTTP ${resp.status}: ${text.slice(0, 300)}`, resp.status, text);
    }
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new ProviderRequestError("perplexity", `auth/session HTTP ${resp.status}: ${t.slice(0, 300)}`, resp.status, t);
    }
    const j = (await resp.json().catch(() => null)) as { user?: unknown } | null;
    if (!j || !j.user || typeof j.user !== "object") {
      throw new AuthExpiredError("perplexity", "auth/session returned no user");
    }
  },

  async *chat(auth: AuthData, messages: ChatMessage[], opts: ChatOptions): AsyncGenerator<ChatChunk> {
    if (!perplexityHasSession(auth)) {
      throw new AuthExpiredError("perplexity", `no ${PERPLEXITY_COOKIE_SESSION} cookie on session — re-run aibridge login perplexity`);
    }
    const model = opts.model || this.defaultModel;
    const body = buildPerplexityAskBody({
      messages,
      model,
      timezone: typeof auth.meta?.["timezone"] === "string" ? (auth.meta["timezone"] as string) : undefined,
      webSearch: opts.webSearch,
    });
    const headers = perplexityHeaders({ "content-type": "application/json" });
    const promptChars = messages.reduce((n, m) => n + m.content.length, 0);
    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const warmupUrl = `${PERPLEXITY_ORIGIN}/search/new?q=${encodeURIComponent(lastUser.slice(0, 2000) || "hello")}`;

    // Warmup (best effort; the reference recipe does this before each ask).
    try {
      const warm = await http(warmupUrl, { auth, headers: perplexityHeaders(), timeoutMs: 15_000, signal: opts.signal });
      await warm.text().catch(() => "");
    } catch {
      /* non-fatal */
    }

    const resp = await http(PERPLEXITY_ASK_URL, {
      auth,
      method: "POST",
      headers,
      json: body,
      timeoutMs: 300_000,
      signal: opts.signal,
    });

    if (resp.status === 401 || resp.status === 403 || resp.status === 503) {
      const ct = resp.headers.get("content-type") ?? "";
      const text = await resp.text().catch(() => "");
      if (isCloudflareResponse(resp.status, ct, text)) {
        const result = await callBrowserTransport(
          {
            origin: PERPLEXITY_ORIGIN,
            pagePath: "/",
            cookies: auth.cookies,
            userAgent: auth.headers?.["user-agent"] ?? PERPLEXITY_UA,
            timeoutMs: 300_000,
            request: { url: PERPLEXITY_ASK_URL, method: "POST", headers, body: JSON.stringify(body) },
          },
          opts.signal,
        );
        if (result.status === 401 || result.status === 403) {
          throw new AuthExpiredError("perplexity", `perplexity_ask HTTP ${result.status}: ${result.text.slice(0, 200)}`);
        }
        if (result.status === 429) {
          throw new ProviderRequestError("perplexity", "rate limited (429)", 429, result.text);
        }
        if (result.status < 200 || result.status >= 300) {
          throw new ProviderRequestError(
            "perplexity",
            `perplexity_ask HTTP ${result.status}: ${result.text.slice(0, 300)}`,
            result.status,
            result.text,
          );
        }
        yield* parsePerplexityEvents(sseTextEvents(result.text), promptChars);
        return;
      }
      throw new AuthExpiredError("perplexity", `perplexity_ask HTTP ${resp.status}: ${text.slice(0, 200)}`);
    }
    if (resp.status === 429) {
      const t = await resp.text().catch(() => "");
      throw new ProviderRequestError("perplexity", `rate limited (429): ${t.slice(0, 200)}`, 429, t);
    }
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new ProviderRequestError("perplexity", `perplexity_ask HTTP ${resp.status}: ${t.slice(0, 300)}`, resp.status, t);
    }
    if (!resp.body) throw new ProviderRequestError("perplexity", "perplexity_ask returned an empty body");
    yield* parsePerplexityEvents(sseEvents(resp, opts.signal), promptChars);
  },
};
