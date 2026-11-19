# aibridge

**Turn AI chat websites into OpenAI-compatible local APIs.**

`aibridge` uses your own browser login on popular AI chat sites, captures the
session, and exposes it through a local OpenAI-compatible endpoint — so every
tool that speaks the OpenAI API (and every coding agent) can use the free web
tiers of Qwen, Z.ai GLM, DeepSeek, Xiaomi MiMo, LongCat and Kimi. Grok,
Gemini, ChatGPT and Copilot are wired up and in beta.

```bash
# run with NO arguments — the interactive TUI is the main interface
npx aibridge
```

```bash
# 1a) capture a session (opens a browser; you log in; aibridge takes it from there)
npx aibridge login qwen

# 1b) already signed into Chrome? read the cookies straight out of it over CDP.
#     Works for httpOnly and app-bound (Google) cookies, for every provider at once.
#     Chrome must have been started with the debugger open:
"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222

npx aibridge login gemini --from-chrome        # port defaults to 9222
npx aibridge login chatgpt --from-chrome 9333   # explicit port

# 2) one-shot chat from the terminal
npx aibridge call qwen -p "Explain quaternions in one paragraph"

# 3) or serve the OpenAI-compatible gateway
npx aibridge serve --port 8787
```

```bash
curl http://localhost:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "zai/glm-4.7",
    "stream": true,
    "messages": [{ "role": "user", "content": "hi" }]
  }'
```

## The TUI

Running `aibridge` (or `aibridge tui`) opens a terminal dashboard:

- **Providers** — every provider with logo chip + live session status
  (`✓ ready` / `✗ expired` / `◇ no login needed`), probed in the background.
- **Chat** — pick a provider (⏎), stream answers with reasoning shown inline,
  `/model` to switch models mid-conversation.
- **Login** — run the capture flow from inside the TUI; the browser opens,
  the dashboard wakes up when the session lands.
- **Serve** — start/stop the gateway from the TUI with a live request log.

Everything also exists as classic commands (below) for scripts.

## The daemon and the web dashboard

`aibridge serve` now starts the **whole control plane**, not just the OpenAI
endpoint:

```
http://127.0.0.1:8787/v1/chat/completions   OpenAI-compatible API
http://127.0.0.1:8787/v1/models             model catalog
http://127.0.0.1:8787/ui                    web dashboard (offline, self-contained)
http://127.0.0.1:8787/events                WebSocket event stream
http://127.0.0.1:8787/api/*                 control REST API
```

The dashboard has Overview, Providers, Accounts (add / re-auth), Sessions,
Live Traffic, Orchestrator Runs, Files, Playground, Settings, Logs and a
"Connect your tools" panel with copyable snippets. It is a single HTML file
bundled into the package — no CDN, no build step, works offline. Try the
Playground with `longcat/longcat-chat`; it needs no login.

Both UIs are thin clients of the same control API. Control routes require a
per-session token (printed at startup and embedded in `/ui`); the daemon binds
to `127.0.0.1` and rejects non-loopback hosts. Set `server.apiKeys` in the
config to require a bearer key on `/v1` (`POST /api/keys` generates one).

## Architecture

`ARCHITECTURE.md` describes the full `webbridge` design. This repo implements it
as bounded modules under `src/` (rather than a pnpm monorepo, so the existing
adapters and tests keep working):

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
  generated files served locally with `x_webbridge.files[]` metadata.
- **Reliability** (`src/auth/`, `src/router/`): encrypted credential vault,
  auth state machine with silent refresh, and a limiter with AIMD tuning,
  circuit breakers, affinity, jitter and failover / model aliases.
- **Control plane** (`src/control/`, `src/daemon/`): REST + WebSocket, typed
  errors with recovery actions, structured logs and metrics.
- **Orchestrator** (`src/orchestrator/`, opt-in): `swarm/auto` planner → DAG →
  parallel workers → synthesizer, and `swarm/hedge` L2 speculation.

Configuration lives at `~/.aibridge/config.yaml` (or `WEBBRIDGE_HOME`), is
Zod-validated, fully defaulted, and hot-reloaded. See `ARCHITECTURE.md` §15.

## Why

- Most AI web chats are free; their APIs are not.
- Claude Code, aider, Continue, any OpenAI SDK — they all speak OpenAI.
- Sessions expire: `aibridge` notices and re-runs login capture for you.

## Providers

| provider | models (examples) | login |
|---|---|---|
| **longcat** (longcat.chat) | longcat-chat, longcat-thinking | **none** (anonymous, live-verified) |
| **mimo** (aistudio.xiaomimimo.com) | mimo-v2.5-pro, mimo-v2.5 | browser (AI Studio cookies; send one web chat first) |
| **zai** (chat.z.ai) | glm-4.7 (guest), GLM-5.x on login | optional (guest token works) |
| **deepseek** (chat.deepseek.com) | deepseek-chat, deepseek-reasoner | browser (~24 h token) + wasm PoW |
| **qwen** (chat.qwen.ai) | qwen3.8-max, qwen3.7-plus, … | browser (localStorage JWT) |
| **kimi** (kimi.com) — *beta* | kimi, kimi-search, kimi-research, kimi-k2-thinking | browser (refresh_token / kimi-auth) |
| **grok** (grok.com) — *beta* | grok-chat-fast/auto/expert/heavy | cookie export: F12 → Network → first request → copy `Cookie:` → `aibridge login grok --cookie "…"` |
| **gemini** (gemini.google.com) — *beta* | Gemini models via the web app | same cookie export (see note below) |
| **chatgpt** (chatgpt.com) — *beta* | gpt-5.x via the web app | same cookie export (needs a fresh `cf_clearance`; call within ~15 min) |
| **copilot** (GitHub Copilot) — *beta* | gpt-5.x via Copilot | none — GitHub device code shown in your terminal |
| lmarena, meta, vibes, tencent | — | landing now (see `research/`) |

**Cookie exports** (grok/gemini/chatgpt): Google-family sessions rotate their
tokens every ~40 minutes, so re-export when `aibridge status` says a session
expired. Playwright snapshot logins don't work against modern Google profiles
(app-bound cookie encryption) — the header export is the deterministic path.

Model names resolve flexibly: `zai/glm-4.7`, bare `qwen`, or any unique model
string. `GET /v1/models` lists everything with provider prefixes.

## How it works

1. **Capture** — `aibridge login <provider>` opens the real website in a
   browser; you log in normally; the provider adapter polls `isLoggedIn()`
   and extracts cookies/tokens (`capture()`) from the browser context.
   `--chrome` reuses your real Chrome profile (Google SSO one click away) —
   close Chrome first, the profile allows one process at a time.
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
4. **Re-auth** — a dead session raises a typed error; `serve --auto-reauth`
   re-opens the login browser and retries your request once.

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
aibridge login [provider]     # capture a session (browser, --chrome, or anonymous)
aibridge list                 # providers + status
aibridge status               # saved sessions + validity probes
aibridge models [provider]    # model catalog
aibridge serve [--port 8787] [--log-requests] [--generate-key]
aibridge start [--no-ui]      # daemon alias (4141 by default, headless flag)
aibridge open                 # print / open the web dashboard URL
aibridge call <target> -p "prompt"
aibridge logout [provider]
aibridge doctor               # environment checks
```

## Fair use

`aibridge` drives the same endpoints your browser uses, with your own
account, at human pace. Providers rate-limit aggressively (LongCat especially);
serialized requests are fine, scraping farms are not. Session files are
secrets — never commit them. If you want a production-grade API, buy the
official one; this project exists for personal interoperability.

## Development

```bash
npm test            # offline tests (msw replays captured wire formats)
npx tsc --noEmit    # typecheck
npm run build       # tsup → dist/ (ESM + types)
```

Agent/contributor context lives in [AGENTS.md](AGENTS.md); the reverse-engineered
wire protocol per provider is documented in
[research/Research.md](research/Research.md). MIT licensed.
