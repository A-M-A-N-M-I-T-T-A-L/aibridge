import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

/** LMArena (lmarena.ai) battle-mode access to many frontier models (gray area). */
export const lmarenaProvider: ProviderDefinition = stubProvider({
  id: "lmarena",
  name: "LMArena (lmarena.ai)",
  loginUrl: "https://lmarena.ai/",
  models: ["gpt-5", "claude-sonnet-4-5", "gemini-2.5-pro", "grok-4"],
  defaultModel: "gpt-5",
  notes: "High ban risk; evaluated in research/providers/discovery.md.",
});
