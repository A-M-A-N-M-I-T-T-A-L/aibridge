/**
 * Provider: Meta AI — https://www.meta.ai (Llama-powered web chat)
 * Status: DRAFT-SUSPENDED — awaiting verified request spec from
 * research/providers/meta.md (mir-ashiq/metaai-api). The GraphQL
 * `doc_id`/lsd/cookie matrix must be confirmed before enabling.
 */
import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

export const META_ORIGIN = "https://www.meta.ai";

export const metaProvider: ProviderDefinition = stubProvider({
  id: "meta",
  name: "Meta AI (meta.ai)",
  loginUrl: "https://www.meta.ai/",
  models: ["llama-4", "llama-4-maverick", "llama-4-scout"],
  defaultModel: "llama-4",
  notes:
    "Llama 4 web chat. Anonymous anonymous access needs datr cookie + lsd token + correct GraphQL doc_id.",
});

export const META = META_ORIGIN;
