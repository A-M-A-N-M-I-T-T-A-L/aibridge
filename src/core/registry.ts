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
  qwen: qwenProvider,
  zai: zaiProvider,
  deepseek: deepseekProvider,
  meta: metaProvider,
  kimi: kimiProvider,
  grok: grokProvider,
  gemini: geminiProvider,
  copilot: copilotProvider,
  chatgpt: chatgptProvider,
  tencent: tencentProvider,
  mimo: mimoProvider,
  longcat: longcatProvider,
  claude: claudeProvider,
  mistral: mistralProvider,
  perplexity: perplexityProvider,
};

export function getProvider(id: string): ProviderDefinition | undefined {
  return providers[id];
}

export function providerIds(): string[] {
  return Object.keys(providers);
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

  const hits: ModelTarget[] = [];
  for (const p of Object.values(providers)) {
    for (const m of p.models) {
      if (m.toLowerCase() === s.toLowerCase()) hits.push({ provider: p, model: m });
    }
  }
  // exact match wins; otherwise unique prefix match
  const exact = hits.find((h) => h.model === s);
  if (exact) return exact;
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    const pref = hits.find((h) => h.model.toLowerCase().startsWith(s.toLowerCase()));
    return pref ?? null;
  }
  return null;
}

/** Featurized model list for GET /v1/models. */
export function listModels(): { provider: string; model: string; id: string; name: string; beta?: boolean }[] {
  const out: { provider: string; model: string; id: string; name: string; beta?: boolean }[] = [];
  for (const p of Object.values(providers)) {
    for (const m of p.models) {
      out.push({ provider: p.id, model: m, id: `${p.id}/${m}`, name: p.name, beta: p.beta });
    }
  }
  return out;
}
