import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

/** Grok web chat (grok.com). */
export const grokProvider: ProviderDefinition = stubProvider({
  id: "grok",
  name: "Grok (grok.com)",
  loginUrl: "https://grok.com/",
  models: ["grok-3", "grok-4"],
  defaultModel: "grok-3",
  notes: "See research/providers/discovery.md — grok2api documents the sso cookie flow.",
});
