import { cn } from '@/lib/utils';
import { logoSrc } from './logos';

/* The provider field: every name in the jar, set as chips. Static on purpose,
   one ambient loop on the page is enough (the wire above carries it). */

const TIERS: { name: string; tier: 'live' | 'beta' | 'roadmap' }[] = [
  { name: 'longcat', tier: 'live' },
  { name: 'deepseek', tier: 'live' },
  { name: 'gemini', tier: 'live' },
  { name: 'mimo', tier: 'live' },
  { name: 'kimi', tier: 'live' },
  { name: 'grok', tier: 'live' },
  { name: 'claude', tier: 'live' },
  { name: 'tencent', tier: 'live' },
  { name: 'mistral', tier: 'live' },
  { name: 'qwen', tier: 'beta' },
  { name: 'zai', tier: 'beta' },
  { name: 'chatgpt', tier: 'beta' },
  { name: 'copilot', tier: 'beta' },
  { name: 'perplexity', tier: 'beta' },
  { name: 'meta', tier: 'roadmap' },
];

/** Every provider name, with its tier read from the chip's own weight. */
export default function ProviderField() {
  return (
    <ul className="strip-row" aria-label="Providers, by tier">
      {TIERS.map((t) => (
        <li
          key={t.name}
          className={cn(
            'strip-chip',
            t.tier === 'beta' && 'is-beta',
            t.tier === 'roadmap' && 'is-someday',
          )}
        >
          <img src={logoSrc(t.name)} alt="" width={16} height={16} loading="lazy" />
          <span>{t.name}</span>
        </li>
      ))}
    </ul>
  );
}
