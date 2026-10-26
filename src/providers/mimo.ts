import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

/** Xiaomi MiMo web chat (aistudio.xiaomimimo.com). */
export const mimoProvider: ProviderDefinition = stubProvider({
  id: "mimo",
  name: "Xiaomi MiMo (aistudio.xiaomimimo.com)",
  loginUrl: "https://aistudio.xiaomimimo.com/",
  models: ["mimo", "mimo-pro"],
  defaultModel: "mimo",
  notes: "Needs live capture — see research/providers/cn-unknowns.md.",
});
