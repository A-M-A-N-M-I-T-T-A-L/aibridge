# aibridge

**Turn AI chat websites into OpenAI-compatible local APIs.**

`aibridge` uses your own browser login on popular AI chat sites, captures the
session, and exposes it through a local OpenAI-compatible endpoint — so every
tool that speaks the OpenAI API (and every coding agent) can use the free web
tiers of **LongCat, DeepSeek, Gemini, Xiaomi MiMo, Kimi, Grok, Claude, Tencent
AI Studio, Mistral and Meta AI** (live-verified). Qwen, Z.ai GLM, ChatGPT,
Perplexity and experimental Copilot are implemented in beta.

Docs & live overview: <https://a-m-a-n-m-i-t-t-a-l.github.io/aibridge> ·
Source: <https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge>

![aibridge dashboard — light mode overview](docs/images/dashboard-overview.png)

<p>
  <img src="docs/images/dashboard-overview-dark.png" alt="aibridge dashboard — dark mode overview" width="49%" />
  <img src="docs/images/dashboard-chat.png" alt="aibridge AI Chat powered by assistant-ui with projects, attachments, voice, Auto Router and reasoning effort" width="49%" />
</p>
<p>
  <img src="docs/images/dashboard-memory.png" alt="aibridge global and project memory" width="49%" />
  <img src="docs/images/dashboard-skills.png" alt="aibridge SKILL.md discovery and editor" width="49%" />
</p>
<p>
  <img src="docs/images/dashboard-mcp.png" alt="aibridge MCP stdio and HTTP server manager" width="49%" />
  <img src="docs/images/dashboard-keys.png" alt="aibridge API keys with expiry, indefinite option, and delete" width="49%" />
</p>
<p>
  <img src="docs/images/tui-dashboard.png" alt="aibridge interactive Ink TUI" width="49%" />
  <img src="docs/images/site-home.png" alt="aibridge documentation website (Cobalt theme)" width="49%" />
</p>

```bash
# run with NO arguments — the interactive TUI is the main interface
npx aibridge
```

```bash
# 1a) capture a session (opens a browser; you log in; aibridge takes it from there)
npx aibridge login qwen

# 1b) already signed in? read the session straight out of a running Chrome / Brave /
#     Chromium over CDP. Works for httpOnly and app-bound (Google) cookies, and
#     drives a throwaway tab through the provider's own capture(). The browser must
#     have been started with the debugger open (Brave works the same way):
"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222
# or: "C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe" --remote-debugging-port=9222

npx aibridge login gemini --from-chrome        # port defaults to 9222
npx aibridge login chatgpt --from-chrome 9333   # explicit port
# the tab must already be signed in — signed-out tabs are rejected, never saved

# 2) one-shot chat from the terminal
npx aibridge call qwen -p "Explain quaternions in one paragraph"

# 3) or serve the OpenAI-compatible gateway
npx aibridge serve --port 8787
```

```bash
curl http://localhost:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "longcat/longcat-chat",
    "stream": true,
    "messages": [{ "role": "user", "content": "hi" }]
  }'
```

## The TUI

Running `aibridge` (or `aibridge tui`) opens a terminal dashboard:

- **Providers** — every provider with logo chip + live session status
  (`✓ ready` / `✗ expired` / `◇ no login needed`), probed in the background.
- **Model picker (`m` / `Ctrl+M` / `/model`)** — switch models with arrow keys
  on the dashboard (`m`) or mid-conversation inside chat (`/model` or `Ctrl+M`).
- **Open dashboard (`u`)** — starts the local daemon if needed and opens
  `http://127.0.0.1:8787/ui` directly in your browser.
- **Chat** — pick a provider (⏎), stream answers with reasoning shown inline.
- **Login (`l` / `R`)** — auto-detects your running Chrome/Brave/Edge CDP
  session first (no relogin), or opens your installed browser cleanly with a
  persistent profile (no Playwright download, no `--no-sandbox` banner).
- **Serve (`s`)** — start/stop the gateway from the TUI with a live request log.

Everything also exists as classic commands (below) for scripts.

## The daemon and the web dashboard

`aibridge serve` starts the **whole control plane**, not just the OpenAI
endpoint:

```
http://127.0.0.1:8787/v1/chat/completions   OpenAI-compatible API (supports "model": "auto" + reasoning_effort)
http://127.0.0.1:8787/v1/models             model catalog (incl. "auto")
http://127.0.0.1:8787/ui                    offline web dashboard (light + dark mode, charts, assistant-ui)
http://127.0.0.1:8787/events                WebSocket event stream
http://127.0.0.1:8787/api/*                 control, workspace file tools & background task API
```

The bundled dashboard (`/ui`, built from `dashboard/` to `dist/ui/` — zero CDN
calls, works fully offline) includes:

- **Overview** — light & dark mode toggle, logged-in sessions strip with
  one-click `Chat` / `Test`, `recharts` request/latency graphs and Session
  Health arc gauge, live Activity Feed, and searchable providers table.
- **AI Chat (`@assistant-ui/react`)** — defaults to **Auto Router**
  (`"model": "auto"`, which ranks healthy live providers and shows which model
  served each reply), includes a **Reasoning Effort** selector
  (`Auto` / `Off` / `Low` / `Medium` / `High` / `Max`) whenever supported,
  collapsible thinking blocks, markdown rendering, and inline approval cards
  for local file edits (`list_files`, `read_file`, `write_file`, `edit_file`,
  `search_files`) and background tasks (`run_task`, `get_task_status`).
- **Files** — browse and edit files inside a configurable workspace root
  (path-traversal and credential-file protected).
- **Tasks** — run long-running shell commands with live streamed stdout/stderr,
  stdin input, elapsed timer, exit codes, and process-tree kill.
- **Traffic & Connect** — saved sessions, live WebSocket events, API key
  generator, config editor, and copyable harness snippets (`curl`, Python,
  JS/TS, opencode, Cline, Aider).

Both UIs are thin clients of the same control API. Control routes require a
per-session token (printed at startup and embedded in `/ui`); the daemon binds
to `127.0.0.1` and rejects non-loopback hosts. Set `server.apiKeys` in the
config to require a bearer key on `/v1` (`POST /api/keys` generates one).

## Architecture

`ARCHITECTURE.md` describes the full control-plane design. This repo
implements it as bounded modules under `src/` (rather than a pnpm monorepo, so
the existing adapters and tests keep working). Wire extensions use the
`x_aibridge` key, control routes expect `x-aibridge-token`, and environment
configuration uses `AIBRIDGE_HOME`, `AIBRIDGE_KEY`, and
`AIBRIDGE_BROWSER_EXECUTABLE`:

- **Provider-agnostic core** (`src/core/`): normalize → attachments → tools →
  sessions → router → adapter → stream translator → record.
- **Tool-call emulation** (`src/tools/`): a text protocol in the prompt, a
  hold-back streaming parser, JSON repair + Ajv validation, tiered rendering
  and hidden corrective turns — so a text-only web chat behaves like a
  function-calling model.
- **Sessions** (`src/sessions/`): stateless OpenAI requests mapped onto stateful
  chats with cumulative prefix hashes; continue / fork / replay-tail, edit,
  revert, and bridge-level compaction.
- **Media** (`src/media/`): image/file inputs with a SHA-256 upload cache, and
  generated files served locally with `x_aibridge.files[]` metadata.
- **Reliability** (`src/auth/`, `src/router/`): encrypted credential vault,
  auth state machine with silent refresh, and a limiter with AIMD tuning,
  circuit breakers, affinity, jitter and failover / model aliases.
- **Control plane** (`src/control/`, `src/daemon/`): REST + WebSocket, typed
  errors with recovery actions, structured logs and metrics.
- **Orchestrator** (`src/orchestrator/`, opt-in): `swarm/auto` planner → DAG →
  parallel workers → synthesizer, and `swarm/hedge` L2 speculation.

Configuration lives at `~/.aibridge/config.yaml` (override with
`AIBRIDGE_HOME`), is Zod-validated, fully defaulted, and hot-reloaded. See
`ARCHITECTURE.md` §15.

## Why

- Most AI web chats are free; their APIs are not.
- Claude Code, aider, Continue, any OpenAI SDK — they all speak OpenAI.
- Sessions expire: `aibridge` notices and re-runs login capture for you.

## Providers

| provider | models (examples) | login |
|---|---|---|
| **longcat** (longcat.chat) | longcat-chat, longcat-thinking | **none** (anonymous, live-verified) |
| **deepseek** (chat.deepseek.com) | deepseek-chat, deepseek-reasoner, deepseek-expert | browser (~24 h token) + wasm PoW (live-verified) |
| **gemini** (gemini.google.com) | gemini-auto, gemini-helium, gemini-neon, gemini-flash, gemini-pro, gemini-flash-lite | browser login (`--from-chrome`) or cookie export; `Low`/`Medium`/`High` thinking levels; sessions rotate ~40 min (live-verified) |
| **mimo** (mimo.mi.com) | mimo-v2.6-pro, mimo-v2.6-flash, mimo-v2.5-pro | browser (MiMo Studio cookies, httpOnly) (live-verified) |
| **kimi** (kimi.ai) | kimi, kimi-search, kimi-research, kimi-k2-thinking | browser (`refresh_token` or `kimi-auth` JWT) (live-verified) |
| **grok** (grok.com) | grok-chat-fast/auto/expert/heavy | browser login (`--from-chrome`) cookie jar (live-verified) |
| **claude** (claude.ai) | claude-sonnet-5, claude-opus-5, claude-haiku-4-5 | browser login (`--from-chrome`), full cookie jar (live-verified) |
| **tencent** (aistudio.tencent.ai) | hy4-flash-g, hy4-g, hunyuan-mt-7b-chat-g | browser login (`--from-chrome`), httpOnly `hunyuan_token` (live-verified) |
| **mistral** (chat.mistral.ai) | mistral-large-latest, mistral-medium-latest, magistral-* | browser login (`--from-chrome`); browser-context fallback for Cloudflare (live-verified) |
| **meta** (meta.ai) | llama-4, llama-4-maverick, llama-4-scout (aliases) | browser login (`--from-chrome`); headless web-app driver keeps DGW WebSocket chat in-browser (live-verified) |
| **qwen** (chat.qwen.ai) — *beta* | qwen4-max, qwen3.8-max, qwen3.7-plus, qwen3-* | browser (localStorage JWT auto-refreshed via `auth.qwen.ai`, or `base64(access\|refresh)`); refresh/validate/models live-verified (2026-12-31), chat blocked upstream by Aliyun Baxia slider (`captcha_required`) |
| **zai** (chat.z.ai) — *beta* | glm-5.4, glm-5.3-flash, glm-5.3 | browser (signed requests + device id, ~1 h TTL); validate live-verified (2026-12-27), chat hits interactive Aliyun captcha |
| **chatgpt** (chatgpt.com) — *beta* | auto, gpt-5-6-thinking, gpt-5-6-t-mini | browser login (`--from-chrome`), session + `cf_clearance`; chat needs Sentinel Turnstile |
| **perplexity** (perplexity.ai) — *beta* | pplx_pro, pplx_alpha, turbo, claude50sonnet | browser login (`--from-chrome`), next-auth cookie jar; adapter + 26 tests, live capture pending |
| **copilot** (GitHub Copilot) — *beta, experimental* | gpt-5, o4-mini, claude-sonnet-4-5 | none — GitHub device code shown in your terminal; completion needs a Copilot seat |

15 providers are registered (10 live-verified + 5 beta).

Meta AI's chat runs over a server-validated DGW WebSocket, so its adapter drives
the real www.meta.ai web app in headless Chromium with your captured `.meta.ai`
cookies injected. It streams Thinking/Instant output, best-effort deletes each
call's temporary conversation, and restores the account's previous mode. See
[`TESTING.md`](TESTING.md#13c-meta-ai--browser-driven-live-smoke-test-manual-guide)
for a step-by-step live smoke test.

**Cookie exports & `--from-chrome`**: Google-family sessions rotate their
tokens every ~40 minutes, so re-capture when `aibridge status` says a session
expired. `aibridge login <provider> --from-chrome` drives a throwaway tab in
your running Chrome/Brave over CDP and works with app-bound (`v20`) cookies;
`aibridge login <provider> --cookie "<Cookie header>"` is the manual fallback.
Playwright snapshot logins don't work against modern Google profiles
(app-bound cookie encryption).

Model names resolve flexibly: `zai/glm-5.4`, bare `qwen`, or any unique model
string. `GET /v1/models` lists everything with provider prefixes.

## How it works

1. **Capture** — `aibridge login <provider>` auto-detects your installed
   Chrome, Brave, Edge, Chromium, or Vivaldi (or a running CDP-enabled browser)
   — no `npx playwright install` download is needed. You log in normally; the
   provider adapter polls `isLoggedIn()` and extracts cookies/tokens
   (`capture()`). Override the browser binary with
   `AIBRIDGE_BROWSER_EXECUTABLE`.
   `--from-chrome [port]` skips the launch and attaches to your already-running
   Chrome/Brave/Chromium over CDP (the only path that works with Google's
   app-bound cookies). `--chrome` reuses a real Chrome profile — close Chrome
   first, the profile allows one process at a time.
   Anonymous providers skip the browser entirely and mint device tokens
   (`captureNoBrowser()`). httpOnly cookies are merged from the browser jar
   after capture, so sessions that hide tokens behind `HttpOnly` work too.
2. **Store** — the session lands in `~/.aibridge/sessions.json` (override with
   `AIBRIDGE_HOME`; legacy `~/.websession` is migrated automatically).
   Treat it like a secrets file — it contains live tokens.
3. **Serve** — the gateway maps OpenAI requests onto each provider's private web
   protocol: PoW headers for DeepSeek, two-layer request signing for Z.ai,
   httpOnly-cookie sessions for MiMo's AI Studio, display-scaffold bodies for
   LongCat — all reverse-engineered and documented in [`research/`](research/Research.md).
4. **Re-auth** — a dead session raises a typed error; re-run `aibridge login <provider>` (or press `R` in the TUI / Re-auth in `/ui`). `serve --auto-reauth` prints a warning in daemon mode until interactive re-auth hooks are wired.

## Programmatic use

```ts
import { interactiveLogin, chatStream } from "aibridge";

await interactiveLogin("qwen");            // opens the browser once
for await (const chunk of chatStream("qwen", [{ role: "user", content: "hi" }])) {
  process.stdout.write(chunk.content ?? "");
}
```

Or host the gateway inside your own fastify app:

```ts
import { createGateway } from "aibridge/gateway";

const app = await createGateway({ port: 8787 });
```

## CLI

```
aibridge                      # TUI (default)
aibridge login [provider]     # capture a session (browser, --chrome, --from-chrome [port], --cookie, or anonymous)
aibridge list                 # providers + status
aibridge status               # saved sessions + validity probes
aibridge models [provider]    # model catalog
aibridge serve [--port 8787] [--host 127.0.0.1] [--auto-reauth] [--log-requests] [--generate-key]
aibridge start [--port 8787] [--no-ui] [--generate-key]   # daemon alias, headless flag
aibridge open [--port 8787]   # print / open the web dashboard URL
aibridge call <target> -p "prompt" [--thinking] [--no-reasoning] [--no-stream]
aibridge logout [provider]
aibridge doctor               # environment checks
aibridge tui                  # interactive TUI (same as running aibridge with no args)
```

## Fair use

`aibridge` drives the same endpoints your browser uses, with your own
account, at human pace. Providers rate-limit aggressively (LongCat especially);
serialized requests are fine, scraping farms are not. Session files are
secrets — never commit them. If you want a production-grade API, buy the
official one; this project exists for personal interoperability.

## Development

```bash
npm test            # 381 offline tests / 38 files (msw replays captured wire formats)
npx tsc --noEmit    # typecheck
npm run build       # tsup → dist/ + Vite dashboard → dist/ui/
```

Agent/contributor context lives in [AGENTS.md](AGENTS.md); the reverse-engineered
wire protocol per provider is documented in
[research/Research.md](research/Research.md). MIT licensed.
