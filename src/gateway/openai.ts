/** OpenAI-compatible wire format helpers for the local gateway. */

import type { ChatChunk } from "../core/types.js";

export interface OpenAiChunkDelta {
  content?: string;
  reasoning_content?: string;
}

/** Build one `chat.completion.chunk` payload. */
export function chunkPayload(
  id: string,
  model: string,
  delta: OpenAiChunkDelta,
  final = false,
): unknown {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.parse("2025-01-01T00:00:00Z") / 1000) /* fixed base; replaced by server */,
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: final ? "stop" : null,
      },
    ],
  };
}

export function completePayload(
  id: string,
  model: string,
  text: string,
  reasoningText: string,
): unknown {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text, reasoning_content: reasoningText || undefined },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

/** Accumulate chunks into a final text result. */
export function accumulate(chunks: ChatChunk[]): { text: string; reasoning: string } {
  let text = "";
  let reasoning = "";
  for (const c of chunks) {
    if (c.content) text += c.content;
    if (c.reasoning) reasoning += c.reasoning;
  }
  return { text, reasoning };
}
