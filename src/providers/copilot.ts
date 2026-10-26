import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

/**
 * GitHub Copilot Chat — device-flow login (no browser needed), backed by
 * api.githubcopilot.com. Tracked from ericc-ch/copilot-api in research.
 */
export const copilotProvider: ProviderDefinition = stubProvider({
  id: "copilot",
  name: "GitHub Copilot",
  loginUrl: "https://github.com/login/device",
  models: ["gpt-5", "o4-mini", "claude-sonnet-4-5", "gemini-2.5-pro"],
  defaultModel: "gpt-5",
  notes: "OAuth device flow via github.com — actually a real (free with Copilot seat) API.",
});
