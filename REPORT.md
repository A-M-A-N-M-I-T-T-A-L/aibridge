# aibridge QA report — 2026-12-27

Full end-to-end pass over every CLI command, the daemon REST/WS control plane,
the browser dashboard at `/ui`, the OpenAI-compatible gateway, the marketing/docs
website, and all providers. Live provider testing used the user's real Brave
profile over CDP (authorized for this task); secret values (tokens, cookies, API
keys) are never printed here.

This report carries forward the 2026-12-25 QA pass (commit `5af3aba`) and the
2026-12-26 provider-expansion pass (claude, tencent, mistral, perplexity;
mimo/grok/kimi fixes; vibes/lmarena removed), and adds the 2026-12-27 Meta AI
pass (browser-driven adapter promoted from roadmap stub to live, mode restore +
temporary-conversation cleanup, docs/website counts refreshed to 10 live / 5 beta).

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
| `npm test` | ✅ **356 passed / 36 files** (offline) |
| `npm run build` | ✅ tsup ESM + dts (`dist/control/index.{js,d.ts}` included) + postbuild smoke import |
| `npm pack --dry-run` | ✅ `aibridge@0.1.0`, **44 files / 447.7 kB** (1.8 MB unpacked; includes `assets/deepseek-pow.wasm`, `dist/`, `README.md`, `LICENSE`) |
| `website`: `npm run check` (`astro check`) | ✅ 0 errors, 0 warnings, 0 hints |
| `website`: `npm run build` | ✅ 3 pages built (Cobalt theme; static `sloplint` 0 FAIL / 0 REFLEX) |

## CLI

| Command / option | Result | Notes |
|---|---|---|
| `--help` / `-h` | ✅ | Lists all 11 commands and options |
| `list` | ✅ | 15 providers, saved-session markers, models per provider |
| `status` | ✅ | Saved sessions + live validity probes |
| `models [provider]` | ✅ | 101 models; provider filter; empty filter output |
| `doctor` | ✅ | Environment checks incl. resolved session home |
| `call <target>` | ✅ | Live stream re-verified 2026-12-27 (`pong`) for all 10 live providers: longcat, deepseek (incl. daemon non-stream + SSE), gemini, mimo, kimi, grok, claude, tencent, mistral, and meta; `--thinking`, `--no-reasoning`, `--no-stream` + missing-session errors |
| `login <anonymous>` (longcat) | ✅ | `session captured (no login required)` |
| `login <p> --from-chrome [port]` | ✅ | Captured live: qwen, zai, deepseek, gemini, chatgpt (2026-12-25), plus kimi, mimo, grok, claude, tencent, mistral (2026-12-26) and meta (2026-12-27, 5 cookies validated). Perplexity test profile was signed out → fails cleanly |
| `login copilot` | ✅ (start) | Live device flow prints code + URL and waits (experimental); completion needs a GitHub Copilot seat |
| `login --all` | ⚠️ not executed end-to-end | Opens interactive browser logins for every non-beta, non-anonymous provider; skips beta/anonymous |
| `login --cookie` | ⚠️ not re-run live | Manual fallback; wire covered by provider tests |
| `logout [provider]` | ✅ | Removes saved session(s) |
| `serve [--port] [--host]` | ✅ | Default 8787; OpenAI API + control plane + `/ui` |
| `start [--port] [--no-ui]` | ✅ | Default 8787 with `/ui`; `--no-ui` makes `/ui` 404 while REST/WS stay up |
| `open [--port]` | ✅ | Prints dashboard URL and opens it |
| `tui` / no-args TUI | ✅ (automated) | Covered by `tests/tui.test.ts` against a fake terminal (render + keyboard/login view); screenshot refreshed |

## Daemon REST / WS API

| Surface | Result |
|---|---|
| `/`, `/health`, `/v1/models` | ✅ (101 models) |
| `/ui` (on / off) | ✅ present by default, 404 with `noUi` |
| Control auth | ✅ 401 without/with wrong token; 200 with `x-aibridge-token` or `?token=` |
| `/api/providers`, `/api/accounts` GET/POST/DELETE/reauth | ✅ 15 providers; unknown provider 404; anonymous capture; origin derived from `loginUrl`; reauth marks EXPIRED; delete 200 |
| `/api/sessions` list/export/delete | ✅ GET and POST export (json + markdown); 404 unknown; 401 without token |
| `/api/files`, `/api/config` GET/PUT, `/api/keys` | ✅ |
| `/api/logs`, `/api/metrics` (+ `?format=prom`) | ✅ populated by live requests |
| `/api/runs` | ✅ |
| `/capture` | ✅ 403 without valid origin/pairing |
| `/events` WebSocket | ✅ `log`, `request.started`, `request.chunk:<provider>`, `request.finished:<provider>` |

## Browser dashboard (`/ui`)

Verified in Brave over raw CDP across all 11 tabs with zero console errors and
zero failed network requests:

- **Overview** — account/session/request stats, daemon online
- **Providers** — 15 rows with models, capabilities, beta/ready (vibes/lmarena gone; claude, mistral, perplexity, tencent present)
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
- Non-stream (`GW_NONSTREAM_OK`) and SSE stream (`GW_STREAM_OK`) verified live via `gemini`/`longcat` through the daemon.
- Stateful session entries, metrics counters/histograms, logs, and `/events` WebSocket feed all populate from live traffic.
- `/v1/models` remains open regardless of API keys and lists 101 model ids.

## Website (`http://localhost:4321/aibridge/`)

Verified in Brave via CDP with zero console/HTTP errors:

- **Home** — title, h1, stats `101/15/10/10` (10 live), provider table, FAQ items, install copy, FAQ accordion opens, CodeTabs switches to Python with real mouse click, copy works.
- **Docs** — h1, 11 sections, code blocks, FAQ items, FAQ opens, all copy buttons work (hydrated with `client:load`); model count updated to 101.
- **Providers** — tiers live 10 / beta 5, 15 rows; copy describes the Mistral/Perplexity Cloudflare fallback and Meta AI's headless browser-driven driver; no roadmap rows remain.
- **Assistant** — detects local gateway (`longcat/longcat-chat`), answers a math prompt with `4`; history/retry includes the newest user turn; system prompt updated for the 15 current provider ids.

## Providers

| Provider | Registered | Live capture / validate | Live chat | Notes |
|---|---|---|---|---|
| **longcat** | ✅ | ✅ anonymous | ✅ | IP rate-limited (HTTP 200 + `{"code":429}`); calls serialized / backed off ≥60 s |
| **deepseek** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ stream + non-stream | Bare continuation frames fixed 2026-12-25; wasm PoW |
| **gemini** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ stream + non-stream | Sessions rotate ~40 min; recapture with `--from-chrome` |
| **mimo** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ thinking on/off | New `mimo.mi.com/studio` `react/chat` SSE protocol; `mimo-mi-st_*` cookies |
| **kimi** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ | `loginUrl` fixed to `https://www.kimi.ai/`; two auth shapes |
| **grok** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ | WSS `mgw` gateway; uid from `session.userId` (+ `x-userid` cookie fallback) |
| **claude** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ | Full claude.ai cookie jar; plain Node fetch with browser headers; temp conversation deleted after stream |
| **tencent** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ | `api.hy.tencent.ai` generate/id → chat SSE → delete; httpOnly `hunyuan_token` |
| **mistral** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ | `<len>:<json>` JSON-Patch stream; Cloudflare rejected Node fetch → headless Chromium BrowserContext fallback |
| **perplexity** | ✅ | ⚠️ test Brave profile signed out | — pending | Adapter + 26 offline tests including browser-context fallback; `login --from-chrome 9222` after signing in |
| **qwen** | ✅ | ✅ `--from-chrome`, validate ✅ (2026-12-27) | ⛔ upstream block | Aliyun Baxia slider blocks plain HTTP, headless Brave, and real Brave CDP tab; opt-in `qwenBrowserTransport` |
| **zai** | ✅ | ✅ `--from-chrome`, validate ✅ (2026-12-27) | ⛔ upstream block | `FRONTEND_CAPTCHA_REQUIRED` / interactive Aliyun puzzle (FE `prod-fe-1.2.115`); opt-in `zaiBrowserTransport` |
| **chatgpt** | ✅ | ✅ `--from-chrome`, validate ✅ (2026-12-27, 25 cookies + token) | ⛔ not implemented | Needs Sentinel Turnstile XOR-VM token (see `research/providers/chatgpt.md` §5.3) |
| **copilot** | ✅ | ✅ device-flow start (prints code, waits) | ⚠️ untested | **Experimental**; needs GitHub authorization with a Copilot seat |
| **meta** | ✅ | ✅ `--from-chrome`, validate ✅ | ✅ stream (Thinking + Instant) | Browser-driven headless Chromium; DGW WS frames server-validated; `thinking:false`→Instant, `true`→Thinking; temp conversation deleted + account mode restored from home composer |
| **vibes, lmarena** | removed | — | — | Removed from registry, providers, research, website, TUI on 2026-12-26 |

### Providers that could not be fully tested

- **perplexity** — adapter + 26 tests land, but the test Brave profile is signed out of perplexity.ai (`/api/auth/session` returns `{}`). Sign in and run `login perplexity --from-chrome 9222` then `call perplexity -p "Reply with exactly one word: pong"`.
- **copilot** — only the device-flow start is testable without user authorization; completion requires a GitHub account with a Copilot seat. Marked experimental.
- **qwen, zai, chatgpt** — authentication works and validates, but completion endpoints are blocked upstream by anti-bot challenges (Aliyun WAF captcha, Z.ai browser-minted captcha token, ChatGPT Sentinel Turnstile XOR-VM token). Requests fail with explicit errors instead of hanging/empty streams.
- **copilotweb** — research-only spec, not registered.

## Bugs found and fixed

### 2026-12-27 OSS polish, login/CLI/control/provider fixes & Cobalt redesign
1. **Playwright-free login UX + packaging** — `findChromiumExecutable()` expanded across Windows/macOS/Linux (Chrome/Brave/Edge/Chromium/Vivaldi + `AIBRIDGE_BROWSER_EXECUTABLE`); `interactiveLogin()` uses installed browser + persistent profile under `~/.aibridge/profiles/<id>`; friendly errors when no browser is installed; `src/providers/deepseek/pow.ts` resolves `assets/deepseek-pow.wasm` relative to `import.meta.url`; `session-store` atomic writes (`0o600`); `gateway` client-abort propagation + GitHub Pages CORS; `cli` fixes (`call` target resolution, `--thinking`/`--no-reasoning`, CDP auto-detect, `doctor`, port `8787`); `npm pack --dry-run` verified (44 files, 447.7 kB).
2. **Branding & control-plane fixes** — standardized on `aibridge`, `x_aibridge`, `x-aibridge-token`, `ab-local-`, `[aibridge]`, `AIBRIDGE_HOME`/`AIBRIDGE_KEY`/`AIBRIDGE_PASSPHRASE`, and port `8787`; added `src/control/index.ts`; atomic writes in vault/blob-store/session-store; IPv6 loopback guard, dashboard escaping/error/reasoning fixes, TUI `/model` fix.
3. **Provider & bridge bug fixes** — `adapter-bridge` token round-trip + `tencent`/`mistral`/`meta` capabilities + `thinking: false`; `longcat` retry re-fetch; `chatgpt` error propagation + PUA index-0 stall + WS abort; `meta` missing-browser error; `perplexity` validate Cloudflare fallback; `kimi` decoupled `acquireToken` signal + DELETE in `finally` + status mapping + `reader.cancel()`; `deepseek`/`grok`/`gemini`/`claude`/`mistral`/`copilot`/`registry` fixes.
4. **Qwen & Z.ai live re-check** — both kept `beta: true` (counts stay 15 providers / 101 models — 10 live / 5 beta / 0 roadmap); added opt-in ethical browser UI transports (no stealth flags or captcha spoofing).
5. **All 10 live providers re-verified (`pong`)**, **Cobalt** website redesign (`astro check` 0/0/0, `astro build` green, static `sloplint` 0 FAIL / 0 REFLEX), OSS files added (`CONTRIBUTING.md`, `SECURITY.md`, `.github/workflows/ci.yml`), stray root `website-home.png`/`website-providers.png` deleted. Full suite: **356 passed / 36 files**.

### 2026-12-27 pass (Meta AI)
1. **Meta AI promoted from roadmap stub to live** — since chat moved to the DGW WebSocket with server-validated frames (HTTP GraphQL chat removed), `src/providers/meta.ts` now drives the real www.meta.ai web app in headless Chromium (lazy Playwright + shared `findChromiumExecutable()`), injecting the captured `.meta.ai` cookie jar (`ecto_1_sess` + `datr` required; httpOnly set honored).
2. **Mode switching + restore** — the composer menu switches Thinking ↔ Instant; `ChatOptions.thinking` (`false` → Instant, `true` → Thinking, unset → site default). Because the home composer persists the account preference (`doc_id=98081c3f48eddb05c71cb79d46fc337b`) while a `/prompt/<uuid>` page only posts conversation-scoped mode, cleanup restores the original mode from the home composer and waits for the persisted GraphQL response.
3. **Delete cleanup reliability** — wait for the sidebar `conversation-item` link to mount (up to 5 s), click `More options → Delete → Delete`, and explicitly await the delete GraphQL response (`doc_id=ad35bda8475e29ba4264ef0d6cc0958a`) before closing the browser: the sidebar disappears optimistically, and closing early cancelled the deletion (observed leak). Server history can lag a few seconds.
4. **Streaming extraction** — answer = non-empty `.prose` innerText blocks joined with `\n\n` (Meta pre-mounts an empty hidden `.prose` placeholder for the next paragraph; joining it injected stray separators and duplicated the streamed prefix mid-answer, observed live and fixed by filtering empty blocks); live reasoning = `p.text-text-secondary.text-footnote` outside `.prose` (collapses when the answer starts); completion = `data-streaming-state` / `data-streaming-complete="true"`. Live reasoning snapshots can be rewritten between phases, so append-only overlap-aware deltas (`appendMetaDelta` / `metaSnapshotChunks`) avoid duplicate/garbled chunks.
5. **Live verification + tests** — captured 5 `.meta.ai` cookies via `login meta --from-chrome 9222`; default `pong`, explicit Instant `pong` with 0 reasoning chunks, explicit Thinking streamed live reasoning (~1,105 chars) plus a clean two-paragraph answer (~321 chars; earlier long prompt 24 reasoning chunks / 9 content chunks) with no leftover temporary conversations and mode restored to `Thinking`. Added 19 offline tests (`tests/meta.test.ts`: fake DOM incl. placeholder regression + injected transport) → **305 tests / 34 files**.
6. **Docs + website reconciled** — `research/providers/meta.md` live findings, `research/Research.md`, README, AGENTS, TESTING (new §1.3c manual smoke guide), TASK, REPORT, and website counts/copy moved to 10 live / 5 beta / 0 roadmap, 101 models, 15 providers.

### 2026-12-26 pass
1. **Grok session probe** updated for the live `/api/auth/session` shape `{status, session:{userId, xUserId}}` (legacy `user.{userId,sub}` kept) with an `x-userid` cookie fallback — live chat verified.
2. **MiMo rewritten** from the retired `aistudio.xiaomimimo.com` `bot/chat` protocol to the live `mimo.mi.com/studio` `react/chat?mimo-mi-st_ph=…` SSE protocol with `mimo-mi-st_serviceToken`/`mimo-mi-st_ph` cookies; live verified with thinking on/off.
3. **Mistral Cloudflare wall** — plain Node fetch gets 403 HTML even with valid cookies; added `src/core/browser-http.ts` (real headless Chromium `BrowserContext` with captured cookies injected, lazy-imported, injectable for tests) and wired it as a transparent fallback in mistral + perplexity.
4. **Kimi login URL** pointed at `https://www.kimi.ai/` (the old URL redirected/blanked the throwaway CDP tab).
5. **Claude org/SSE handling** — org discovery + `anthropic-client-platform: web_claude_ai` / `anthropic-device-id` headers; temp conversation create/delete; live verified.
6. **Tencent host split** — chat goes to `api.hy.tencent.ai` (not `aistudio.tencent.ai/api`); legacy `model:"gpt_175B_0404"` with real id in `chatModelId`; conversation cleanup always runs.
7. **Perplexity answer pinning** — only `ask_text*` blocks feed content; `diff_block` patches update workflow state; `[n]` citations stripped; truncated streams error instead of returning partial silently.
8. **Removed `vibes` and `lmarena`** everywhere (registry, providers, research docs, logos, TUI brand table, website tables/prompt, scratch `.tmp-*` files).
9. **Tier flags + docs + website** aligned to 9 live / 5 beta / 1 roadmap, 15 providers, 101 models; copilot explicitly experimental.

### 2026-12-25 pass (carried forward)
1. **`--from-chrome` rewritten on raw CDP** (`src/core/browser-capture.ts`): opens a throwaway tab, polls `provider.isLoggedIn()` (10 s) before saving, runs `capture()`, merges the browser cookie jar, closes the tab.
2. **DeepSeek stream parser**: bare `{"v":"..."}` continuation frames appended to the last fragment.
3. **Qwen**: SPA `version` header refresh, `/api/v1/auths/` envelope validation, HTTP-200 WAF JSON/HTML rejection surfaced.
4. **Z.ai**: model list refreshed (`glm-5.4`, `glm-5.3-flash`, `glm-5.3`), signed query + `x-device-id` aligned, captcha error surfaced.
5. **Control API `/api/accounts`**: unknown provider 404; origin from `loginUrl`; anonymous providers mint sessions.
6. **Headless `start --no-ui`**: maps to `createDaemon({ noUi: true })`.
7. **Session export**: added `GET /api/sessions/:id/export` alongside POST.
8. **Dashboard**: live traffic renderer/WS feed, Connect snippets, new-key propagation, favicon.
9. **Website**: assistant `send()`/`onRetry` sync `messagesRef.current`; docs copy buttons hydrated via `client:load`.
10. **Consistency**: copilot marked beta; docs reconciled.

## Known limitations / follow-ups

- Perplexity live smoke test pending a signed-in browser session.
- Meta AI launches headless Chromium per call (~8–35 s) and relies on www.meta.ai UI selectors; it has no model picker (registry ids are aliases and the site chooses the model). History cleanup is best-effort and the server list can lag a few seconds; if a call is interrupted mid-flight, delete the conversation and restore Thinking/Instant manually.
- Website assistant sends no `authorization` header, so a gateway with `server.apiKeys` configured returns 401; it works against the default keyless gateway on `127.0.0.1:8787`.
- qwen / zai / chatgpt need browser-minted anti-bot tokens to complete chat; adapters surface upstream errors.
- `login --all` and the interactive TUI were not driven manually end-to-end (TUI covered by the fake-terminal test; `login --all` by inspection).
- Cookie-rotation persistence and npm publish prep remain open (see AGENTS.md TODOs).

## Cleanup

Test tabs were closed in Brave, the daemon and website preview were stopped,
`.tmp-*` scratch scripts and `meta-*` probe outputs were deleted, and stray git
worktrees removed before committing.
