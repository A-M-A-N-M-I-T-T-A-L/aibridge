# Testing `aibridge`

A visual, copy-pasteable guide to testing all three surfaces of this project:

1. **Terminal** — the automated suite, the Ink TUI, and the CLI/gateway.
2. **Web dashboard** — the control plane served by the daemon at `/ui`.
3. **Marketing/docs website** — the Astro site, including its in-page assistant.

> All commands below run from the repository root in PowerShell unless stated
> otherwise. Node ≥ 20.10 is required.

---

## 0. One-time setup

```powershell
npm install
npx tsc --noEmit        # typecheck — must be silent
npm test                # offline suite
npm run build           # tsup → dist/ + smoke import
```

The **fastest full check** before touching anything else:

```powershell
npx tsc --noEmit; npm test; npm run build
```

Expected: `tsc` prints nothing, `npm test` reports **356 passed / 36 files**,
`npm run build` ends with `index ok: …`.

**Tip — keep test state isolated.** Everything (sessions, config, vault, blobs,
stateful sessions) lives under one home directory. Point it at a scratch folder
so you never touch your real browser sessions:

```powershell
$env:AIBRIDGE_HOME = 'C:\Users\HP\AppData\Local\Temp\aibridge-test-home'
New-Item -ItemType Directory -Force -Path $env:AIBRIDGE_HOME | Out-Null
```

Set that once per terminal session before running any CLI/daemon command.

---

## 1. Terminal testing

### 1.1 The automated suite

```powershell
npm test                         # everything (vitest, offline, msw + fake terminal)
npx vitest tests/longcat.test.ts # one provider's wire-format tests
npx vitest --watch               # watch mode while developing
npx tsc --noEmit                 # strict typecheck
```

Tests are grouped by subsystem: `tests/tools.test.ts` (tool-call emulation),
`tests/sessions.test.ts` (prefix hashing / fork / compaction),
`tests/router.test.ts` (limiter / circuit breaker), `tests/control.test.ts`
(real daemon via Fastify `inject`), `tests/orchestrator.test.ts`,
`tests/conformance.test.ts` (agent loop + chaos), and one `tests/<provider>.test.ts`
per adapter.

### 1.2 The Ink TUI

```powershell
npm run build      # the TUI runs from dist/
npm run cli        # or: node dist/cli.js tui
```

![The Ink TUI dashboard](docs/images/tui-dashboard.png)

What to check:

| Key | Action | Expected |
|---|---|---|
| `↑` / `↓` | move selection | highlight changes between providers |
| `⏎` | enter chat with selected provider | streaming chat view opens |
| `l` | login view | browser-capture feed appears |
| `R` | one-key re-auth | starts re-capture for the selected provider |
| `s` | serve view | daemon starts; URL + dashboard URL printed |
| `r` | re-probe all sessions | statuses refresh (`✓ ready`, `✗ expired`, …) |
| `q` / `Ctrl+C` | quit | process exits cleanly |

In **chat**, type `/model <id>` to switch models, `/clear` to reset, `/back`
to return to the dashboard. Press `Enter` to send, `Ctrl+C` to abort a stream.

### 1.3 CLI smoke test (anonymous longcat — no login needed)

```powershell
$env:AIBRIDGE_HOME = 'C:\Users\HP\AppData\Local\Temp\aibridge-test-home'
node dist/cli.js login longcat
node dist/cli.js models longcat
node dist/cli.js status
node dist/cli.js call longcat -p "Say hi in one short sentence"
```

`login longcat` must print `✓ longcat: session captured (no login required)`.
`models` prints `longcat/longcat-chat` and `longcat/longcat-thinking`.

### 1.3b Capture from a running Chrome / Brave (`--from-chrome`)

Start Chrome or Brave with the debugger open on its real profile (Brave works
identically — it is Chromium, so `v20` app-bound Google cookies decrypt inside
the browser):

```powershell
& "C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe" --remote-debugging-port=9222
node dist/cli.js login gemini --from-chrome 9222
```

`--from-chrome [port]` opens a throwaway tab, waits up to 10 s for the
provider's own `isLoggedIn()` check, runs `capture()`, merges the browser's
cookie jar for the provider origin, then closes the tab. A signed-out tab fails
cleanly with `not signed in in the running browser` and saves nothing. Works for
any provider whose site is signed in in that browser profile (qwen, zai,
deepseek, gemini, chatgpt, kimi, mimo, grok, claude, tencent, mistral, meta, …);
providers whose credentials live in httpOnly cookies depend on this merge.
Meta AI has its own walkthrough in §1.3c.

> LongCat is IP-rate-limited. If `call` prints
> `IP-level rate limit … 操作太快啦`, that is the provider, not the bridge —
> wait 1–5 minutes and retry. See §5.

### 1.3c Meta AI — browser-driven live smoke test (manual guide)

Meta AI's chat runs over its DGW WebSocket with server-validated frames, so
there is no replayable HTTP chat endpoint. The adapter instead injects your
captured `.meta.ai` cookies into headless Chromium, drives the real
www.meta.ai composer, streams the Thinking/Instant response, deletes the
temporary conversation it created, and restores your account's previous mode.
Each call launches a real headless browser, so expect roughly **8–35 s** per
request (Thinking answers take longer than Instant).

> **Secrets:** the saved session in `~/.aibridge/sessions.json` (or
> `$AIBRIDGE_HOME`) contains live cookies. Never paste cookie values into a
> transcript, chat, issue, or commit. `aibridge login` only prints a cookie
> count — capture output is safe to share, cookie values are not.

**Prerequisites**

- `node dist/cli.js` built from the repo root (`npm run build`).
- A real Chrome or Brave profile signed in at `https://www.meta.ai/` with a
  Facebook or Instagram account (the consumer app has no Google login).
- That browser started with remote debugging open:
  `"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222`
  (Brave works the same way).
- Optional: an isolated session home so this test doesn't touch your real
  sessions. Set it once per terminal and keep it for every command below:
  ```powershell
  $env:AIBRIDGE_HOME = 'C:\Users\HP\AppData\Local\Temp\aibridge-meta-test'
  New-Item -ItemType Directory -Force -Path $env:AIBRIDGE_HOME | Out-Null
  ```

**Step 1 — capture and validate the session**

```powershell
node dist/cli.js login meta --from-chrome 9222
node dist/cli.js status
```

Expected:

```
✓ meta: live browser session works (5 cookies).
```

The cookie count can vary slightly as Meta sets optional cookies; the required
pair is `ecto_1_sess` (httpOnly) + `datr`. `status` should print
`✓ meta — session valid (captured …)`. If the browser tab is signed out,
`login` fails with `meta: not signed in in the running browser` and saves
nothing — sign in at meta.ai first, then retry.

**Step 2 — default one-shot smoke test**

```powershell
node dist/cli.js call meta -p "Reply with exactly one word: pong"
```

Expected: `pong` printed on stdout (within ~8–35 s). The one-shot `call`
prints answer content only (Thinking reasoning is streamed separately and not
echoed by this command) and leaves the site's current mode in place. After a
few seconds, meta.ai history should contain no leftover temporary conversation,
and the composer's mode button should still show its previous mode (normally
`Thinking`).

**Step 3 — explicit Instant vs Thinking overrides**

`aibridge call` now also accepts `--thinking` and `--no-reasoning` (reasoning
prints dimmed to stderr by default); to compare both explicit modes through the
SDK (`ChatOptions.thinking`: `false` = Instant, `true` = Thinking, omitted =
site default), save this script under your temp dir and run it from the repo
root with the same `AIBRIDGE_HOME`:

```powershell
New-Item -ItemType Directory -Force "$env:TEMP\opencode" | Out-Null
@'
import { pathToFileURL } from "node:url";
import path from "node:path";

const { chatStream } = await import(pathToFileURL(path.resolve("dist/index.js")).href);
const cases = [
  { label: "Instant", thinking: false, prompt: "Reply with exactly one word: pong" },
  { label: "Thinking", thinking: true, prompt: "In two sentences, explain why ice floats on water." },
];
for (const c of cases) {
  let content = "", reasoning = "";
  for await (const chunk of chatStream("meta/llama-4", [{ role: "user", content: c.prompt }], {
    thinking: c.thinking,
  })) {
    content += chunk.content ?? "";
    reasoning += chunk.reasoning ?? "";
  }
  console.log(JSON.stringify({
    mode: c.label,
    content: content.trim(),
    contentChars: content.length,
    reasoningChars: reasoning.length,
  }));
}
'@ | Set-Content -Encoding ASCII "$env:TEMP\opencode\meta-modes.mjs"
node "$env:TEMP\opencode\meta-modes.mjs"
```

Expected output (live run 2026-12-27; exact prose/char counts vary by prompt):

```json
{"mode":"Instant","content":"pong","contentChars":4,"reasoningChars":0}
{"mode":"Thinking","content":"When water freezes, … floats with most of its volume submerged.","contentChars":321,"reasoningChars":1105}
```

- **Instant (`thinking: false`)**: content is `pong`, `reasoningChars` is `0`
  (no reasoning deltas), call finishes in roughly 8 s.
- **Thinking (`thinking: true`)**: `reasoningChars` and `contentChars` are both
  > 0 (the latest live run streamed ~1,105 reasoning chars and a clean,
  two-paragraph ~321-char answer taking about 30 s).
- The script waits for each call's cleanup: the temporary conversation is
  deleted and the account's previous composer mode is restored from the home
  page.

Through the daemon (`node dist/cli.js serve`), `POST /v1/chat/completions` maps
`reasoning_effort: "high"` (or `"medium"`, or `reasoning: true`) to
`thinking: true`; omitting it leaves the site's current mode. Forcing Instant
over HTTP is not exposed yet — use the SDK call above.

**Step 4 — verify history cleanup and mode restore**

Open `https://www.meta.ai/` after the script finishes:

1. The sidebar/history should show only your own conversations — the temporary
   ones created by the smoke test are deleted. The sidebar link disappears
   immediately on confirm, but Meta's server-side history list can lag a few
   seconds; reload after ~6 s if the page still shows it.
2. The composer mode button should be back on whatever mode your account had
   before the test (normally `Thinking`). Mode persistence is account-wide only
   when changed from the **home** composer; the adapter restores it from `/`.

If cleanup was interrupted (for example `Ctrl+C` during a call), delete the
leftover conversation manually: sidebar `…` → **Delete** → confirm **Delete**,
then pick the original **Thinking** / **Instant** mode from the home composer
menu.

**Troubleshooting**

| Symptom | Fix |
|---|---|
| `missing required cookie(s) ecto_1_sess, datr` | Sign in at meta.ai in the debug browser, then re-run `login meta --from-chrome 9222` |
| `meta: not signed in in the running browser` | Same — the throwaway tab didn't see the signed-in composer |
| `meta.ai showed the signed-out landing page` | Session expired mid-call; re-capture with `login meta --from-chrome` |
| `Meta AI composer did not appear on meta.ai` | Page load/selector drift; retry once, check meta.ai opens manually, then inspect `META_SELECTORS` in `src/providers/meta.ts` |
| `Meta AI did not complete within 300000 ms` | Upstream slow/stuck; retry; check the site answers in the browser |
| A leftover conversation or wrong mode | Delete the conversation and switch mode from the home composer; see Step 4 |
| Calls take 10–30 s | Expected: each call launches headless Chromium and drives the web app |

**Automated (offline) coverage**

```powershell
npx vitest tests/meta.test.ts
```

Runs 19 tests (fake DOM for streaming snapshots, empty `.prose` placeholder
regression, cookie/prompt helpers, fake transport for provider flows) with no
browser or network. See
[`research/providers/meta.md`](research/providers/meta.md) for the wire/DOM
facts and the older HTTP research.

### 1.4 Gateway with curl

Start the daemon on the default port (8787):

```powershell
node dist/cli.js serve --port 8787 --log-requests
```

Then, in a second terminal:

```powershell
# model catalog
curl http://127.0.0.1:8787/v1/models

# non-streaming completion
curl http://127.0.0.1:8787/v1/chat/completions `
  -H 'content-type: application/json' `
  -d '{"model":"longcat/longcat-chat","stream":false,"messages":[{"role":"user","content":"hi"}]}'

# streaming completion
curl http://127.0.0.1:8787/v1/chat/completions -N `
  -H 'content-type: application/json' `
  -d '{"model":"longcat/longcat-chat","stream":true,"messages":[{"role":"user","content":"hi"}],"stream_options":{"include_usage":true}}'
```

Expected wire shape (streaming):

```
data: {"id":"chatcmpl-…","object":"chat.completion.chunk",…,"delta":{"role":"assistant"}}

data: {…,"delta":{"content":"Hel"}}
data: {…,"delta":{"content":"lo"}}
data: {…,"delta":{},"finish_reason":"stop"}
data: {…,"usage":{"prompt_tokens":…},"x_aibridge":{"usage_estimated":…}}
data: [DONE]
```

With tools in the request, deltas carry `delta.tool_calls` and the final
`finish_reason` is `tool_calls`. Reasoning streams in `delta.reasoning_content`
(or inside `<think>` tags if `reasoning.output: inline`).

---

## 2. Web dashboard testing

The dashboard is bundled into the daemon — no separate dev server, no CDN.

```powershell
node dist/cli.js serve --port 8787
```

Watch the startup lines — they print the control token:

```
dashboard: http://127.0.0.1:8787/ui   control token: 13baec16-f96…
```

Open **http://127.0.0.1:8787/ui**.

![Dashboard overview](docs/images/dashboard-overview.png)

### 2.1 Walkthrough checklist

| Tab | What to verify |
|---|---|
| **overview** | daemon `● online`; account / session / request counters; live event stream fills with `request.started`, `request.finished`, `log` events over WebSocket |
| **providers** | all 15 adapters (incl. Claude, Tencent AI Studio, Mistral, Meta AI, Perplexity), declared capabilities (reasoning mode, vision), ready/beta status |

![Dashboard providers](docs/images/dashboard-providers.png)

| Tab | What to verify |
|---|---|
| **accounts** | saved sessions listed; "Add account (manual capture)" adds one; re-auth / delete buttons work |
| **sessions** | stateful sessions appear after a chat; export JSON/Markdown opens a new tab; delete removes them |
| **live traffic** | request/reasoning/tool-call events stream in while a chat runs |
| **orchestrator runs** | after `swarm/auto`, a DAG with plan → workers → synthesize appears |
| **files** | generated files show with a local `/files/:id` link |
| **playground** | send a prompt, watch tokens arrive live |
| **settings** | config JSON renders; "Generate API key" returns an `ab-local-…` key |
| **logs** | redacted structured records with request IDs |
| **connect your tools** | base URL + API key + curl / opencode snippets are copyable |

### 2.2 Playground test (the main end-to-end check)

![Dashboard playground](docs/images/dashboard-playground.png)

1. Model: `longcat/longcat-chat` (default).
2. Prompt: `Say hello in one sentence.`
3. Leave **stream** checked; optionally check **thinking** to exercise the
   `reasoning_content` channel.
4. Click **Send**. Tokens should appear in the `response` panel; reasoning appears
   in amber, tool calls in blue; the event stream on Overview ticks.

If the upstream is rate-limited, the panel now shows the typed error instead
of staying blank:

```
[error] [longcat] IP-level rate limit: "操作太快啦…". Back off >60 s …
```

### 2.3 Control API directly

Every control route needs the `x-aibridge-token` header:

```powershell
$token = '<token printed at startup>'
$h = @{ 'x-aibridge-token' = $token }
Invoke-RestMethod http://127.0.0.1:8787/api/providers -Headers $h
Invoke-RestMethod http://127.0.0.1:8787/api/sessions  -Headers $h
Invoke-RestMethod http://127.0.0.1:8787/api/metrics   -Headers $h
Invoke-RestMethod 'http://127.0.0.1:8787/api/metrics?format=prom' -Headers $h
```

`GET /api/providers` without the token must return **401**. The `/files/:id`
route is deliberately public-but-unguessable and localhost-only.

---

## 3. Marketing / docs website testing

```powershell
cd website
npm install
npm run check     # astro check (types)
npm run build     # static build → website/dist
npm run preview -- --port 4321
```

Because it is a GitHub Pages project site, pages live under the base path:

| Page | URL |
|---|---|
| Home | http://localhost:4321/aibridge/ |
| Docs | http://localhost:4321/aibridge/docs |
| Providers | http://localhost:4321/aibridge/providers |

For interactive development use `npm run dev` and the same `/aibridge/` paths.

![Marketing home page](docs/images/site-home.png)

![Docs page](docs/images/site-docs.png)

The docs page now includes dedicated **architecture**, **tools**, **control
plane** and **configuration** sections:

![Docs architecture section](docs/images/site-docs-architecture.png)

![Providers page](docs/images/site-providers.png)

### 3.1 The in-page assistant

There is a green `◆` button in the bottom-right corner of every page. Click it:

![Assistant panel](docs/images/site-assistant.png)

It probes `http://127.0.0.1:8787/v1/models` first. Two cases to test:

- **Local gateway running on 8787** → header shows `local gateway · <model>`
  and answers come from your captured sessions.
- **No gateway** → header shows `public fallback` (keyless Pollinations), so the
  page stays useful offline. It never sends page content anywhere.

Suggested prompts: *"How do I log in to Qwen?"*, *"Which providers work without
login?"*, *"Show me a curl example"*.

> The assistant only probes port **8787**. If your daemon is on another port,
> it will fall back even though the daemon is up. It also assumes a keyless
> local gateway: if you generated API keys (`POST /api/keys` / `--generate-key`),
> the assistant's chat call gets 401 and it falls back to the public model.

When testing with automation, scroll an island into view and wait a moment
before clicking — the FAQ accordion and code tabs hydrate on `client:visible`.
The quickstart/models copy buttons hydrate on `client:load`.

---

## 4. End-to-end acceptance checklist

| # | Check | Pass criterion |
|---|---|---|
| 1 | `npx tsc --noEmit` | no output |
| 2 | `npm test` | 356 passed / 36 files |
| 3 | `npm run build` | `index ok: …` |
| 4 | TUI opens | provider list renders; keys work |
| 5 | `login longcat` | session captured without a browser |
| 6 | `GET /v1/models` | includes `longcat/longcat-chat` |
| 7 | Non-streaming completion | one `chat.completion` JSON with `choices[0].message.content` |
| 8 | Streaming completion | role chunk → content chunks → finish → usage → `[DONE]` |
| 9 | Tool-call request | `delta.tool_calls` + `finish_reason: "tool_calls"` |
| 10 | Dashboard `/ui` | loads with zero console errors; all tabs populated |
| 11 | Control API without token | 401 |
| 12 | Website build + preview | 3 pages built; `/aibridge/` base path works |
| 13 | Assistant panel | opens and reports local gateway or public fallback |
| 14 | Meta AI manual smoke (§1.3c, needs signed-in browser) | default `pong`; Instant `pong` with 0 reasoning; Thinking streams reasoning + answer; no leftover history; previous mode restored |

---

## 5. Known gotchas while testing

- **LongCat rate limits are aggressive.** A live call may return HTTP 200 with
  `{"code":429}`; the bridge converts it to a typed `RATE_LIMITED` error with a
  `wait` recovery action. Back off 1–5 minutes; never run parallel longcat calls.
- **Google-family sessions rotate (~40 min).** Re-export the Cookie header
  (`F12 → Network → first request → Cookie:`) and run
  `aibridge login gemini --cookie "…"`.
- **Chrome/Brave cookie DB is locked while the browser runs.** Use
  `--from-chrome [port]` (raw CDP, `src/core/browser-capture.ts`) with Chrome or
  Brave started using `--remote-debugging-port=9222`. Playwright's
  `connectOverCDP` can time out on a large restored session; the raw-CDP path
  creates and closes its own tab instead.
- **Node header overflow on Google pages.** The CLI/TUI boot shim re-execs with
  `--max-http-header-size=65536`; library consumers must set that flag themselves.
- **PowerShell gotchas.** No `head`/`tail` — use `Select-Object`. Quote cookie
  values with single quotes (`$` interpolates in double quotes). Write complex
  `node -e` scripts to a `.cjs`/`.mjs` file instead of fighting the shell.
- **Meta AI is browser-driven.** Chat uses the server-validated DGW WebSocket,
  so each call launches headless Chromium (`findChromiumExecutable()`, which
  auto-detects installed Chrome/Brave/Edge/Chromium/Vivaldi, or honors
  `AIBRIDGE_BROWSER_EXECUTABLE` — no Playwright download required). Calls
  take ~8–35 s; cleanup waits for the delete GraphQL response before closing
  (history can lag a few seconds), and the account mode is restored from the
  home composer. See §1.3c.
- **Ink whitespace.** A bare space between JSX elements on one line blanks the
  TUI; `tests/tui.test.ts` guards against this regression.

---

## 6. Command quick reference

```powershell
# verify
npx tsc --noEmit
npm test
npm run build

# terminal
npm run cli
node dist/cli.js login longcat
node dist/cli.js models
node dist/cli.js call longcat -p "hi"
node dist/cli.js serve --port 8787 --log-requests
node dist/cli.js start --no-ui --port 8787
node dist/cli.js open

# dashboard
# http://127.0.0.1:8787/ui   (token printed by `serve`)

# website
cd website
npm run check
npm run build
npm run preview -- --port 4321
# http://localhost:4321/aibridge/
```

The phase-by-phase implementation status lives in [`TASK.md`](TASK.md); the
architecture being implemented is [`ARCHITECTURE.md`](ARCHITECTURE.md).
