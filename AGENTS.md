# AGENTS.md — working contract for AI agents on `aibridge`

> **Read this first.** This file is the continuity contract: a fresh chat session
> must be able to resume work from here without re-explaining the project.
> Wire-format details live in `research/providers/*.md` — they are the source of
> truth for every adapter; never guess a wire format.
>
> `ARCHITECTURE.md` is the design for the `webbridge` control plane; `TASK.md`
> tracks its implementation phase-by-phase. Update `TASK.md` when work lands.

---

## What this project is

`aibridge` (repo dir `websession_as_api`) is an npm package + Ink TUI + CLI + local
gateway that turns **AI chat websites** (Qwen, Z.ai GLM, DeepSeek, Xiaomi MiMo,
LongCat, Kimi, Grok, Gemini, consumer Copilot, ChatGPT, …) into **OpenAI-compatible
local APIs**. It captures the user's browser login session, stores it in
`~/.aibridge/sessions.json` (env `AIBRIDGE_HOME`), drives the provider's own web
endpoints, and re-authenticates when sessions expire. The project was renamed from
`websession` → `aibridge` on 2026-10-28; a one-time migration from
`~/.websession` runs on first start.

The **Ink TUI is the primary UI** — `npm run cli` opens a dashboard (provider list,
login, chat, gateway) where chat is the main surface. The CLI commands below are the
scriptable layer.

npm package name `websession` was reserved for this project; publishing still pending
(see TODO 5).

## Commands

```bash
npm install            # deps (playwright is a runtime dep; browsers install on demand)
npm test               # vitest run — 221 tests / 29 files, all offline (msw + fake-terminal TUI + fake-CDP capture)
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
    registry.ts     provider registry (14 providers), resolveTarget("zai/glm-5.4")
    session-store.ts  sessions.json under ~/.aibridge (env: AIBRIDGE_HOME)
    cookies.ts, http.ts (auth-aware fetch wrapper), sse.ts (sseEvents/lineEvents)
    errors.ts       AibridgeError / AuthExpiredError / NotLoggedInError / ProviderRequestError
    config.ts       paths + sleep helper
    login.ts        interactive browser login + chrome profile discovery/snapshot
    chrome-cookies.ts  CDP cookie reader for `login <p> --from-chrome` (see gotchas §)
  providers/        one file per provider — see status table below.
                    deepseek/pow.ts vendored wasm PoW solver (assets/deepseek-pow.wasm)
  gateway/          fastify server: POST /v1/chat/completions (stream + not), GET /v1/models
  tools/            tool-call emulation: profiles, prompt renderer, streaming parser, repair + Ajv
  sessions/         prefix hashing + stateful session manager (CONTINUE/FORK/NEW/REPLAY-TAIL, compaction)
  media/            attachments + content-addressed blob store (x_webbridge.files[])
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
website/            Astro marketing site — "Terminal" theme (near-black ground, green
                    signal, Martian Mono), shadcn/Radix React islands under
                    src/components/{ui,site,assistant}; base path /aibridge/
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

## Provider status (2026-12-25)

| provider | status | session / auth | tests | research |
|---|---|---|---|---|
| qwen | ✅ implemented, validate live-verified; **chat blocked upstream** by Aliyun WAF `FAIL_SYS_USER_VALIDATE` captcha (also hits the real web UI on this machine) | localStorage JWT → cookie; SPA `version` header `0.3.74` | 6 (msw) | research/providers/qwen.md |
| zai | ✅ implemented, validate live-verified; **chat blocked upstream** by `FRONTEND_CAPTCHA_REQUIRED` (browser-minted captcha token) | token + 2-layer HMAC `x-signature` + signed query + `x-device-id` | 8 (msw) | research/providers/zai.md |
| deepseek | ✅ implemented (live chat verified 2026-12-25, stream + non-stream) | anonymous device token + wasm PoW | 6 (msw+pow) | research/providers/deepseek.md |
| longcat | ✅ implemented (live-verified 2026-10-26 / 2026-12-25) | anonymous, no session at all (`anonymous`) | 6 (msw) | research/providers/longcat.md |
| kimi | ⚠️ implemented, **beta** (code-verified vs audited fork + kimi2api reasoning channel; live smoke pending — no Kimi login in the test Brave profile, `--from-chrome` fails cleanly) | refresh_token OR kimi-auth JWT | 20 (msw) | research/providers/kimi.md |
| mimo | ⚠️ implemented, **beta** (v2 AI Studio protocol; code-verified vs wtz44/mimo-free-api; live smoke pending — saved session expired, no cookies in test Brave profile) | aistudio browser cookies (serviceToken httpOnly) | 9 (msw) | research/providers/mimo.md §8 |
| grok | ⚠️ implemented, **beta** (WSS mgw gateway, injectable fake socket; live smoke pending — not signed in in the test Brave profile) | `sso` + `sso-rw` + cf_clearance cookies; uid from /api/auth/session | 11 (msw) | research/providers/grok.md |
| gemini | ✅ implemented, **beta** (live chat verified 2026-12-25: stream + non-stream, via `--from-chrome`; sessions rotate ~40 min) | browser login via `--from-chrome` or manual Cookie-header export (`--cookie`) | 20 (msw) | research/providers/gemini.md |
| chatgpt | ⚠️ implemented, **beta** (validate live-verified 2026-12-25; chat blocked by Sentinel Turnstile XOR-VM token, see research §5.3) | session cookies + cf_clearance (TTL 15–30 min) | 23 (msw) | research/providers/chatgpt.md |
| copilot | ⚠️ implemented, **beta** — GitHub Copilot device flow (start tested live: prints code + waits; completion needs a GitHub Copilot seat) | GitHub OAuth device code → api.githubcopilot.com token | 15 (msw) | research/providers/copilot.md |
| copilotweb | 📋 RESEARCH ONLY (not built) — consumer Copilot at copilot.com/copilot.microsoft.com: WS chat + Sec-MS-GEC + 2 solvable PoW challenges | MSA cookie jar (live capture pending) | — | research/providers/copilot-web.md |
| claude | 📋 RESEARCH ONLY (not built) — spec complete: Anthropic-shaped SSE from `chat_conversations/{id}/completion`; Google OAuth leg documented (`/api/auth/verify_google`) | `sessionKey` + `lastActiveOrg` cookies; org via `GET /api/organizations` | — | research/providers/claude.md |
| perplexity | 📋 RESEARCH ONLY (not built) — spec complete: `POST /rest/sse/perplexity_ask`, next-auth cookies, anonymous mode does NOT exist | `__Secure-next-auth.session-token` + `next-auth.csrf-token` | — | research/providers/perplexity.md |
| meta, vibes, lmarena, tencent | stub | see stub notes | 1 (registry) | research/providers/discovery.md, lmarena.md, meta.md, vibes.md, cn-unknowns.md |

**Google-login audit (2026-10-30).** Sites that accept *"Continue with Google"*:
gemini, chatgpt, grok, copilot/comilotweb (MSA-Google), lmarena, claude.ai,
perplexity.ai, character.ai, you.com. **meta.ai has NO Google login at all** on
the consumer chat (Facebook / Instagram / email only) — it fails the premise and
stays a stub. Poe does have Google login but every public reverse-engineering
repos is archived and Cloudflare beat them; low ROI. character.ai is in Chapter 11
(deprioritised). Reference-repo notes + a ranked recommendation are in
research/providers/discovery.md and the two new specs.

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
- **z.ai**: positional stream rewrites can't be retracted → `holdbackRunes = 24`.
- **longcat**: IP rate limit arrives as HTTP **200** with body `{"code":429}` —
  body-check success responses; no validate probe against the chat endpoint.
- **kimi**: NEVER reuse code from `LLM-Red-Team/*` (malicious obfuscated code, purged;
  audited fork = `xiaoY233/Kimi-Free-API`). Legacy path merges all rounds into ONE
  user message. Two auth shapes → two APIs (detectTokenType).
- **mimo**: anonymous v1 died 2026-10-21 (keep research §1–7 as history). v2 =
  aistudio.xiaomimimo.com web session: `serviceToken` httpOnly; `xiaomichatbot_ph`
  may not exist until the account sent one web-chat message; `ph` travels in the
  cookie AND as a URL query param.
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

1. **Live smoke tests** (user-gated) — done 2026-12-25 for gemini (chat live),
   deepseek, longcat; qwen/zai/chatgpt validate live but their chat endpoints are
   blocked upstream (Aliyun WAF captcha / `FRONTEND_CAPTCHA_REQUIRED` / Sentinel
   Turnstile). Still need a signed-in browser profile for kimi, mimo, grok; then
   `npm run cli -- login <p> --from-chrome` followed by `npm run cli -- call <p> -p "hi"`.
2. **Build `claude` and `perplexity` adapters** from the two new specs — both are
   Google-login providers with a complete wire doc, so they are the highest-value
   remaining build. Blockers, per their specs: claude needs a TLS-impersonating
   transport (undici's JA3 trips Cloudflare) — verify whether plain Node fetch
   works with a full browser Cookie header before writing the sidecar.
3. **TUI polish** — user runs `npm run cli`, reports issues, fix `src/tui/chat.tsx`.
4. **Cookie rotation persistence** (src/core/cookies.ts + http.ts): persist
   `Set-Cookie` rotations from responses into sessions.json so long-lived providers
   (gemini's rotating PSIDTS pair, copilotweb's anon/token cookies) survive without
   re-capture. `--from-chrome` makes this recoverable in one command, but it is
   still the right long-term fix.
5. **Publish prep** — `npm publish --dry-run` passes; BEFORE first publish confirm the
   real public repo URL (package.json `repository` still a placeholder) and finalize
   the README/aibridge naming.
6. Stub providers: meta/vibes specs from mir-ashiq repos (note: meta.ai has NO
   Google login — deprioritise); lmarena → see research/providers/lmarena.md
   (needs a browser-minted reCAPTCHA v3 per request); tencent Hy3/Hy4 live capture.
   **copilotweb provider** — build from research/providers/copilot-web.md (consumer
   copilot.com: WS chat + Sec-MS-GEC + hashcash/arithmetic PoW; accepts Google
   login via MSA). Registry id `copilotweb`, tests on the grok fake-socket pattern.
   First probe = their `GET /c/api/config` bootstrap to fingerprint our fetch vs
   Cloudflare.
7. ~~**Website assistant: a local-first upstream**~~ DONE (2026-11-01): the
   assistant probes 127.0.0.1:8787 and falls back to the public keyless
   text.pollinations.ai, and the docs page now carries an "assistant" section
   documenting the `aibridge serve` + assistant-on-the-gateway pairing.

## Git state

- Branch `main`. Identity: Aman Mittal (user's git config).
- Latest commit `a385ade` = the aibridge rename + grok/chatgpt/copilot/gemini
  adapters + TUI + website batch (tree was clean after it).
- Commits before that: core+specs, mimo+PoW, longcat+kimi+docs.
- `research/` and `website/` are tracked; `website/node_modules` ignored.
- `.tmp-*` probe scripts (playwright/db/body fixtures) are scratch — delete them
  before committing.
