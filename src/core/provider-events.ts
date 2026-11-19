/** Default ProviderEvent → NormalizedDelta translation (no tool parsing). */
import type { ProviderEvent } from "./architecture-types.js";
import type { NormalizedDelta } from "./service-interfaces.js";

export async function* eventsToDeltas(
  events: AsyncIterable<ProviderEvent>,
): AsyncIterable<NormalizedDelta> {
  let lastUsage: NormalizedDelta["usage"];
  for await (const ev of events) {
    switch (ev.type) {
      case "text-delta":
        yield { content: ev.text };
        break;
      case "reasoning-delta":
        yield { reasoning: ev.text };
        break;
      case "file":
        yield { files: [ev.ref] };
        break;
      case "search-result":
        yield {
          citations: ev.items.map((i) => ({ title: i.title, url: i.url })),
        };
        break;
      case "usage":
        lastUsage = {
          prompt_tokens: ev.usage.promptTokens,
          completion_tokens: ev.usage.completionTokens,
          total_tokens: ev.usage.totalTokens,
          estimated: ev.usage.estimated,
        };
        yield { usage: lastUsage };
        break;
      case "message-id":
        break;
      case "done":
        yield { finishReason: ev.reason === "filtered" ? "content_filter" : ev.reason };
        break;
      case "error":
        throw ev.error;
      default:
        break;
    }
  }
}
