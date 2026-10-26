import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

/** Kimi web chat (kimi.com / kimi.moonshot.cn) — moonshot K2 models on the web UI. */
export const kimiProvider: ProviderDefinition = stubProvider({
  id: "kimi",
  name: "Kimi (kimi.com)",
  loginUrl: "https://www.kimi.com/",
  models: ["kimi-k2", "kimi-latest"],
  defaultModel: "kimi-k2",
  notes: "See research/providers/discovery.md — kimi-free-api documents refresh_token flow.",
});
