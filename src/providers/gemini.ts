import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

/** Gemini web app (gemini.google.com) — cookie-based (HanaokaYuzu/Gemini-API approach). */
export const geminiProvider: ProviderDefinition = stubProvider({
  id: "gemini",
  name: "Gemini (gemini.google.com)",
  loginUrl: "https://gemini.google.com/",
  models: ["gemini-2.5-pro", "gemini-2.5-flash"],
  defaultModel: "gemini-2.5-pro",
  notes: "See research/providers/discovery.md — batchexecute protocol via __Secure-1PSID cookies.",
});
