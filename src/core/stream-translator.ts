/**
 * Stream translator (pipeline stage 8, §9): NormalizedDelta → OpenAI SSE chunks.
 * Handles role/finish/usage chunks, reasoning output modes, tool-call deltas,
 * keep-alive comments and cancellation.
 */
import type { NormalizedDelta } from "./service-interfaces.js";
import type { UsageInfo } from "./architecture-types.js";

export interface OpenAiChunkDelta {
  role?: "assistant";
  content?: string;
  reasoning_content?: string;
  tool_calls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
  }>;
}

export interface OpenAiChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: OpenAiChunkDelta;
    finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    estimated?: boolean;
  };
  x_webbridge?: {
    usage_estimated?: boolean;
    files?: Array<{ id: string; name: string; mime: string; size: number; url?: string }>;
  };
}

export interface TranslateOptions {
  id: string;
  model: string;
  reasoningOutput?: "reasoning_content" | "inline" | "hidden";
  includeUsage?: boolean;
  keepAliveMs?: number;
  signal?: AbortSignal;
  onKeepAlive?: () => void;
}

function base(id: string, model: string): OpenAiChunk {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: null }],
  };
}

export function roleChunk(id: string, model: string): OpenAiChunk {
  const c = base(id, model);
  c.choices[0]!.delta.role = "assistant";
  return c;
}

export function finishChunk(
  id: string,
  model: string,
  reason: NonNullable<OpenAiChunk["choices"][number]["finish_reason"]> = "stop",
): OpenAiChunk {
  const c = base(id, model);
  c.choices[0]!.finish_reason = reason;
  return c;
}

export function usageChunk(id: string, model: string, usage: UsageInfo): OpenAiChunk {
  const c = base(id, model);
  c.usage = {
    prompt_tokens: usage.promptTokens ?? 0,
    completion_tokens: usage.completionTokens ?? 0,
    total_tokens: usage.totalTokens ?? (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0),
    ...(usage.estimated ? { estimated: true } : {}),
  };
  c.x_webbridge = { usage_estimated: Boolean(usage.estimated) };
  return c;
}

export const DONE_LINE = "data: [DONE]\n\n";
export const KEEP_ALIVE_LINE = ": ping\n\n";

export function sseLine(chunk: OpenAiChunk): string {
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * Convert a NormalizedDelta into zero or more chunks. Exported for tests and
 * for the non-streaming accumulator.
 */
export function chunksFromDelta(
  delta: NormalizedDelta,
  opts: Pick<TranslateOptions, "id" | "model" | "reasoningOutput">,
  state: { inlineOpen: boolean },
): OpenAiChunk[] {
  const out: OpenAiChunk[] = [];
  const mode = opts.reasoningOutput ?? "reasoning_content";
  const content = delta.content ?? "";
  const reasoning = delta.reasoning ?? "";

  if (mode === "inline" && reasoning) {
    let text = "";
    if (!state.inlineOpen) { text += "<think>"; state.inlineOpen = true; }
    text += reasoning;
    const c = base(opts.id, opts.model);
    c.choices[0]!.delta.content = text;
    out.push(c);
  } else if (mode === "reasoning_content" && reasoning) {
    const c = base(opts.id, opts.model);
    c.choices[0]!.delta.reasoning_content = reasoning;
    out.push(c);
  }

  if (content) {
    let text = content;
    if (mode === "inline" && state.inlineOpen) {
      text = `</think>\n${content}`;
      state.inlineOpen = false;
    }
    const c = base(opts.id, opts.model);
    c.choices[0]!.delta.content = text;
    out.push(c);
  }

  if (delta.toolCalls?.length) {
    const c = base(opts.id, opts.model);
    c.choices[0]!.delta.tool_calls = delta.toolCalls.map((tc) => ({
      index: tc.index,
      ...(tc.id ? { id: tc.id } : {}),
      ...(tc.type ? { type: tc.type } : {}),
      ...(tc.function ? { function: tc.function } : {}),
    }));
    out.push(c);
  }

  if (delta.files?.length || delta.citations?.length) {
    const c = base(opts.id, opts.model);
    c.x_webbridge = {};
    if (delta.files?.length) c.x_webbridge.files = delta.files;
    out.push(c);
  }
  return out;
}

const KEEP_ALIVE_KEEP = Symbol("keep-alive");

/**
 * Race the upstream iterator's next() against a keep-alive timer **without
 * losing a value**: the pending next() promise is reused on subsequent calls,
 * so a timed-out wait never discards the delta that eventually arrives.
 */
function createKeepAliveWaiter<T>(iterator: AsyncIterator<T>, opts: TranslateOptions) {
  let pending: Promise<IteratorResult<T>> | undefined;
  return async function next(): Promise<IteratorResult<T> | typeof KEEP_ALIVE_KEEP> {
    const ms = opts.keepAliveMs ?? 0;
    if (!ms) return iterator.next();
    pending ??= iterator.next();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<typeof KEEP_ALIVE_KEEP>((resolve) => {
      timer = setTimeout(() => resolve(KEEP_ALIVE_KEEP), ms);
    });
    try {
      const result = (await Promise.race([pending, timeout])) as IteratorResult<T> | typeof KEEP_ALIVE_KEEP;
      if (result === KEEP_ALIVE_KEEP) {
        opts.onKeepAlive?.();
      } else {
        pending = undefined; // consumed — next() may advance the iterator
      }
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

/** Translate a delta stream into SSE wire lines (including header/final chunks). */
export async function* translateToSse(
  deltas: AsyncIterable<NormalizedDelta>,
  opts: TranslateOptions,
): AsyncGenerator<string> {
  yield sseLine(roleChunk(opts.id, opts.model));
  const state = { inlineOpen: false };
  let lastUsage: NormalizedDelta["usage"];
  let reason: "stop" | "length" | "tool_calls" | "content_filter" = "stop";
  const iterator = deltas[Symbol.asyncIterator]();
  const nextDelta = createKeepAliveWaiter(iterator, opts);
  try {
    for (;;) {
      if (opts.signal?.aborted) return;
      const step = await nextDelta();
      if (step === KEEP_ALIVE_KEEP) { yield KEEP_ALIVE_LINE; continue; }
      if (step.done) break;
      const delta = step.value;
      for (const chunk of chunksFromDelta(delta, opts, state)) yield sseLine(chunk);
      if (delta.usage) lastUsage = delta.usage;
      if (delta.finishReason) reason = delta.finishReason;
    }
    if (state.inlineOpen) {
      const c = base(opts.id, opts.model);
      c.choices[0]!.delta.content = "</think>";
      yield sseLine(c);
    }
    yield sseLine(finishChunk(opts.id, opts.model, reason));
    if (opts.includeUsage && lastUsage) {
      yield sseLine(usageChunk(opts.id, opts.model, {
        promptTokens: lastUsage.prompt_tokens,
        completionTokens: lastUsage.completion_tokens,
        totalTokens: lastUsage.total_tokens,
        estimated: lastUsage.estimated,
      }));
    }
    yield DONE_LINE;
  } finally {
    await iterator.return?.();
  }
}

/** Accumulate normalized deltas into a complete response (non-streaming path). */
export async function accumulateDeltas(
  deltas: AsyncIterable<NormalizedDelta>,
  opts: Pick<TranslateOptions, "reasoningOutput"> = {},
): Promise<{
  text: string;
  reasoning: string;
  toolCalls: NonNullable<NormalizedDelta["toolCalls"]>;
  usage?: UsageInfo;
  finishReason: "stop" | "length" | "tool_calls" | "content_filter";
  files: NonNullable<NormalizedDelta["files"]>;
}> {
  let text = "";
  let reasoning = "";
  const toolCalls: NonNullable<NormalizedDelta["toolCalls"]> = [];
  const files: NonNullable<NormalizedDelta["files"]> = [];
  let usage: UsageInfo | undefined;
  let finishReason: "stop" | "length" | "tool_calls" | "content_filter" = "stop";
  for await (const d of deltas) {
    text += d.content ?? "";
    reasoning += d.reasoning ?? "";
    if (d.toolCalls) {
      for (const tc of d.toolCalls) {
        const existing = toolCalls.find((x) => x.index === tc.index);
        if (!existing) toolCalls.push({ ...tc });
        else {
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.function = { ...existing.function, name: tc.function.name };
          if (tc.function?.arguments) {
            existing.function = {
              ...existing.function,
              arguments: (existing.function?.arguments ?? "") + tc.function.arguments,
            };
          }
        }
      }
    }
    if (d.usage) usage = d.usage;
    if (d.finishReason) finishReason = d.finishReason;
    if (d.files) files.push(...d.files);
  }
  if (opts.reasoningOutput === "inline" && reasoning) text = `<think>\n${reasoning}\n</think>\n${text}`;
  return { text, reasoning, toolCalls, usage, finishReason, files };
}

export interface OpenAiCompletion {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: Record<string, unknown>;
    finish_reason: "stop" | "length" | "tool_calls" | "content_filter";
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    estimated?: boolean;
  };
  x_webbridge?: {
    usage_estimated?: boolean;
    files?: Array<{ id: string; name: string; mime: string; size: number; url?: string }>;
  };
}

/** Build the non-streaming chat.completion body. */
export function completePayload(
  id: string,
  model: string,
  acc: Awaited<ReturnType<typeof accumulateDeltas>>,
  reasoningOutput: "reasoning_content" | "inline" | "hidden" = "reasoning_content",
): OpenAiCompletion {
  const message: Record<string, unknown> = { role: "assistant", content: acc.text };
  if (reasoningOutput === "reasoning_content" && acc.reasoning) message.reasoning_content = acc.reasoning;
  if (acc.toolCalls.length) {
    message.tool_calls = acc.toolCalls.map((tc) => ({
      id: tc.id ?? `call_${Math.random().toString(36).slice(2)}`,
      type: "function",
      function: { name: tc.function?.name ?? "", arguments: tc.function?.arguments ?? "{}" },
    }));
  }
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: acc.toolCalls.length ? "tool_calls" : acc.finishReason,
      },
    ],
    usage: {
      prompt_tokens: acc.usage?.promptTokens ?? 0,
      completion_tokens: acc.usage?.completionTokens ?? 0,
      total_tokens: acc.usage?.totalTokens ?? 0,
      ...(acc.usage?.estimated ? { estimated: true } : {}),
    },
    ...(acc.files.length || acc.usage?.estimated
      ? { x_webbridge: { ...(acc.files.length ? { files: acc.files } : {}), ...(acc.usage?.estimated ? { usage_estimated: true } : {}) } }
      : {}),
  };
}
