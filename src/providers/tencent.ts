import type { ProviderDefinition } from "../core/types.js";
import { stubProvider } from "./stub.js";

/** Tencent AI Studio (aistudio.tencent.ai) — Hunyuan web models (Hy3/Hy4). */
export const tencentProvider: ProviderDefinition = stubProvider({
  id: "tencent",
  name: "Tencent AI Studio (aistudio.tencent.ai)",
  loginUrl: "https://aistudio.tencent.ai/",
  models: ["hunyuan-h4", "hunyuan-h3", "hunyuan-t1"],
  defaultModel: "hunyuan-h4",
  notes: "Needs live capture — see research/providers/cn-unknowns.md for the capture plan.",
});
