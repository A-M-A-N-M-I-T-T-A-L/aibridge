import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

/** ChatGPT web (chatgpt.com). Hard: Cloudflare + arkose. Experimental only. */
export const chatgptProvider: ProviderDefinition = stubProvider({
  id: "chatgpt",
  name: "ChatGPT (chatgpt.com)",
  loginUrl: "https://chatgpt.com/",
  models: ["gpt-5", "gpt-5-mini"],
  defaultModel: "gpt-5",
  notes: "backend-api/conversation — heavily protected; see research/providers/discovery.md.",
});
