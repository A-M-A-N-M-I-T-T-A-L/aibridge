# AGENTS.md — working contract for AI agents on `aibridge`

> **Read this first.** This file is the continuity contract: a fresh chat session
> must be able to resume work from here without re-explaining the project.
> Wire-format details live in `research/providers/*.md` — they are the source of
> truth for every adapter; never guess a wire format.
>
> `ARCHITECTURE.md` is the design for the `aibridge` control plane; `TASK.md`
> tracks its implementation phase-by-phase. Update `TASK.md` when work lands.

---

## What this project is

`aibridge` is an npm package + Ink TUI + CLI + local
gateway that turns **AI chat websites** (LongCat, DeepSeek, Gemini, Xiaomi MiMo,
Kimi, Grok, Claude, Tencent AI Studio, Mistral, Meta AI, Qwen, Z.ai GLM, ChatGPT,
Perplexity, experimental GitHub Copilot, …) into **OpenAI-compatible
local APIs**. It captures the user's browser login session, stores it in
`~/.aibridge/sessions.json` (env `AIBRIDGE_HOME`), drives the provider's own web
endpoints, and re-authenticates when sessions expire. A one-time migration from
legacy `~/.websession` runs on first start.

The **Ink TUI is the primary UI** — `npm run cli` opens a dashboard (provider list,
login, chat, gateway) where chat is the main surface. The CLI commands below are the
scriptable layer.

Repo: `https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge` (default branch `master`),
GitHub Pages: `https://a-m-a-n-m-i-t-t-a-l.github.io/aibridge`. npm publishing is
still pending (see TODO 5).

## Commands

```bash
npm install            # deps (auto-detects installed Chrome/Brave/Edge/Chromium/Vivaldi; no Playwright browser download needed)
npm test               # vitest run — 356 tests / 36 files, all offline (msw + fake-terminal TUI + fake-CDP capture)
npx tsc --noEmit       # typecheck (must stay clean)
npm run build          # tsup → dist/ (ESM + dts) + postbuild smoke import
npm run cli            # TUI (primary UI): node dist/cli.js
node dist/cli.js serve # daemon: OpenAI API + control REST/WS + dashboard at /ui
node dist/cli.js start # daemon alias (--no-ui for headless)
node dist/cli.js open  # print/open the dashboard URL
npm run dev            # tsup --watch
npx vitest             # watch mode
```

Node >= 20.10 (dev machine runs Node 24), Windows/PowerShell — no `head`/`tail`, use
`Select-Object`. TS strict, ESM (`"type": "module"`), relative imports in `src/` end
with `.js`.

## Architecture map

```
src/
  core/
    architecture-types.ts  ProviderAdapter / ProviderCapabilities / ProviderEvent / Credential / ChatRequest
    service-interfaces.ts  injectable service contracts (tools / sessions / router / attachments)
    normalizer.ts, pipeline.ts, stream-translator.ts, provider-events.ts   §5 pipeline
    types.ts        ProviderDefinition / AuthData / ChatChunk / ChatOptions / BrowserPage
    registry.ts     provider registry (15 providers, 104 models), resolveTarget("zai/glm-5.4")
    session-store.ts  sessions.json under ~/.aibridge (env: AIBRIDGE_HOME)
    cookies.ts, http.ts (auth-aware fetch wrapper), sse.ts (sseEvents/lineEvents)
    browser-http.ts headless-Chromium fetch fallback for Cloudflare-challenged providers (mistral/perplexity); exports findChromiumExecutable used by meta too
    errors.ts       AibridgeError / AuthExpiredError / NotLoggedInError / ProviderRequestError
    config.ts       paths + sleep helper
    login.ts        interactive browser login + chrome profile discovery/snapshot
    chrome-cookies.ts  CDP cookie reader for `login <p> --from-chrome` (see gotchas §)
  providers/        one file per provider — see status table below.
                    deepseek/pow.ts vendored wasm PoW solver (assets/deepseek-pow.wasm)
  gateway/          fastify server: POST /v1/chat/completions (stream + not), GET /v1/models
  tools/            tool-call emulation: profiles, prompt renderer, streaming parser, repair + Ajv
  sessions/         prefix hashing + stateful session manager (CONTINUE/FORK/NEW/REPLAY-TAIL, compaction)
  media/            attachments + content-addressed blob store (x_aibridge.files[])
  auth/             AES-256-GCM vault + auth state machine (refresh, keepalive, cookie rotation)
  router/           token bucket + semaphore, AIMD, circuit breaker, affinity, failover, aliases
  orchestrator/     opt-in swarm/auto (planner → DAG → workers → synthesizer) and swarm/hedge (L2)
  observability/    typed BridgeError + recovery action, structured logger, metrics registry
  config/           Zod config + dependency-free YAML subset + hot reload (config.yaml)
  control/          REST + WS event bus + self-contained dashboard HTML served at /ui
  daemon/           createDaemon(): wires pipeline + OpenAI endpoints + control plane
  conformance/      scripted agent loop, fixture scrubber, capability matrix
  tui/              Ink TUI: app.tsx shell + chat.tsx (primary chat surface), login/serve/theme
  cli.ts            commander CLI — ALSO carries the header-size boot shim (gotchas §)
  index.ts          public API surface
tests/              vitest + msw/node; every adapter has wire-format tests
                    tests/tui.test.ts renders the real Ink app against a fake terminal
                    (offline — AIBRIDGE_HOME points at an empty temp dir)
research/providers/ reverse-engineered wire specs — SOURCE OF TRUTH per provider
website/            Astro marketing site — "Cobalt" theme (cool light ground, electric
                    cobalt signal, Familjen Grotesk / IBM Plex Sans / JetBrains Mono),
                    shadcn/Radix React islands under src/components/{ui,site,assistant};
                    base path /aibridge/
```

### Provider contract (src/core/types.ts)

```ts
interface ProviderDefinition {
  id, name, loginUrl, models[], defaultModel, notes?, beta?, anonymous?
  isLoggedIn(page, auth): Promise<boolean>       // polled during interactive login
  capture(page, auth): Promise<AuthData>         // pull tokens/cookies from the page
  captureNoBrowser?(): Promise<AuthData>         // anonymous providers (longcat)
  validate(auth): Promise<void>                  // cheap probe; throws AuthExpiredError
  *chat(auth, messages, opts): AsyncGenerator<ChatChunk>  // content/reasoning/usage/citations
}
```

`anonymous: true` ⇒ CLI login skips the browser and calls `captureNoBrowser()`.
Playwright is imported **dynamically** only when a GUI login actually runs.

### How to add a provider (the established loop)

1. Research the wire → write `research/providers/<id>.md` with exact URLs, headers,
   body shapes, SSE/WS schemas, error shapes, and a working curl/equivalent.
   Code-verify against reference repos; live-probe only with user permission.
2. Implement `src/providers/<id>.ts` strictly from that file; export the provider +
   wire helpers for tests.
3. Register in `src/core/registry.ts`.
4. Add `tests/<id>.test.ts`: msw (or fake-socket) fixtures that replay the captured
   wire format and assert the adapter emits the right chunks.
5. `npx tsc --noEmit && npm test && npm run build`.
6. Update the status tables here and in README.md; commit.

## Provider status (2026-12-27)

Tiers: **live** = a captured session completed a live chat stream; **beta** =
implemented + offline wire tests but completions blocked upstream or live
capture still pending; **roadmap** = stub + research (none registered now).
Removed from the registry on 2026-12-26: `vibes` (media-generation product, no
Google login) and `lmarena` (needs a browser-minted reCAPTCHA v3 per request).
`meta` was promoted from roadmap stub to live on 2026-12-27.

| provider | status | session / auth | tests | research |
|---|---|---|---|---|
| deepseek | ✅ **live** (2026-12-25, stream + non-stream) | anonymous device token + wasm PoW | 6 (msw+pow) | research/providers/deepseek.md |
| longcat | ✅ **live** (2026-10-26 / 2026-12-25) | anonymous, no session at all (`anonymous`) | 6 (msw) | research/providers/longcat.md |
| gemini | ✅ **live** (2026-12-25, stream + non-stream via `--from-chrome`; sessions rotate ~40 min) | browser login via `--from-chrome` or manual Cookie-header export (`--cookie`) | 20 (msw) | research/providers/gemini.md |
| mimo | ✅ **live** (2026-12-26; host `mimo.mi.com/studio`) | `mimo-mi-st_serviceToken` (httpOnly) + `mimo-mi-st_ph` cookie/query; `POST /studio/open-apis/react/chat` SSE | 12 (msw) | research/providers/mimo.md |
| kimi | ✅ **live** (2026-12-26 via `--from-chrome`) | refresh_token OR kimi-auth JWT; `loginUrl` = `https://www.kimi.ai/` | 20 (msw) | research/providers/kimi.md |
| grok | ✅ **live** (2026-12-26; WSS mgw gateway) | `sso` + `sso-rw` + cf_clearance jar; uid from `/api/auth/session` `session.userId` (cookie `x-userid` fallback) | 12 (msw) | research/providers/grok.md |
| claude | ✅ **live** (2026-12-25; plain Node fetch with full jar) | claude.ai cookie jar + `anthropic-client-platform: web_claude_ai`; org discovery, temp conversation create/delete, Anthropic SSE | 9 (msw) | research/providers/claude.md |
| tencent | ✅ **live** (2026-12-26) | httpOnly `hunyuan_token`; `api.hy.tencent.ai` `generate/id` → `chat/{id}` SSE → conversation delete | 8 (msw) | research/providers/tencent.md |
| mistral | ✅ **live** (2026-12-26; browser-context fallback for Cloudflare) | `chat.mistral.ai` cookie jar + `x-csrftoken`; `POST /api/chat` `<len>:<json>` JSON-Patch stream | 18 (msw) | research/providers/mistral.md |
| meta | ✅ **live** (2026-12-27; browser-driven headless Chromium) | `.meta.ai` jar (`ecto_1_sess` + `datr`); drives www.meta.ai composer, mode menu (Thinking/Instant), stream DOM + sidebar delete; temp conversation cleanup + mode restore | 19 (fake DOM + fake transport) | research/providers/meta.md |
| qwen | ⚠️ **beta** — refresh + validate + models + chats/new/DELETE live-verified (2026-12-31); **chat blocked upstream** by Aliyun Baxia slider captcha (`captcha_required` / `FAIL_SYS_USER_VALIDATE`) | localStorage JWT (~15 min TTL) auto-refreshed via `auth.qwen.ai/api/v2/auths/refresh` (+ `base64(access\|refresh)` key support); SPA `qwen-chat-fe/0.3.82`; opt-in `qwenBrowserTransport` | 22 (msw+fake DOM) | research/providers/qwen.md |
| zai | ⚠️ **beta** — validate live-verified (2026-12-27); **chat blocked upstream** by `FRONTEND_CAPTCHA_REQUIRED` / interactive Aliyun jigsaw puzzle | token (~1 h TTL) + 2-layer HMAC `x-signature` + signed query + `x-device-id`; FE `prod-fe-1.2.115`; opt-in `zaiBrowserTransport` | 17 (msw+fake DOM) | research/providers/zai.md |
| chatgpt | ⚠️ **beta** — validate live-verified 2026-12-25; chat blocked by Sentinel Turnstile XOR-VM token (see research §5.3) | session cookies + cf_clearance (TTL 15–30 min) | 23 (msw) | research/providers/chatgpt.md |
| copilot | ⚠️ **beta, experimental** — GitHub Copilot device flow (start tested live: prints code + waits; completion needs a GitHub Copilot seat) | GitHub OAuth device code → api.githubcopilot.com token | 15 (msw) | research/providers/copilot.md |
| perplexity | ⚠️ **beta** — adapter implemented from spec with 26 tests incl. Cloudflare browser-context fallback; live capture pending (test Brave session signed out) | `__Secure-next-auth.session-token` + `next-auth.csrf-token` (+ full jar) | 26 (msw) | research/providers/perplexity.md |
| copilotweb | 📋 RESEARCH ONLY (not built) — consumer Copilot at copilot.com/copilot.microsoft.com: WS chat + Sec-MS-GEC + 2 solvable PoW challenges | MSA cookie jar (live capture pending) | — | research/providers/copilot-web.md |

Counts: 15 registered providers, 104 models — 10 live, 5 beta, 0 roadmap. Quick
double-check: `node -e "import('./dist/index.js').then(m=>console.log(Object.keys(m.providers).length, m.listModels().length))"`.

**Google-login audit (2026-10-30, reviewed 2026-12-27).** Sites that accept
*"Continue with Google"*: gemini, chatgpt, grok, copilot/copilotweb
(MSA-Google), claude.ai, perplexity.ai, character.ai, you.com. **meta.ai has NO
Google login at all** on the consumer chat (Facebook / Instagram / email only)
and its DGW chat frames are not replayable — the adapter drives the real web app
in headless Chromium with the captured `.meta.ai` cookies. `vibes` and
`lmarena` were removed: vibes is a media-generation product with no Google
login; lmarena needs a browser-minted reCAPTCHA v3 per request. Reference-repo
notes live in research/providers/discovery.md.

## Critical gotchas (do not lose these)

- **gemini framing — N = payload + 2**: batchexecute/StreamGenerate frames are
  `<N>\n<payload>` where Google's N counts **payload length (UTF-16 code units) + 2**
  — the serializer bills a CRLF the wire never sends. Slice exactly N−2. Verified
  live 2026-10-29 (9477/57/26 over 9475/55/24-unit payloads); slicing N over-consumes
  the next frame's prefix digit and silently drops frames (this broke the user-status
  probe for two rounds). See `parseGeminiFrames` / `GeminiFrameReader` +
  tests/gemini.test.ts.
- **gemini sessions rotate in ~40 min**: Google invalidates static exports by
  rotating `__Secure-1PSIDTS`/`1PSIDRTS`/`3PSID*`/`SIDCC*` server-side. A saved
  cookie session stops authenticating within the hour → re-capture from the
  running browser (`aibridge login gemini --from-chrome`) or re-export the Cookie
  header (F12 → Network → first document row → request headers → `Cookie:`).
  `login gemini --cookie "<value>"` still works as the manual fallback; the same
  recipe applies to grok/chatgpt/copilotweb.
- **Raw CDP beats Playwright for a running browser**: `playwright.connectOverCDP`
  times out against this machine's Brave (115 restored targets). `src/core/browser-capture.ts`
  talks raw CDP over `ws`: `PUT /json/new?about:blank` → drive the provider's own
  `capture(page)` → merge `Storage.getCookies` jar → `/json/close/<id>`. It also
  polls `provider.isLoggedIn(page, null)` up to 10 s before saving, so signed-out
  tabs fail cleanly instead of persisting bogus sessions. Brave exe paths live in
  `braveExecutablePaths()` next to Chrome's in `chrome-cookies.ts`.
- **Google v20 app-bound cookies defeat clones**: every Google session cookie in the
  user's profile is `v20(APP-BOUND)` — byte-identical profile copies decrypt to
  garbage. Playwright `launchPersistentContext` on the REAL `User Data` dir ALSO hangs
  indefinitely on this machine (pw–chrome handshake never resolves; watchdog-verified).
  ⇒ `--chrome` browser capture is dead here; use `--cookie` exports for google-family.
- **Node fetch + oversized Google headers**: Node's bundled undici throws
  `UND_ERR_HEADERS_OVERFLOW` on Gemini `/app` (~12 Stacked `Set-Cookie`s). Fix = boot
  shim at the top of `src/cli.ts`: re-exec once with
  `NODE_OPTIONS=--max-http-header-size=65536`. Covers CLI/TUI; library consumers must
  set the flag themselves.
- **gemini live status code**: `otAQ7b` payload now carries the status at **[0]**
  (live value `1` = signed in; old recordings had it at [14], now the model
  catalog). `geminiUserStatus` prefers [0], falls back to numeric [14].
- **deepseek PoW**: wasm solver only succeeds at high difficulty (~144000); low
  difficulty → `code=0`. Fixture wasm `assets/deepseek-pow.wasm` (byte-verified).
- **qwen**: live-rechecked 2026-12-31 against `encryptarun/qwen-api` + Brave CDP — `qwen-chat-fe/0.3.82`, access JWT TTL ~15 min (`GET https://auth.qwen.ai/api/v2/auths/refresh` verified 200 OK from plain Node HTTP; also accepts `base64(access_token|refresh_token)`), `/api/models` returns `qwen3.7-plus` and `qwen3.8-max` (`1,000,000` ctx). `document.cookie` omits `token` so the adapter mirrors `accessToken` into `cookies.token`. Composer moved to `div[contenteditable="true"]` and `<script id="aplus-baxia">` must be excluded from visible captcha detection. Aliyun Baxia slider (`captchacappuzzle` / `Access Verification`) still blocks plain HTTP, headless Brave, and fresh real Brave CDP tabs — keep `beta: true`. Opt-in `qwenBrowserTransport` fails fast with 403 (`captcha_required`).
- **z.ai**: positional stream rewrites can't be retracted → `holdbackRunes = 24`. Live-rechecked 2026-12-27 — FE build id `prod-fe-1.2.115`, access JWT TTL ~1 h (`POST /api/v1/auths/refresh`), `/api/models` matches `glm-5.4`/`glm-5.3-flash`/`glm-5.3`. Plain HTTP returns `FRONTEND_CAPTCHA_REQUIRED`; headless Brave hits an interactive jigsaw puzzle; opt-in `zaiBrowserTransport` (`browserFallback: true`) never forges/spoofs captcha.
- **longcat**: IP rate limit arrives as HTTP **200** with body `{"code":429}` —
  body-check success responses; no validate probe against the chat endpoint.
- **kimi**: NEVER reuse code from `LLM-Red-Team/*` (malicious obfuscated code, purged;
  audited fork = `xiaoY233/Kimi-Free-API`). Legacy path merges all rounds into ONE
  user message. Two auth shapes → two APIs (detectTokenType).
- **mimo**: anonymous v1 died 2026-10-21 (keep research §1–7 as history). The
  live 2026-12-26 wire is `mimo.mi.com/studio`: cookies `mimo-mi-st_serviceToken`
  (httpOnly credential), `mimo-mi-st_ph` (anti-tamper token, sent in-cookie AND
  as `?mimo-mi-st_ph=` query), plus `mimo-mi-st_slh` / `userId` on `.mi.com`.
  Validate = `GET /studio/open-apis/user/mi/get`; chat = `POST
  /studio/open-apis/react/chat?mimo-mi-st_ph=<ph>` SSE (`dialogId`, `message`
  with `reasoningContent`). Old `aistudio.xiaomimimo.com` docs are historical.
- **mistral**: `chat.mistral.ai` replies with newline-delimited
  `<decimal-len>:<json>` frames (not SSE), `8:null` ends the stream; assistant
  text arrives as JSON-Patch ops (`replace /contentChunks`, `append
  /contentChunks/<n>/text`, `replace /generationStatus` → `"success"`). Plain
  Node fetch gets Cloudflare 403 HTML even with a valid cookie jar → adapter
  falls back to a headless Chromium `BrowserContext` with cookies injected
  (`src/core/browser-http.ts`, overridable via `setMistralBrowserTransport`).
- **perplexity**: implemented from spec (schematized `perplexity_ask` workflow,
  `ask_text*` answer blocks, `diff_block` patches, `[n]` citations stripped,
  `FREE_TIER_RATE_LIMITED` → 429, EOF without `end_of_stream` → error) with the
  same Chromium browser-context fallback (`setPerplexityBrowserTransport`).
  Live capture pending — the test Brave profile was signed out.
- **meta**: DGW WebSocket chat frames are server-validated ⇒ the adapter drives
  the real www.meta.ai web app in headless Chromium (lazy Playwright +
  `findChromiumExecutable()`), injecting the captured `.meta.ai` jar
  (`ecto_1_sess` + `datr` required; `.meta.ai` httpOnly set). Selectors:
  editor `[contenteditable="true"][role="textbox"]`, send
  `button[aria-label="Send"]`, assistant item
  `[data-message-item="true"][data-message-role="assistant"]`;
  `[data-testid="assistant-message"]` carries `data-streaming-state`
  (`INIT`→`STREAMING`→`DONE`) and `data-streaming-complete="true"`; answer =
  non-empty `.prose` blocks joined by `\n\n` (ignore Meta's empty hidden `.prose`
  placeholder for the next paragraph — including it leaks `\n\n` into snapshots
  and duplicates the streamed prefix), live Thinking =
  `p.text-text-secondary.text-footnote` outside `.prose` (rewrites between
  phases → append-only delta folding). Mode menu:
  composer button text `Thinking`/`Instant`, options
  `[data-testid="composer-mode-option-think_hard"|"...-think_fast"]`.
  **Mode persistence is page-scoped**: home composer selection POSTs account
  pref (`doc_id=98081c3f48eddb05c71cb79d46fc337b`,
  `{"input":{"mode":"think_hard"|"think_fast"}}`), a `/prompt/<uuid>` page only
  posts conversation-scoped `c32bbe999c48e64e855dc63177d5153f` — restore from
  home in `finally`. Sidebar delete: `li[data-testid="conversation-item"]` →
  hover → `button[aria-label="More options"]` → menuitem `Delete` → dialog
  button `Delete`; confirm POSTs `doc_id=ad35bda8475e29ba4264ef0d6cc0958a`
  `{"input":{"id":"<uuid>"}}`. Sidebar link disappears **optimistically** —
  wait for the GraphQL response before closing the browser or the delete is
  cancelled; server history lags a few seconds. Cleanup is best-effort; models
  `llama-4`/`-maverick`/`-scout` are gateway aliases, site picks the model;
  `thinking:false`→Instant, `true`→Thinking, unset→site default.
  `setMetaBrowserTransport` injects a fake transport for offline tests.
- **grok uid**: live `/api/auth/session` returns `{status:"authenticated",
  session:{userId:<uuid>, xUserId:"@handle"}}`; fall back to the `x-userid`
  cookie when the shape changes.
- **tencent**: API host is `api.hy.tencent.ai` (not `aistudio.tencent.ai/api`);
  `hunyuan_token` is httpOnly; body always sends legacy `model:"gpt_175B_0404"`
  with the real id in `chatModelId`; `effort:"high"` streams `thought` frames.
- **copilotweb challenges**: consumer Copilot's WS pushes `challenge` events —
  `hashcash` (leading-zero-bit SHA256 of `seed+nonce`) and a `copilot` arithmetic
  method (`floor(((x³/100)+25x) mod 22 + 0.5)`); solvable in Node like deepseek PoW.
  `cloudflare` challenge ⇒ cf_clearance renewal needed (browser only). After
  `challengeResponse` the held `send` frame MUST be re-sent. `Sec-MS-GEC` =
  `<hex of 30-min-window ticks since Windows epoch>-<sha256-hex of that ascii>`,
  recomputed per request.
- **Live testing**: never run authenticated live calls without asking the user first.
- **Reading Chrome's cookies while it runs is impossible via the DB**: the main
  `Default\Network\Cookies` SQLite file is held under an exclusive lock — Node
  `copyFileSync` and a Win32 `FileStream` with `FileShare.ReadWrite|Delete` BOTH
  return EBUSY ("being used by another process"). Chrome must be closed for a
  DB read.
- **Chrome 156 refuses remote debugging on the DEFAULT user-data dir**: launching
  with `--remote-debugging-port --user-data-dir=<…\User Data>` exits (usually code 0
  after handing off to the running instance, sometimes with
  `DevTools remote debugging requires a non-default data directory`). Pointing a
  debug instance at the same profile dir is also a two-writers-one-SQLite-file
  corruption risk, and a junction/symlink to `User Data` is not clearly safe.
  ⇒ `aibridge login <p> --from-chrome` (src/core/browser-capture.ts +
  src/core/chrome-cookies.ts) speaks raw CDP to a Chrome/Brave the USER started
  with the flag; it decrypts cookies inside the browser so it is the only path
  that works for Google's app-bound (`v20`) cookies on this machine. Verified
  end-to-end against Brave on its real default profile (2026-12-25).
- **Astro islands only hydrate with a `client:*` directive**: docs `CopyButton`s
  for quickstart/models were static and dead until given `client:load`. And the
  website assistant's `send()` must sync `messagesRef.current` before calling
  `respond()` — React state updates are batched, so the request previously went
  out without the newest user turn. Both fixed 2026-12-25.
- **PowerShell gotchas**: double-quoted here-strings interpolate `${...}` (mangles
  embedded JS); cookie values contain `$` → single-quote them; `||` inside
  `node -e "..."` is parsed by PowerShell → write scratch scripts to .cjs files
  instead; `Get-Item -Filter 'a','b'` rejects arrays; piped stdout from killed
  processes is block-buffered (log to files instead).
- **Ink**: reads input through the `readable` event + `stdin.read()`, NOT `data` —
  a fake terminal must emit `readable` or key handling silently no-ops. And
  **whitespace between JSX elements on the same line becomes a bare text node**
  (a direct `<Box>` child) which Ink rejects with
  `Text string " " must be rendered inside <Text> component` and blanks the whole
  UI. This bit the TUI dashboard (fixed) — regression test lives in
  tests/tui.test.ts. Vitest's `include` is `tests/**/*.test.ts` only, so TSX smoke
  tests must avoid JSX syntax (use `React.createElement`) or rename to `.ts`.

## Remaining TODOs (in priority order)

1. **Perplexity live smoke test** (user-gated) — adapter + 26 wire tests are in;
   the test Brave profile is signed out of perplexity.ai (`/api/auth/session`
   returns `{}`). Sign in, then `node dist/cli.js login perplexity --from-chrome 9222`
   and `call perplexity -p "Reply with exactly one word: pong"`; promote it to
   live if it passes.
2. **Upstream-blocked betas** — qwen (Aliyun Baxia slider captcha), zai
   (`FRONTEND_CAPTCHA_REQUIRED` / interactive Aliyun jigsaw puzzle), chatgpt
   (Sentinel Turnstile). Re-verified 2026-12-27 for qwen/zai: capture/validate
   work live, completions remain blocked upstream even in real Brave (no
   captcha spoofing per policy). Re-test when providers change.
3. **TUI polish** — user runs `npm run cli`, reports issues, fix `src/tui/chat.tsx`.
4. **Cookie rotation persistence** (src/core/cookies.ts + http.ts): persist
   `Set-Cookie` rotations from responses into sessions.json so long-lived providers
   (gemini's rotating PSIDTS pair, claude/perplexity rotating `__Secure-*`
   cookies) survive without re-capture. `--from-chrome` recovers in one command.
5. **Publish prep** — `npm pack --dry-run` passes (`aibridge@0.1.0`, 44 files,
   447.7 kB tarball / 1.8 MB unpacked; includes `assets/deepseek-pow.wasm`,
   `dist/`, `README.md`, `LICENSE`). Repo URL is set to
   `https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge` (default branch `master`);
   verify `files` includes `assets` and confirm package name availability before
   first publish.
6. **Research-only provider**: **copilotweb** — build from
   `research/providers/copilot-web.md` (consumer copilot.com: WS chat + Sec-MS-GEC
   + hashcash/arithmetic PoW; accepts Google login via MSA). Registry id
   `copilotweb`, tests on the grok fake-socket pattern. First probe = their
   `GET /c/api/config` bootstrap to fingerprint our fetch vs Cloudflare.
   (`meta` is no longer roadmap — promoted to live 2026-12-27 via the
   headless-Chromium web-app driver.)
7. ~~**Website assistant: a local-first upstream**~~ DONE (2026-11-01): the
   assistant probes 127.0.0.1:8787 and falls back to the public keyless
   text.pollinations.ai, and the docs page now carries an "assistant" section
   documenting the `aibridge serve` + assistant-on-the-gateway pairing.

## Git state

- Branch `master` (default). Identity: Aman Mittal (user's git config).
- Latest landed commit before the 2026-12-27 Meta batch: `7245551`
  ("Add claude, tencent, mistral and perplexity providers; remove
  vibes/lmarena; refresh docs and screenshots"). Following batches promoted `meta`
  from stub to live (305/34), then completed the 2026-12-27 OSS/QA pass:
  Playwright-free browser login + CLI/session/gateway/DeepSeek-WASM fixes,
  repo-wide `aibridge` branding cleanup (`x_aibridge`, `x-aibridge-token`, port
  `8787`), provider + `adapter-bridge` bug fixes, Qwen/Z.ai live re-verification
  (kept beta with opt-in browser transports), Cobalt website redesign, OSS docs
  (`CONTRIBUTING.md`, `SECURITY.md`, `.github/workflows/ci.yml`), and full
  verification: **356 tests / 36 files**, 10 live / 5 beta / 0 roadmap
  (all 10 live providers re-verified `pong` 2026-12-27), `npm pack --dry-run`
  44 files / 447.7 kB.
- History: aibridge rename + grok/chatgpt/copilot/gemini batch (`a385ade`), QA
  pass (`5af3aba`), claude/tencent/mistral/perplexity batch (`7245551`); earlier
  core+specs, mimo+PoW, longcat+kimi+docs.
- `research/` and `website/` are tracked; `website/node_modules` ignored.
- `.tmp-*` probe scripts (playwright/db/body fixtures) are scratch — delete them
  before committing. Stray worktrees under `~/.local/share/opencode/worktree/`
  are removed with `git worktree remove`.
