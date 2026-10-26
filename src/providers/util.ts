import type { ChatOptions, ProviderDefinition } from "../core/types.js";

/** Pick effective model from options or provider default. */
export function pickModel(provider: ProviderDefinition, opts: ChatOptions): string {
  return opts.model && opts.model.length ? opts.model : provider.defaultModel;
}

/** Join origin + path safely. */
export function originUrl(origin: string, path: string): string {
  return origin.replace(/\/$/, "") + (path.startsWith("/") ? path : `/${path}`);
}

/** Build a compact system reminder inserted as first message for providers that lack system role support. */
export function summarizeMessages(providerId: string, messages: { role: string; content: string }[]): string {
  return messages.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join("\n");
}

/** URL-encode like Python's quote() for query params. */
export function encodeURIComponentStrict(s: string): string {
  return encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
