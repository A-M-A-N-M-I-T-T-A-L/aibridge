# aibridge QA report — 2026-12-25

Full end-to-end pass over every CLI command, the daemon REST/WS control plane,
the browser dashboard at `/ui`, the OpenAI-compatible gateway, the marketing/docs
website, and all providers. Live provider testing used the user's real Brave
profile over CDP (authorized for this task); secret values (tokens, cookies, API
keys) are never printed here.

## Environment

- Windows, PowerShell; Node **v24.19.0**
- Brave (Chromium 159) on its real default profile with `--remote-debugging-port=9222`
- Isolated `AIBRIDGE_HOME` under the temp dir for live testing
- Website served with `astro preview` at `http://localhost:4321/aibridge/`
- Daemon: `serve --port 8787` (control token redacted)

## Automated checks

| Check | Result |
|---|---|
| `npx tsc --noEmit` | ✅ clean |
| `npm test` | ✅ **221 passed / 29 files** (offline; +10 regression tests this pass) |
| `npm run build` | ✅ tsup ESM + dts + postbuild smoke import |
| `website`: `npm run check` (`astro check`) | ✅ 0 errors |
| `website`: `npm run build` | ✅ green |

## CLI

| Command / option | Result | Notes |
|---|---|---|
| `--help` / `-h` | ✅ | Lists all 11 commands and options |
| `list` | ✅ | 14 providers, saved-session markers, models per provider |
| `status` | ✅ | Saved sessions + live validity probes |
| `models [provider]` | ✅ | Full catalog and provider filter; empty filter output |
| `doctor` | ✅ | Environment checks incl. resolved session home |
| `call <target>` | ✅ | Live deepseek/gemini/longcat stream + `--no-stream`; unknown target and missing session exit 1 with clear errors |
| `login <anonymous>` (longcat) | ✅ | `session captured (no login required)` |
| `login <p> --from-chrome [port]` | ✅ | qwen, zai, deepseek, gemini, chatgpt captured from Brave; grok/kimi/mimo fail cleanly (`not signed in in the running browser`), no session saved |
| `login copilot` | ✅ (start) | Live device flow prints code + URL and waits; completion requires GitHub authorization / Copilot seat |
| `login --all` | ⚠️ not executed end-to-end | Opens interactive browser logins for every non-beta, non-anonymous provider; path verified by inspection (skips beta/anonymous) |
| `login --cookie` | ⚠️ not re-run live | Existing manual fallback; wire covered by provider tests |
| `logout [provider]` | ✅ | Removes saved session(s) |
| `serve [--port] [--host]` | ✅ | Default 8787; OpenAI API + control plane + `/ui` |
| `start [--port] [--no-ui]` | ✅ | Default 4141 with `/ui`; `--no-ui` makes `/ui` 404 while REST/WS stay up |
| `open [--port]` | ✅ | Prints dashboard URL and opens it |
| `tui` / no-args TUI | ✅ (automated) | Covered by `tests/tui.test.ts` against a fake terminal (render + keyboard/login view) |

## Daemon REST / WS API

| Surface | Result |
|---|---|
| `/`, `/health`, `/v1/models` | ✅ (53 models) |
| `/ui` (on / off) | ✅ present by default, 404 with `noUi` |
| Control auth | ✅ 401 without/with wrong token; 200 with `x-webbridge-token` or `?token=` |
| `/api/providers`, `/api/accounts` GET/POST/DELETE/reauth | ✅ unknown provider 404; anonymous capture; origin derived from `loginUrl`; reauth marks EXPIRED; delete 200 |
| `/api/sessions` list/export/delete | ✅ GET and POST export (json + markdown); 404 unknown; 401 without token; dashboard export button verified in Brave; delete covered by tests |
| `/api/files`, `/api/config` GET/PUT, `/api/keys` | ✅ |
| `/api/logs`, `/api/metrics` (+ `?format=prom`) | ✅ populated by live requests |
| `/api/runs` | ✅ |
| `/capture` | ✅ 403 without valid origin/pairing |
| `/events` WebSocket | ✅ `log`, `request.started`, `request.chunk:<provider>`, `request.finished:<provider>` |

## Browser dashboard (`/ui`)

Verified in Brave over raw CDP across all 11 tabs with zero console errors and
zero failed network requests:

- **Overview** — account/session/request stats, daemon online
- **Providers** — 14 rows with models, capabilities, beta/ready
- **Accounts** — add (longcat), delete (re-auth exercised via REST)
- **Sessions** — stateful session rows; export button opens JSON in a new tab (200)
- **Traffic** — live event feed renders streaming events
- **Runs / Files** — empty states
- **Playground** — non-stream and SSE streaming via `gemini`; works after key generation
- **Settings** — config reload; new API key generated and propagated to Connect
- **Logs** — structured entries populated
- **Connect** — base URL, key, and snippets reflect actual origin/key

## Gateway

- `/v1/chat/completions` rejects missing/bad bearer key when `server.apiKeys` is set (401) and accepts a generated key (200); keyless mode works when no keys are configured.
- Non-stream (`GW_NONSTREAM_OK`) and SSE stream (`GW_STREAM_OK`) verified live via `gemini` through the daemon.
- Stateful session entries, metrics counters/histograms, logs, and `/events` WebSocket feed all populate from live traffic.
- `/v1/models` remains open regardless of API keys.

## Website (`http://localhost:4321/aibridge/`)

Verified in Brave via CDP with zero console/HTTP errors:

- **Home** — title, h1, stats `53/14/4/10`, provider table, 4 FAQ items, install copy, FAQ accordion opens, CodeTabs switches to Python with real mouse click, copy works.
- **Docs** — h1, 11 sections, 6 code blocks, 5 FAQ items, FAQ opens, all 3 copy buttons work (hydrated with `client:load`).
- **Providers** — tiers live 4 / beta 6 / roadmap 6, 16 rows, 23 links.
- **Assistant** — detects local gateway (`longcat/longcat-chat`), answers a math prompt with `4`; history/retry now includes the newest user turn.

## Providers

| Provider | Registered | Live capture / validate | Live chat | Notes |
|---|---|---|---|---|
| **longcat** | ✅ | ✅ anonymous | ✅ | Rate-limited at IP level (HTTP 200 + `{"code":429}`); calls serialized / backed off |
| **deepseek** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ stream + non-stream | Bare continuation frames fixed this pass |
| **gemini** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ stream + non-stream | Sessions rotate ~40 min; recapture with `--from-chrome` |
| **qwen** | ✅ | ✅ `--from-chrome`, validate ✅ | ❌ upstream block | Aliyun WAF `FAIL_SYS_USER_VALIDATE` captcha (also blocks real web UI here); error surfaced cleanly |
| **zai** | ✅ | ✅ `--from-chrome`, validate ✅ | ❌ upstream block | `FRONTEND_CAPTCHA_REQUIRED` (browser-minted captcha token); error surfaced cleanly |
| **chatgpt** | ✅ | ✅ `--from-chrome`, validate ✅ | ❌ not implemented | Needs Sentinel Turnstile XOR-VM token (see `research/providers/chatgpt.md` §5.3) |
| **copilot** | ✅ | ✅ device-flow start (prints code, waits) | ⚠️ untested | Completion needs GitHub authorization / Copilot seat; marked beta |
| **grok** | ✅ | ❌ not signed in in Brave | ⚠️ untested | `--from-chrome` fails cleanly; wire covered by msw tests |
| **kimi** | ✅ | ❌ not signed in in Brave | ⚠️ untested | Same; wire covered by msw tests |
| **mimo** | ✅ | ❌ saved session EXPIRED, no cookies in Brave | ⚠️ untested | `--from-chrome` fails cleanly; wire covered by msw tests |
| **meta, vibes, lmarena, tencent** | ✅ stubs | — | — | Not implemented (registry stubs) |
| **claude, perplexity** | ❌ not registered | — | — | Complete wire specs in `research/providers/`; adapters not built |

### Providers that could not be fully tested

- **kimi, mimo, grok** — no signed-in session in the test Brave profile (mimo's saved session was expired and no cookies were present). `login --from-chrome` correctly refuses to save a bogus session. Wire formats remain covered by offline msw tests.
- **copilot** — only the device-flow start is testable without user authorization; completion requires a GitHub account with a Copilot seat.
- **qwen, zai, chatgpt** — authentication works and validates, but completion endpoints are blocked upstream by anti-bot challenges (Aliyun WAF captcha, Z.ai browser-minted captcha token, ChatGPT Sentinel Turnstile XOR-VM token). Requests fail with explicit errors instead of hanging/empty streams.
- **claude, perplexity** — research-only specs, no adapter exists yet.
- **meta, vibes, lmarena, tencent** — stubs (lmarena additionally needs browser-minted reCAPTCHA v3; meta.ai has no Google login).

## Bugs found and fixed in this pass

1. **`--from-chrome` rewritten on raw CDP** (`src/core/browser-capture.ts`): Playwright `connectOverCDP` timed out on a large restored Brave session. New path opens a throwaway tab, polls `provider.isLoggedIn()` (10 s) before saving, runs `capture()`, merges the browser cookie jar, and closes the tab. Added Brave executable paths in `chrome-cookies.ts`.
2. **DeepSeek stream parser**: bare `{"v":"..."}` continuation frames were dropped; now appended to the last fragment (live stream + non-stream verified).
3. **Qwen**: stale SPA `version` header (`0.2.91` → fallback `0.3.74`), `/api/v1/auths/` envelope validation, and HTTP-200 WAF JSON/HTML rejection surfaced instead of an empty stream.
4. **Z.ai**: model list refreshed (`glm-5.4`, `glm-5.3-flash`, `glm-5.3`), signed query + `x-device-id` aligned with live capture, captcha error surfaced.
5. **Control API `/api/accounts`**: unknown provider now returns 404; origin derived from provider `loginUrl`; anonymous providers mint sessions via `captureNoBrowser()`.
6. **Headless `start --no-ui`**: Commander's `--no-ui` (`ui: false`) is mapped to `createDaemon({ noUi: true })`; `/ui` returns 404 while REST/WS stay available.
7. **Session export**: dashboard's export button opens `GET /api/sessions/:id/export?token=…`, but the API only had `POST` (404). Added GET sharing the same handler; verified live in Brave (200 JSON).
8. **Dashboard**: live traffic renderer/WS event feed fixed; Connect snippets use real origin/key; newly generated key propagates to the key field; favicon added.
9. **Website**: assistant `send()`/`onRetry` now sync `messagesRef.current` before `respond()` (newest user turn was being dropped); docs copy buttons hydrated via `client:load`; content updated for provider tiers/counts, `glm-5.4`, 53 models, commands, and stats.
10. **Consistency**: copilot marked beta; registry test updated; README/AGENTS/TASK/TESTING/ARCHITECTURE reconciled (provider counts, naming, ports, test counts, `--from-chrome`).

## Known limitations / follow-ups

- Website assistant sends no `authorization` header, so a gateway with `server.apiKeys` configured returns 401; it works against the default keyless gateway. It also probes only `127.0.0.1:8787`.
- qwen / zai / chatgpt need browser-minted anti-bot tokens to complete chat; adapters currently surface the upstream errors.
- grok / kimi / mimo still need a signed-in browser session for live smoke verification.
- claude / perplexity adapters remain to be built from their research specs.
- `login --all` and the interactive TUI were not driven manually end-to-end (the TUI is covered by the fake-terminal test; `login --all` by inspection).

## Cleanup

Test tabs were closed in Brave, the daemon and website preview were stopped, and
all scratch scripts were removed before committing.
