/**
 * aibridge assistant — upstream detection + manual SSE parsing.
 * No server, no keys: the assistant first tries the user's local aibridge
 * gateway (127.0.0.1:8787) and falls back to the public, keyless
 * text.pollinations.ai OpenAI-compatible endpoint if no gateway answers.
 */

export interface ChatMsg {
  role: "user" | "assistant";
  content: string;
}

export type Upstream =
  /** the local aibridge gateway answered /v1/models */
  | { state: "local"; chatUrl: string; model: string }
  /** no local gateway — the public keyless fallback is next in line */
  | { state: "fallback"; chatUrl: string }
  /** neither upstream answered; show the friendly note */
  | { state: "none" };

export const LOCAL_ORIGIN = "http://127.0.0.1:8787";
const LOCAL_CHAT_URL = `${LOCAL_ORIGIN}/v1/chat/completions`;
export const FALLBACK_CHAT_URL = "https://text.pollinations.ai/openai";
const PROBE_TIMEOUT_MS = 3000;

export const FALLBACK_UPSTREAM: Upstream = {
  state: "fallback",
  chatUrl: FALLBACK_CHAT_URL,
};

/** Preferred model ids in the user's local gateway, then any qwen id, then first. */
const MODEL_PREFERENCE = [
  "longcat/longcat-chat",
  "longcat/longcat-thinking",
  "zai/glm-5.4",
  "gemini/gemini-flash",
  "chatgpt/auto",
  "qwen/qwen3.8-max",
];

/** Shown when neither upstream can be reached. */
export const OFFLINE_NOTE =
  'No model within reach. Run `aibridge serve` and retry — or ask me at the terminal: `aibridge call longcat -p "..."`';

export const SYSTEM_PROMPT =
  'You are the aibridge assistant, embedded on the aibridge documentation site. aibridge turns AI chat websites (Qwen, Z.ai GLM, DeepSeek, Xiaomi MiMo, LongCat, Kimi, Grok, Gemini, Claude, Meta AI, ChatGPT, Mistral, Perplexity, Tencent AI Studio, GitHub Copilot — experimental, ...) into a local OpenAI-compatible API using the user\'s own logged-in browser session — sessions never leave the machine. Commands: `aibridge login <provider>` (anonymous providers like longcat skip the browser), `aibridge list`, `aibridge status`, `aibridge models`, `aibridge serve` (gateway: GET /v1/models, POST /v1/chat/completions; env OPENAI_BASE_URL=http://127.0.0.1:8787/v1), `aibridge call <provider|model> -p "prompt"`, `aibridge logout`, `aibridge doctor`; running `aibridge` alone opens the interactive TUI. Provider ids: qwen, zai, deepseek, meta, kimi, grok, gemini, copilot, chatgpt, tencent, mimo, longcat, claude, mistral, perplexity. Sessions live in ~/.aibridge/sessions.json — secrets, never commit. Projects live in research/providers/*.md. Answer tersely, with copy-pasteable commands.';

function pickModel(ids: string[]): string {
  for (const want of MODEL_PREFERENCE) {
    if (ids.includes(want)) return want;
  }
  const qwen = ids.find((id) => id.startsWith("qwen/"));
  if (qwen) return qwen;
  return ids[0] ?? "aibridge";
}

/**
 * Probe the local gateway. Short timeout; never throws.
 * Returns `local` on success (model picked by preference), `fallback` when the
 * gateway is absent (the fallback itself is only really tested on first send).
 */
export async function probeUpstream(): Promise<Upstream> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${LOCAL_ORIGIN}/v1/models`, {
      signal: ctl.signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`gateway said ${res.status}`);
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    const ids = (body.data ?? [])
      .map((m) => (typeof m?.id === "string" ? m.id : ""))
      .filter(Boolean);
    if (ids.length === 0) throw new Error("gateway lists no models");
    return { state: "local", chatUrl: LOCAL_CHAT_URL, model: pickModel(ids) };
  } catch {
    return { state: "fallback", chatUrl: FALLBACK_CHAT_URL };
  } finally {
    clearTimeout(timer);
  }
}

export class StreamAborted extends Error {
  constructor() {
    super("stream aborted");
    this.name = "StreamAborted";
  }
}

/**
 * Stream one chat completion, yielding content deltas. Speaks the plain
 * OpenAI SSE dialect: blocks split on blank lines, `data: ` prefixed
 * payloads, `[DONE]` terminator. Also tolerates a non-streaming JSON reply
 * (some upstreams ignore `stream: true`).
 */
export async function* streamChat(
  upstream: Extract<Upstream, { state: "local" | "fallback" }>,
  messages: ChatMsg[],
  signal: AbortSignal,
): AsyncGenerator<string> {
  const payload = {
    model: upstream.state === "local" ? upstream.model : "openai",
    messages: [{ role: "system", content: SYSTEM_PROMPT }, ...messages],
    stream: true,
  };

  let res: Response;
  try {
    res = await fetch(upstream.chatUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    if (signal.aborted) throw new StreamAborted();
    throw new Error(`upstream unreachable (${String(err)})`);
  }

  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.text()).slice(0, 180);
    } catch {
      /* body unreadable — fine */
    }
    throw new Error(`upstream answered ${res.status}${detail ? `: ${detail}` : ""}`);
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!res.body && contentType.includes("application/json")) {
    const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = body.choices?.[0]?.message?.content;
    if (typeof text === "string" && text.length > 0) {
      yield text;
      return;
    }
    throw new Error("upstream returned no content");
  }
  if (!res.body) throw new Error("upstream sent no body");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;

  /** One SSE block → content delta, or null when the block carries none. */
  const parseBlock = (block: string): string | null => {
    let content = "";
    let sawData = false;
    for (const line of block.replace(/\r/g, "").split("\n")) {
      if (!line.startsWith("data:")) continue;
      sawData = true;
      const data = line.slice(5).trim();
      if (data === "" || data.startsWith(":")) continue; // keep-alive / comment
      if (data === "[DONE]") {
        done = true;
        continue;
      }
      try {
        const evt = JSON.parse(data) as {
          choices?: Array<{ delta?: { content?: string | null } }>;
        };
        const delta = evt.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta.length > 0) content += delta;
      } catch {
        /* tolerated: keep-alives, partial remnant, non-JSON chatter */
      }
    }
    return sawData ? content : null;
  };

  try {
    while (true) {
      const { value, done: readerDone } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      let cut = buffer.indexOf("\n\n");
      while (cut !== -1) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const delta = parseBlock(block);
        if (delta) yield delta;
        if (done) return;
        cut = buffer.indexOf("\n\n");
      }
      if (readerDone) break;
    }
    // flush a final block that lacked the trailing blank line
    if (buffer.trim() !== "") {
      const delta = parseBlock(buffer);
      if (delta) yield delta;
    }
  } catch (err) {
    if (signal.aborted) throw new StreamAborted();
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    reader.releaseLock();
    signal.removeEventListener("abort", () => {});
  }
}
