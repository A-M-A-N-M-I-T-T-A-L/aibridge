import type { ProviderDefinition } from "./types.js";
import { qwenProvider } from "../providers/qwen.js";
import { zaiProvider } from "../providers/zai.js";
import { deepseekProvider } from "../providers/deepseek.js";
import { metaProvider } from "../providers/meta.js";
import { kimiProvider } from "../providers/kimi.js";
import { grokProvider } from "../providers/grok.js";
import { geminiProvider } from "../providers/gemini.js";
import { copilotProvider } from "../providers/copilot.js";
import { chatgptProvider } from "../providers/chatgpt.js";
import { tencentProvider } from "../providers/tencent.js";
import { mimoProvider } from "../providers/mimo.js";
import { longcatProvider } from "../providers/longcat.js";
import { claudeProvider } from "../providers/claude.js";
import { mistralProvider } from "../providers/mistral.js";
import { perplexityProvider } from "../providers/perplexity.js";

export const providers: Record<string, ProviderDefinition> = {
  // Live providers first
  longcat: longcatProvider,
  deepseek: deepseekProvider,
  gemini: geminiProvider,
  mimo: mimoProvider,
  kimi: kimiProvider,
  grok: grokProvider,
  claude: claudeProvider,
  tencent: tencentProvider,
  mistral: mistralProvider,
  meta: metaProvider,
  // Beta / experimental providers last
  qwen: qwenProvider,
  zai: zaiProvider,
  chatgpt: chatgptProvider,
  copilot: copilotProvider,
  perplexity: perplexityProvider,
};

/** Registered providers ordered with live adapters first and beta/experimental adapters last. */
export function listProviders(): ProviderDefinition[] {
  const all = Object.values(providers);
  return [
    ...all.filter((p) => !p.beta),
    ...all.filter((p) => Boolean(p.beta)),
  ];
}

export function getProvider(id: string): ProviderDefinition | undefined {
  return providers[id];
}

export function providerIds(): string[] {
  return listProviders().map((p) => p.id);
}

export interface ModelTarget {
  provider: ProviderDefinition;
  model: string;
}

/**
 * Resolve a gateway `model` string:
 *  - "provider/model" (preferred, explicit)   e.g. "zai/glm-4.7"
 *  - "provider" (provider default model)      e.g. "qwen"
 *  - "model" (unique across providers)        e.g. "qwen3-max"
 */
export function resolveTarget(model: string): ModelTarget | null {
  const s = model.trim();
  if (!s) return null;
  const slash = s.indexOf("/");
  if (slash > 0) {
    const pid = s.slice(0, slash);
    const m = s.slice(slash + 1);
    const p = providers[pid];
    if (!p) return null;
    return { provider: p, model: m || p.defaultModel };
  }

  const direct = providers[s];
  if (direct) return { provider: direct, model: direct.defaultModel };

  const lower = s.toLowerCase();
  const exactHits: ModelTarget[] = [];
  const ciHits: ModelTarget[] = [];
  for (const p of Object.values(providers)) {
    for (const m of p.models) {
      if (m === s) exactHits.push({ provider: p, model: m });
      if (m.toLowerCase() === lower) ciHits.push({ provider: p, model: m });
    }
  }
  // exact match wins; ambiguous matches return null instead of picking the first
  if (exactHits.length === 1) return exactHits[0]!;
  if (exactHits.length > 1) return null;
  if (ciHits.length === 1) return ciHits[0]!;
  return null;
}

/** Featurized model list for GET /v1/models (live providers first, beta/experimental last). */
export function listModels(): { provider: string; model: string; id: string; name: string; beta?: boolean }[] {
  const out: { provider: string; model: string; id: string; name: string; beta?: boolean }[] = [];
  for (const p of listProviders()) {
    for (const m of p.models) {
      out.push({ provider: p.id, model: m, id: `${p.id}/${m}`, name: p.name, beta: p.beta });
    }
  }
  return out;
}
