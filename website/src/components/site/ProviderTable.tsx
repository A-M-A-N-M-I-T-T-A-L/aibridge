import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { logoSrc } from "./logos";

/* Rendered statically by Astro (no island directive): the whole thing is plain
   HTML + CSS, nothing here needs hydration. Interactive row behavior isn't
   needed: roadmap rows deliberately don\u2019t link anywhere. */

type Tier = "live" | "beta" | "roadmap";

interface Provider {
  name: string;
  site: string;
  url?: string;
  auth: string;
  models: string;
}

const LIVE: Provider[] = [
  {
    name: "longcat",
    site: "longcat.chat",
    url: "https://longcat.chat",
    auth: "none, anonymous",
    models: "longcat-chat, longcat-thinking",
  },
  {
    name: "deepseek",
    site: "chat.deepseek.com",
    url: "https://chat.deepseek.com",
    auth: "browser login, wasm PoW",
    models: "deepseek-chat, deepseek-reasoner, deepseek-expert",
  },
  {
    name: "gemini",
    site: "gemini.google.com",
    url: "https://gemini.google.com/app",
    auth: "browser login (--from-chrome) or cookie export",
    models: "gemini-flash, gemini-pro, gemini-flash-lite",
  },
  {
    name: "mimo",
    site: "mimo.mi.com",
    url: "https://mimo.mi.com/studio/#/c",
    auth: "browser login, httpOnly cookies",
    models: "mimo-v2.6-pro, mimo-v2.6-flash, mimo-v2.5-pro",
  },
  {
    name: "kimi",
    site: "kimi.ai",
    url: "https://www.kimi.ai/",
    auth: "browser login (2 token shapes)",
    models: "kimi, kimi-search, kimi-research, kimi-k2-thinking",
  },
  {
    name: "grok",
    site: "grok.com",
    url: "https://grok.com/",
    auth: "browser login, WSS mgw gateway",
    models: "grok-chat-fast, auto, expert, heavy",
  },
  {
    name: "claude",
    site: "claude.ai",
    url: "https://claude.ai/",
    auth: "browser login (Google SSO works), full cookie jar",
    models: "claude-sonnet-5, claude-opus-5, claude-haiku-4-5",
  },
  {
    name: "tencent",
    site: "aistudio.tencent.ai",
    url: "https://aistudio.tencent.ai/",
    auth: "browser login, httpOnly hunyuan_token",
    models: "hy4-flash-g, hy4-g, hunyuan-mt-7b-chat-g",
  },
  {
    name: "mistral",
    site: "chat.mistral.ai",
    url: "https://chat.mistral.ai/work",
    auth: "browser login (browser-context fallback for Cloudflare)",
    models: "mistral-large-latest, mistral-medium-latest, magistral-*",
  },
];

const BETA: Provider[] = [
  {
    name: "qwen",
    site: "chat.qwen.ai",
    url: "https://chat.qwen.ai",
    auth: "browser login; completions blocked by Aliyun WAF captcha",
    models: "qwen3.8-max, qwen3.7-plus, qwen3-*",
  },
  {
    name: "zai",
    site: "chat.z.ai",
    url: "https://chat.z.ai",
    auth: "browser login (signed requests); needs browser captcha token",
    models: "glm-5.4, glm-5.3-flash, glm-5.3",
  },
  {
    name: "chatgpt",
    site: "chatgpt.com",
    url: "https://chatgpt.com/",
    auth: "browser login, session + cf_clearance; needs Sentinel token",
    models: "auto, gpt-5-6-thinking, gpt-5-6-t-mini",
  },
  {
    name: "copilot",
    site: "github.com/login/device",
    url: "https://github.com/login/device",
    auth: "GitHub device-code flow (experimental)",
    models: "gpt-5, o4-mini, claude-sonnet-4-5",
  },
  {
    name: "perplexity",
    site: "perplexity.ai",
    url: "https://www.perplexity.ai/",
    auth: "browser login, next-auth cookie jar",
    models: "pplx_pro, turbo, claude50sonnet",
  },
];

const ROADMAP = ["meta"];

function StatusCell({ tier }: { tier: Tier }) {
  return (
    <TableCell className="whitespace-nowrap">
      <Badge
        variant={tier === "live" ? "live" : tier === "beta" ? "beta" : "muted"}
        className="px-2.5 py-1 text-sm"
      >
        {tier}
      </Badge>
    </TableCell>
  );
}

function ProviderRow({ tier, p }: { tier: "live" | "beta"; p: Provider }) {
  return (
    <TableRow>
      <TableCell className="p-name whitespace-normal text-sm font-medium text-ink">
        <span className="p-logo">
          <img src={logoSrc(p.name)} alt="" width={16} height={16} loading="lazy" />
          {p.name}
        </span>
        <span className="cell-detail">
          <span className="cd-line">
            <a className="site-link" href={p.url}>{p.site}</a>
          </span>
          <span className="cd-line">{p.auth}</span>
          <span className="cd-line">{p.models}</span>
        </span>
      </TableCell>
      <td className="cell-wide">
        <a className="site-link" href={p.url}>
          {p.site}
        </a>
      </td>
      <td className="cell-wide">{p.auth}</td>
      <td className="cell-wide">{p.models}</td>
      <StatusCell tier={tier} />
    </TableRow>
  );
}

function RoadmapRow({ name }: { name: string }) {
  return (
    <TableRow>
      <td className="p-name is-dim text-sm font-medium">
        <span className="p-logo">
          <img src={logoSrc(name)} alt="" width={16} height={16} loading="lazy" />
          {name}
        </span>
      </td>
      <td className="cell-wide">-</td>
      <td className="cell-wide">-</td>
      <td className="cell-wide">-</td>
      <StatusCell tier="roadmap" />
    </TableRow>
  );
}

/**
 * The provider matrix. `compact` = doc-page density (no hover, tighter rows).
 * Tailwind arbitrary breakpoints inside island markup: `max-[720px]:hidden`
 * mirrors the docs-grid gutter so the auth column collapses on phones.
 */
export default function ProviderTable({ compact = false }: { compact?: boolean }) {
  return (
    <Table className={compact ? 'text-sm is-compact' : 'text-sm'}>
      <TableCaption className="px-3.5 pt-3 pb-1 text-left text-sm text-dim">
        Providers supported by aibridge: live means a captured session completed a
        live chat stream; beta means implemented and tested while live completions
        are blocked upstream or still awaiting verification; roadmap means research,
        not yet connecting.
      </TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead className="h-10 px-3.5 text-sm text-dim">provider</TableHead>
          <TableHead className="cell-wide h-10 px-3.5 text-sm text-dim">site</TableHead>
          <TableHead className="cell-wide h-10 px-3.5 text-sm text-dim">auth</TableHead>
          <TableHead className="cell-wide h-10 px-3.5 text-sm text-dim">models</TableHead>
          <TableHead className="h-10 px-3.5 text-sm text-dim">status</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {LIVE.map((p) => (
          <ProviderRow key={p.name} tier="live" p={p} />
        ))}
        {BETA.map((p) => (
          <ProviderRow key={p.name} tier="beta" p={p} />
        ))}
        {ROADMAP.map((name) => (
          <RoadmapRow key={name} name={name} />
        ))}
      </TableBody>
    </Table>
  );
}
