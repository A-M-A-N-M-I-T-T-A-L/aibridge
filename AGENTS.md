# AGENTS.md — working contract for AI agents on `aibridge`

> **Read this first.** This file is the continuity contract: a fresh chat session
> must be able to resume work from here without re-explaining the project.
> Wire-format details live in `research/providers/*.md` — they are the source of
> truth for every adapter; never guess a wire format.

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
npm test               # vitest run — 137 tests / 15 files, all offline via msw
npx tsc --noEmit       # typecheck (must stay clean)
npm run build          # tsup → dist/ (ESM + dts) + postbuild smoke import
npm run cli            # TUI (primary UI): node dist/cli.js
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
    types.ts        ProviderDefinition / AuthData / ChatChunk / ChatOptions / BrowserPage
    registry.ts     provider registry (15 providers), resolveTarget("zai/glm-4.7")
    session-store.ts  sessions.json under ~/.aibridge (env: AIBRIDGE_HOME)
    cookies.ts, http.ts (auth-aware fetch wrapper), sse.ts (sseEvents/lineEvents)
    errors.ts       AibridgeError / AuthExpiredError / NotLoggedInError / ProviderRequestError
    config.ts       paths + sleep helper
    login.ts        interactive browser login + chrome profile discovery/snapshot
  providers/        one file per provider — see status table below.
                    deepseek/pow.ts vendored wasm PoW solver (assets/deepseek-pow.wasm)
  gateway/          fastify server: POST /v1/chat/completions (stream + not), GET /v1/models
  tui/              Ink TUI: app.tsx shell + chat.tsx (primary chat surface), login/serve/theme
  cli.ts            commander CLI — ALSO carries the header-size boot shim (gotchas §)
  index.ts          public API surface
tests/              vitest + msw/node; every adapter has wire-format tests
research/providers/ reverse-engineered wire specs — SOURCE OF TRUTH per provider
website/            Astro marketing site (3 pages; green theme, base path /websession/)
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

## Provider status (2026-10-30)

| provider | status | session / auth | tests | research |
|---|---|---|---|---|
| qwen | ✅ implemented | localStorage JWT → cookie | 4 (msw) | research/providers/qwen.md |
| zai | ✅ implemented | anonymous-ish token + 2-layer HMAC `x-signature` | 8 (msw) | research/providers/zai.md |
| deepseek | ✅ implemented | anonymous device token + wasm PoW | 5 (msw+pow) | research/providers/deepseek.md |
| longcat | ✅ implemented (live-verified 2026-10-26) | anonymous, no session at all (`anonymous`) | 6 (msw) | research/providers/longcat.md |
| kimi | ⚠️ implemented, **beta** (code-verified vs audited fork + kimi2api reasoning channel; live smoke pending) | refresh_token OR kimi-auth JWT | 16 (msw) | research/providers/kimi.md |
| mimo | ⚠️ implemented, **beta** (v2 AI Studio protocol; code-verified vs wtz44/mimo-free-api) | aistudio browser cookies (serviceToken httpOnly) | 9 (msw) | research/providers/mimo.md §8 |
| grok | ⚠️ implemented, **beta** (WSS mgw gateway, injectable fake socket; not live-tested) | `sso` + `sso-rw` + cf_clearance cookies; uid from /api/auth/session | 11 (msw) | research/providers/grok.md |
| gemini | ⚠️ implemented, **beta** (live wire fully decoded incl. framing fix; chat stream live-pending — sessions rotate ~40 min, see gotchas) | manual Cookie-header export (`--cookie`) | 20 (msw) | research/providers/gemini.md |
| chatgpt | ⚠️ implemented, **beta** (ChatGPT backend wire; not live-tested) | session cookies + cf_clearance (TTL 15–30 min) | 23 (msw) | research/providers/chatgpt.md |
| copilot | ⚠️ implemented, **beta** — GitHub Copilot device flow (live BLOCKED this machine: user has no Copilot seat; pivot = consumer copilot.com, see below) | GitHub OAuth device code → api.githubcopilot.com token | 15 (msw) | research/providers/copilot.md |
| copilotweb | 📋 RESEARCH ONLY (not built) — consumer Copilot at copilot.com/copilot.microsoft.com: WS chat + Sec-MS-GEC + 2 solvable PoW challenges | MSA cookie jar (live capture pending) | — | research/providers/copilot-web.md |
| meta, vibes, lmarena, tencent | stub | see stub notes | 1 (registry) | research/providers/discovery.md, lmarena.md, meta.md, vibes.md, cn-unknowns.md |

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
  cookie session stops authenticating within the hour → user re-exports the Cookie
  header from their own Chrome (F12 → Network → first document row → request headers
  → `Cookie:`). `login gemini --cookie "<value>"` is THE deterministic capture path
  on this machine; the same recipe applies to grok/chatgpt/copilotweb.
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
- **PowerShell gotchas**: double-quoted here-strings interpolate `${...}` (mangles
  embedded JS); cookie values contain `$` → single-quote them; piped stdout from killed
  processes is block-buffered (log to files instead).

## Remaining TODOs (in priority order)

1. **Live smoke tests** (user-gated, in this order):
   grok (`login grok --cookie` export from grok.com → `call grok -p hi`);
   gemini chat stream (fresh `--cookie` export, then `call gemini -p hi` —
   validate is already live-proven);
   chatgpt (`--cookie` export incl. fresh `cf_clearance`, call within ~15 min);
   kimi (`login kimi`), mimo (re-login on aistudio.xiaomimimo.com after ≥1 web-chat
   message), then fix whatever breaks.
2. **copilotweb provider** — build from research/providers/copilot-web.md: capture a
   signed-in cookie jar from copilot.com (MSA), WS adapter with PoW + GEC, registry id
   `copilotweb`, tests on the grok fake-socket pattern. First probe = their
   `GET /c/api/config` bootstrap to fingerprint our fetch vs Cloudflare.
3. **TUI polish** — user runs `npm run cli`, reports issues, fix `src/tui/chat.tsx`.
4. **Cookie rotation persistence** (src/core/cookies.ts + http.ts): persist
   `Set-Cookie` rotations from responses into sessions.json so long-lived providers
   (gemini's rotating PSIDTS pair, copilotweb's anon/token cookies) survive without
   re-export.
5. **Publish prep** — `npm publish --dry-run` passes; BEFORE first publish confirm the
   real public repo URL (package.json `repository` still a placeholder) and finalize
   the README/aibridge naming.
6. Stub providers: meta/vibes specs from mir-ashiq repos; lmarena → see
   research/providers/lmarena.md; tencent Hy3/Hy4 live capture (needs user login).

## Git state

- Branch `main`. Identity: Aman Mittal (user's git config).
- Recent commits: core+specs, mimo+PoW, longcat+kimi+docs, then the aibridge-rename
  + grok/chatgpt/copilot/gemini adapters + TUI + website batch (NOT yet committed at
  last update — check `git status`).
- `research/` and `website/` are tracked; `website/node_modules` ignored.
- `.tmp-*` probe scripts (playwright/db/body fixtures) are scratch — delete them
  before committing.
