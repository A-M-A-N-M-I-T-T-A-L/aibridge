export type ProviderTier = 'live' | 'beta';

export interface ProviderEntry {
  name: string;
  site: string;
  url: string;
  auth: string;
  models: string;
  tier: ProviderTier;
  highlight?: boolean;
}

/**
 * Single source of truth for all provider metadata across /, /providers, and /docs.
 * Flip a provider's `tier` (and update its `auth` note) here to keep every count,
 * chip, badge, and summary synchronized across the entire site.
 */
export const PROVIDERS: ProviderEntry[] = [
  {
    name: 'longcat',
    site: 'longcat.chat',
    url: 'https://longcat.chat',
    auth: 'Anonymous, no login required',
    models: 'longcat-chat, longcat-thinking',
    tier: 'live',
    highlight: true,
  },
  {
    name: 'deepseek',
    site: 'chat.deepseek.com',
    url: 'https://chat.deepseek.com',
    auth: 'Browser login, wasm PoW',
    models: 'deepseek-chat, deepseek-reasoner, deepseek-expert',
    tier: 'live',
  },
  {
    name: 'gemini',
    site: 'gemini.google.com',
    url: 'https://gemini.google.com/app',
    auth: 'Browser login (--from-chrome) or cookie export',
    models: 'gemini-auto, gemini-helium, gemini-neon, gemini-flash, gemini-pro',
    tier: 'live',
  },
  {
    name: 'mimo',
    site: 'mimo.mi.com',
    url: 'https://mimo.mi.com/studio/#/c',
    auth: 'Browser login, httpOnly cookies',
    models: 'mimo-v2.6-pro, mimo-v2.6-flash, mimo-v2.5-pro',
    tier: 'live',
  },
  {
    name: 'kimi',
    site: 'kimi.ai',
    url: 'https://www.kimi.ai/',
    auth: 'Browser login (two token shapes)',
    models: 'kimi, kimi-search, kimi-research, kimi-k2-thinking',
    tier: 'live',
  },
  {
    name: 'grok',
    site: 'grok.com',
    url: 'https://grok.com/',
    auth: 'Browser login, WSS mgw gateway',
    models: 'grok-chat-fast, auto, expert, heavy',
    tier: 'live',
  },
  {
    name: 'claude',
    site: 'claude.ai',
    url: 'https://claude.ai/',
    auth: 'Browser login (Google SSO works), full cookie jar',
    models: 'claude-sonnet-5, claude-opus-5, claude-haiku-4-5',
    tier: 'live',
  },
  {
    name: 'tencent',
    site: 'aistudio.tencent.ai',
    url: 'https://aistudio.tencent.ai/',
    auth: 'Browser login, httpOnly hunyuan_token',
    models: 'hy4-flash-g, hy4-g, hunyuan-mt-7b-chat-g',
    tier: 'live',
  },
  {
    name: 'mistral',
    site: 'chat.mistral.ai',
    url: 'https://chat.mistral.ai/work',
    auth: 'Browser login (browser fallback for Cloudflare)',
    models: 'mistral-large-latest, mistral-medium-latest, magistral-*',
    tier: 'live',
  },
  {
    name: 'meta',
    site: 'meta.ai',
    url: 'https://www.meta.ai/',
    auth: 'Browser login (--from-chrome), headless web driver',
    models: 'llama-4, llama-4-maverick, llama-4-scout (aliases)',
    tier: 'live',
  },
  {
    name: 'qwen',
    site: 'chat.qwen.ai',
    url: 'https://chat.qwen.ai',
    auth: 'JWT auto-refresh or dashboard Token import; chat hit Aliyun Baxia captcha',
    models: 'qwen4-max, qwen3.8-max, qwen3.8-omni-flash, qwen3.7-plus',
    tier: 'beta',
  },
  {
    name: 'zai',
    site: 'chat.z.ai',
    url: 'https://chat.z.ai',
    auth: 'Browser login (signed requests); needs browser captcha token',
    models: 'glm-5.4, glm-5.3-flash, glm-5.3',
    tier: 'beta',
  },
  {
    name: 'chatgpt',
    site: 'chatgpt.com',
    url: 'https://chatgpt.com/',
    auth: 'Browser login, session + cf_clearance; needs Sentinel token',
    models: 'auto, gpt-5-6-thinking, gpt-5-6-t-mini',
    tier: 'beta',
  },
  {
    name: 'copilot',
    site: 'github.com/login/device',
    url: 'https://github.com/login/device',
    auth: 'GitHub device-code flow (experimental)',
    models: 'gpt-5, o4-mini, claude-sonnet-4-5',
    tier: 'beta',
  },
  {
    name: 'perplexity',
    site: 'perplexity.ai',
    url: 'https://www.perplexity.ai/',
    auth: 'Browser login, next-auth cookie jar',
    models: 'pplx_pro, turbo, claude50sonnet',
    tier: 'beta',
  },
];

export const LIVE_PROVIDERS = PROVIDERS.filter((p) => p.tier === 'live');
export const BETA_PROVIDERS = PROVIDERS.filter((p) => p.tier === 'beta');
export const TOTAL_PROVIDERS = PROVIDERS.length;
export const TOTAL_MODELS = 107;
export const TOTAL_TOOLS = 24;
export const TOTAL_COMMANDS = 10;
export const REPO_URL = 'https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge';
export const RESEARCH_URL = `${REPO_URL}/tree/master/research/providers`;
