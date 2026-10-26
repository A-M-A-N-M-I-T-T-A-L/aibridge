/**
 * Streaming helpers: SSE parsing + line-delimited JSON (NDJSON) parsing.
 * Both operate on fetch `Response.body` accumulators so provider adapters
 * stay small.
 */

export interface SseEvent {
  /** Payload after "data: " (for multi-line events joined; rare) */
  data: string;
}

/** Yield every `data:` line from an SSE/text response. */
export async function* sseEvents(
  resp: Response,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent> {
  if (!resp.body) return;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (line.startsWith("data:")) yield { data: line.slice(5).trim() };
        // "data: [DONE]"/blank lines are surfaced too; adapters filter.
      }
      if (signal?.aborted) break;
    }
    const tail = buf.replace(/\r$/, "");
    if (tail.startsWith("data:")) yield { data: tail.slice(5).trim() };
  } finally {
    try { reader.releaseLock(); } catch { /* noop */ }
  }
}

/** Yield each non-empty line of a line-delimited JSON / chunked JSON response. */
export async function* lineEvents(resp: Response): AsyncGenerator<string> {
  if (!resp.body) return;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (line.trim()) yield line.trim();
    }
  }
  if (buf.trim()) yield buf.trim();
}

/** Read a response fully as text (with size guard). */
export async function readText(resp: Response, maxBytes = 8_000_000): Promise<string> {
  const text = await resp.text();
  if (text.length > maxBytes) return text.slice(0, maxBytes);
  return text;
}
