import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

export const vibesProvider: ProviderDefinition = stubProvider({
  id: "vibes",
  name: "Vibes AI",
  loginUrl: "https://www.instagram.com/",
  models: ["vibes-video", "vibes-image"],
  defaultModel: "vibes-video",
  notes: "Awaiting verified spec from research/providers/vibes.md (mir-ashiq/VibesAI-api).",
});
