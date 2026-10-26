import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

/** LongCat (longcat.chat / longcat.ai) — Meituan LongCat-Flash. */
export const longcatProvider: ProviderDefinition = stubProvider({
  id: "longcat",
  name: "LongCat (longcat.chat)",
  loginUrl: "https://longcat.chat/",
  models: ["longcat-flash-chat", "longcat-flash-thinking"],
  defaultModel: "longcat-flash-chat",
  notes: "Check official API at open.longcat.ai — see research/providers/cn-unknowns.md.",
});
