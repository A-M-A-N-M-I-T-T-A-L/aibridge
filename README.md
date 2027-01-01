# aibridge

**Turn AI chat websites into OpenAI-compatible local APIs.**

> **Install note (`-g` matters):** npm's sidebar shows `npm i ai-bridge-router` without `-g`, which installs locally so bare `aibridge` won't be recognized on your `PATH`.
>
> - **Recommended (global CLI):** `npm i -g ai-bridge-router` — then run `aibridge` anywhere.
> - **Without `-g`:** run `npx --package ai-bridge-router aibridge` (or `npx aibridge` inside the project where you installed it).
> - **As a library:** `npm i ai-bridge-router` and `import { ... } from "ai-bridge-router"`.

Capture your existing browser login once, and `aibridge` exposes it as a local OpenAI endpoint on `127.0.0.1:8787` — with an interactive **Ink TUI**, an offline **web dashboard** (`/ui`), **Auto Router**, **reasoning effort controls**, and **24 built-in workspace tools** (including synchronous PowerShell/shell execution for creating Excel, PDF, and Word files).

- **Live-verified (10):** LongCat, DeepSeek, Gemini, Xiaomi MiMo, Kimi, Grok, Claude, Tencent AI Studio, Mistral, Meta AI
- **Beta / experimental (5, listed last everywhere):** Qwen, Z.ai GLM, ChatGPT, Perplexity, GitHub Copilot
- **Links:** [Docs & live overview](https://a-m-a-n-m-i-t-t-a-l.github.io/aibridge) · [GitHub](https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge) · [Wire research](research/Research.md)

![aibridge 18-second launch demo](docs/images/launch.gif)

![aibridge dashboard — light mode overview](docs/images/dashboard-overview.png)

## Quickstart

Requires **Node.js 20.10+** (works on Windows, macOS, and Linux). No Playwright browser download needed — `aibridge` uses your installed Chrome, Brave, or Edge.

```bash
# 1. Install globally (provides the `aibridge` CLI command)
npm i -g ai-bridge-router

# 2. Open the interactive TUI (primary interface)
aibridge

# 3. Or capture a provider session directly
aibridge login deepseek

# 4. Already signed in? Capture from a running Chrome/Brave/Edge via CDP
#    (required for Google app-bound cookies such as Gemini)
"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe" --remote-debugging-port=9222
aibridge login gemini --from-chrome

# 5. Run a one-shot prompt or start the local gateway + dashboard
aibridge call longcat -p "Explain quaternions in one paragraph"
aibridge serve --port 8787
```

Call it from any OpenAI SDK or `curl`:

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "stream": true,
    "messages": [{ "role": "user", "content": "hi" }]
  }'
```

## Screenshots

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/dashboard-overview-dark.png" alt="Dashboard overview in dark mode" />
      <br /><sub>Overview — dark mode, health & traffic charts</sub>
    </td>
    <td width="50%">
      <img src="docs/images/dashboard-chat.png" alt="AI Chat with projects, auto router, and 24 workspace tools" />
      <br /><sub>AI Chat — multi-project assistant-ui, 24 workspace tools</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/tui-dashboard.png" alt="Interactive Ink TUI" />
      <br /><sub>Ink TUI — live providers first, beta at the bottom</sub>
    </td>
    <td width="50%">
      <img src="docs/images/site-home.png" alt="Promotional website home page" />
      <br /><sub>Docs & website — Cobalt theme with live showcase</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>More dashboard screenshots</strong> (Memory, Skills, MCP, API Keys)</summary>

<p>
  <img src="docs/images/dashboard-memory.png" alt="Global and project memory" width="49%" />
  <img src="docs/images/dashboard-skills.png" alt="SKILL.md discovery and editor" width="49%" />
</p>
<p>
  <img src="docs/images/dashboard-mcp.png" alt="MCP stdio and HTTP server manager" width="49%" />
  <img src="docs/images/dashboard-keys.png" alt="API keys with expiry, indefinite option, and delete" width="49%" />
</p>

</details>

## What you get

### 1. Local Gateway & Control Plane (`aibridge serve`)

```text
http://127.0.0.1:8787/v1/chat/completions   OpenAI-compatible API ("auto" + reasoning_effort)
http://127.0.0.1:8787/v1/models             107 models across 15 providers (live first, beta last)
http://127.0.0.1:8787/ui                    offline dashboard (zero CDN calls)
http://127.0.0.1:8787/events                WebSocket event stream
http://127.0.0.1:8787/api/*                 control, token import, workspace tools & tasks API
```

- **Overview** — light/dark/system mode, logged-in sessions strip with one-click `Chat` / `Test`, `recharts` request/latency charts, Session Health gauge, searchable providers table (beta/experimental sorted last), and a **Token** button to paste/test/save Bearer tokens directly.
- **AI Chat (`@assistant-ui/react`)** — grouped by project or global, image/file attachments, voice input/TTS, **Auto Router** (ranks healthy live providers), **Reasoning Effort** selector (`Auto` / `Off` / `Low` / `Medium` / `High` / `Max`), collapsible thinking blocks, and inline approval cards for tool calls.
- **Files, Tasks, Memory, Skills, MCP** — multi-project file editing (traversal & secret protected), live background process runner, global/project persistent memory, `SKILL.md` discovery, and stdio/HTTP MCP servers.
- **Traffic & Keys** — session inspection, live WebSocket events, API keys with expiry (`1h` to `1y` or indefinite) and delete, Zod-validated config editor, and client snippets (`curl`, Python, JS/TS, opencode, Cline, Aider).

### 2. Built-in AI Workspace Tools (24 + MCP)

Chat models can work directly inside the active project root (every path is strictly confined via `resolveSafePath`, blocking traversal, symlink escapes, and sensitive files like `.aibridge`, `sessions.json`, and `.ssh`):

| Category | Tools | Approval required |
|---|---|---|
| **Terminal & environment** | `run_command` (synchronous PowerShell/`sh` with timeout & stdout/stderr — enables Python/Node `.xlsx`/`.pdf`/`.docx` generation), `check_environment` (probes runtimes + Python doc libs) | `run_command` |
| **Background tasks** | `run_task`, `get_task_status`, `list_tasks`, `send_task_input`, `kill_task` | `run_task`, `send_task_input`, `kill_task` |
| **Files & binary** | `list_files`, `read_file`, `write_file`, `edit_file` (`replaceAll` option), `search_files`, `glob_files`, `file_info`, `create_directory`, `delete_file`, `move_file`, `copy_file`, `write_binary_file` (base64, max 10 MB) | `write_file`, `edit_file`, `delete_file`, `move_file`, `copy_file`, `write_binary_file` |
| **Memory** | `memory_list`, `memory_save`, `memory_delete` | `memory_delete` |
| **Skills** | `skill_list`, `skill_read` | — |
| **MCP** | Dynamic `mcp__<server>__<tool>` | Yes |

### 3. Interactive TUI (`aibridge`)

| Key | Action |
|---|---|
| `↑` / `↓` | Select provider (live first, beta last) |
| `⏎` | Start chat with streaming + inline reasoning |
| `m` / `Ctrl+M` / `/model` | Switch model on the dashboard or mid-chat |
| `l` / `R` | Login / re-auth (uses running Chrome/Brave/Edge CDP first) |
| `s` | Start/stop gateway with live request log |
| `u` | Open `http://127.0.0.1:8787/ui` in your browser |
| `q` | Quit |

## Providers

Live providers always appear **before** beta/experimental providers across the registry, CLI, TUI, `/v1/models`, dashboard, and website. **15 providers · 107 models** total (10 live, 5 beta).

### Live (10)

| Provider | Example models | Auth / notes |
|---|---|---|
| **longcat** (`longcat.chat`) | `longcat-chat`, `longcat-thinking` | Anonymous — no login needed |
| **deepseek** (`chat.deepseek.com`) | `deepseek-chat`, `deepseek-reasoner`, `deepseek-expert`, `deepseek-vision` | Browser (~24h token) + bundled wasm PoW |
| **gemini** (`gemini.google.com`) | `gemini-auto`, `gemini-helium`, `gemini-neon`, `gemini-flash`, `gemini-pro` | `--from-chrome` or cookie export; `Low`/`Medium`/`High` thinking; rotates ~40 min |
| **mimo** (`mimo.mi.com`) | `mimo-v2.6-pro`, `mimo-v2.6-flash`, `mimo-v2.5-pro` | Browser login (MiMo Studio httpOnly cookies) |
| **kimi** (`kimi.ai`) | `kimi`, `kimi-search`, `kimi-research`, `kimi-k2-thinking` | Browser login (`refresh_token` or `kimi-auth` JWT) |
| **grok** (`grok.com`) | `grok-chat-fast`, `grok-chat-auto`, `grok-chat-expert`, `grok-chat-heavy` | Browser login (`--from-chrome`) cookie jar; WSS `mgw` |
| **claude** (`claude.ai`) | `claude-sonnet-5`, `claude-opus-5`, `claude-haiku-4-5` | Browser login (`--from-chrome`), full cookie jar |
| **tencent** (`aistudio.tencent.ai`) | `hy4-flash-g`, `hy4-g`, `hunyuan-mt-7b-chat-g` | Browser login (`--from-chrome`), httpOnly `hunyuan_token` |
| **mistral** (`chat.mistral.ai`) | `mistral-large-latest`, `mistral-medium-latest`, `magistral-*` | Browser login; Chromium fallback for Cloudflare |
| **meta** (`meta.ai`) | `llama-4`, `llama-4-maverick`, `llama-4-scout` (aliases) | Browser login; headless web driver (cleans up temp chat + restores mode) |

### Beta / experimental (5)

| Provider | Example models | Status / notes |
|---|---|---|
| **qwen** (`chat.qwen.ai`) | `qwen4-max`, `qwen3.8-max`, `qwen3.8-omni-flash`, `qwen3.7-plus` | Refresh (`auth.qwen.ai`), validate, models & Token import live-verified; chat blocked upstream by Aliyun Baxia slider (`captcha_required`) |
| **zai** (`chat.z.ai`) | `glm-5.4`, `glm-5.3-flash`, `glm-5.3` | Signed requests (`prod-fe-1.2.115`); validate live-verified; chat hits interactive Aliyun captcha |
| **chatgpt** (`chatgpt.com`) | `auto`, `gpt-5-6-thinking`, `gpt-5-6-t-mini` | Session + `cf_clearance`; chat needs Sentinel Turnstile token |
| **copilot** (GitHub Copilot) | `gpt-5`, `o4-mini`, `claude-sonnet-4-5` | Experimental GitHub device-code flow; completions require a Copilot seat |
| **perplexity** (`perplexity.ai`) | `pplx_pro`, `pplx_alpha`, `turbo`, `claude50sonnet` | Implemented with 28 wire tests + Cloudflare fallback; live capture pending |

Model names resolve flexibly (`gemini/gemini-neon`, `zai/glm-5.4`, bare `deepseek`, or any unique model id).

## CLI Reference

```text
aibridge                      # Interactive TUI (default)
aibridge login [provider]     # Capture session (browser, --from-chrome [port], --cookie, or anonymous)
aibridge list                 # Providers and session status (live first, beta last)
aibridge status               # Saved sessions + validity probes
aibridge models [provider]    # Model catalog
aibridge serve [flags]        # OpenAI API + control plane + /ui (--port, --host, --generate-key)
aibridge start [--no-ui]      # Daemon alias with headless option
aibridge open [--port 8787]   # Open the dashboard URL
aibridge call <target> -p ""  # One-shot prompt (--thinking, --no-reasoning, --no-stream)
aibridge logout [provider]    # Remove saved session
aibridge doctor               # Environment, browser, CDP, and wasm diagnostics
```

## Programmatic Use

```ts
import { interactiveLogin, chatStream } from "ai-bridge-router";

await interactiveLogin("deepseek");
for await (const chunk of chatStream("deepseek", [{ role: "user", content: "hi" }])) {
  process.stdout.write(chunk.content ?? "");
}
```

Or mount the gateway directly in Fastify:

```ts
import { createGateway } from "ai-bridge-router/gateway";

const app = await createGateway({ port: 8787 });
```

## Security & Fair Use

- **Loopback-only by default:** binds to `127.0.0.1`; control routes require `x-aibridge-token`. Set `server.apiKeys` (or generate keys in `/ui`) to protect `/v1`.
- **Sessions are secrets:** credentials live in `~/.aibridge/sessions.json` (override with `AIBRIDGE_HOME`). Never commit or share that directory.
- **Personal interoperability:** `aibridge` drives the same endpoints your browser uses with your own account. Respect provider rate limits and terms of service.

## Architecture & Development

```text
src/core/          pipeline, registry, cookies, CDP capture, HTTP/SSE
src/providers/     15 web adapters + vendored DeepSeek wasm PoW solver
src/tools/         tool-call emulation, streaming parser, JSON repair + Ajv
src/sessions/      prefix hashing, continue/fork/replay-tail, compaction
src/media/         attachments & content-addressed blob store
src/auth/          AES-256-GCM vault & auth state machine
src/router/        rate limits, AIMD, circuit breaker, failover, aliases
src/control/       REST + WS API, 24 workspace tools, MCP, memory, skills
dashboard/         React + @assistant-ui/react + shadcn/ui dashboard → dist/ui/
website/           Astro marketing & docs site (Cobalt theme) → website/dist/
research/          reverse-engineered wire specs (source of truth per adapter)
```

```bash
npm test            # 414 offline tests / 38 files (msw + Ink TUI + fake CDP)
npx tsc --noEmit    # strict TypeScript check
npm run build       # tsup → dist/ + dashboard → dist/ui/
```

See [AGENTS.md](AGENTS.md) for contributor conventions, [ARCHITECTURE.md](ARCHITECTURE.md) for control-plane design, and [TESTING.md](TESTING.md) for manual live smoke tests. MIT licensed.
