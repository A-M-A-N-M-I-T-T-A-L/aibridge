# AGENTS.md — working contract for AI agents on `websession`

> **Read this first.** This file is the continuity contract: a fresh chat session
> must be able to resume work from here without re-explaining the project.
> Wire-format details live in `research/providers/*.md` — they are the source of
> truth for every adapter; never guess a wire format.

---

## What this project is

`websession` is an npm package + CLI + local gateway that turns **AI chat
websites** (Qwen, Z.ai GLM, DeepSeek, Xiaomi MiMo, LongCat, Kimi, …) into
**OpenAI-compatible local APIs**. It captures the user's browser login session
(Playwright), stores it in `~/.websession/sessions.json`, drives the provider's
own web endpoints, and re-authenticates when sessions expire.

Package name `websession` on npm is unclaimed and reserved for this project.

## Commands

```bash
npm install            # deps (playwright is a runtime dep; browsers install on demand)
npm test               # vitest run (68 tests across 11 files, all offline via msw)
npx tsc --noEmit       # typecheck (must stay clean)
npm run build          # tsup → dist/ (ESM + dts) + postbuild smoke import
npm run cli            # run built CLI: node dist/cli.js
npm run dev            # tsup --watch
npx vitest             # watch mode
```

Node >= 20.10. Windows dev machine is the current environment (PowerShell — no
`head`/`tail`; use `Select-Object`). TS is strict, ESM (`"type": "module"`),
relative imports in `src/` end with `.js`.

## Architecture map

```
src/
  core/
    types.ts        ProviderDefinition / AuthData / ChatChunk / ChatOptions / BrowserPage
    registry.ts     provider registry, resolveTarget("zai/glm-4.7"), listModels()
    session-store.ts  sessions.json under ~/.websession (env: WEBSESSION_HOME)
    cookies.ts, http.ts (auth-aware fetch wrapper), sse.ts (sseEvents/lineEvents)
    errors.ts       AuthExpiredError / NotLoggedInError / ProviderRequestError
    config.ts       paths + sleep helper
  providers/        one file per provider; fully implemented: qwen, zai, deepseek,
                    mimo, longcat, kimi. Stubs (stubProvider()): meta, vibes, grok,
                    gemini, copilot, chatgpt, lmarena, tencent.
    deepseek/pow.ts vendored wasm PoW solver (assets/deepseek-pow.wasm)
  gateway/          fastify server: POST /v1/chat/completions (stream + not),
                    GET /v1/models. server.ts / openai.ts (wire builders) / index.ts
  cli.ts            commander CLI: login, list, status, models, serve, call, logout, doctor
  index.ts          public API surface
tests/              vitest + msw/node; every adapter has wire-format tests
research/providers/ reverse-engineered wire specs — SOURCE OF TRUTH per provider
website/            Astro marketing site (subagent-built, INCOMPLETE — see TODOs)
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
Playwright is imported **dynamically** only when a GUI login actually runs (it is
`external` in tsup; core never type-imports it).

### How to add a provider (the established loop)

1. Research the wire protocol → write `research/providers/<id>.md` with exact
   URLs, headers, body shapes, SSE schemas, error shapes, and a working curl.
   Code-verify against reference repos; live-probe when possible (ask the user
   before any authenticated live call).
2. Implement `src/providers/<id>.ts` strictly from that file; export the
   provider + wire helper functions for tests.
3. Register in `src/core/registry.ts`.
4. Add `tests/<id>.test.ts`: msw handlers that replay the captured wire format
   and assert the adapter emits the right chunks.
5. `npx tsc --noEmit && npm test && npm run build`.
6. Update the status tables here and in README.md.

## Provider status (2026-10-27)

| provider | status | session | tests | research |
|---|---|---|---|---|
| qwen | ✅ implemented | localStorage JWT → cookie | 4 (msw) | research/providers/qwen.md |
| zai | ✅ implemented | anonymous-ish token + 2-layer HMAC `x-signature` | 8 (msw) | research/providers/zai.md |
| deepseek | ✅ implemented | anonymous device token + wasm PoW | 5 (msw+pow) | research/providers/deepseek.md |
| mimo | ⚠️ implemented, **beta** (v2 AI Studio protocol; code-verified vs wtz44/mimo-free-api, live smoke pending) | aistudio browser cookies (serviceToken httpOnly) | 9 (msw) | research/providers/mimo.md §8 |
| longcat | ✅ implemented (live-verified 2026-10-26) | anonymous, no session at all | 6 (msw) | research/providers/longcat.md |
| kimi | ⚠️ implemented, **beta** (code-verified vs audited fork + kimi2api reasoning channel, not live-tested) | refresh_token OR kimi-auth JWT | 16 (msw) | research/providers/kimi.md |
| meta, vibes | stub | browser cookies | — | research/providers/meta.md, vibes.md |
| grok, gemini, copilot, chatgpt, lmarena | stub | see stub notes | — | research/providers/discovery.md |
| tencent | stub | live capture needed | — | research/providers/cn-unknowns.md |

## Critical gotchas (do not lose these)

- **deepseek PoW**: the wasm solver only succeeds at high difficulty (~144000).
  Low-difficulty inputs return `code=0` with no answer — this bit us during
  debugging; the debug scripts that probed it were deleted (knowledge is in
  research/providers/deepseek.md + tests/pow.test.ts). Fixture wasm is
  `assets/deepseek-pow.wasm` (byte-verified vs the CDN).
- **z.ai**: positional stream rewrites can't be retracted downstream →
  `holdbackRunes = 24` buffer (see src/providers/zai.ts + tests/zai.test.ts).
- **longcat**: IP-level rate limit arrives as HTTP **200** with body
  `{"code":429,…}` — success responses must be body-checked. Do not add a
  "validate probe" that hits the chat endpoint.
- **kimi**: NEVER reuse code from `LLM-Red-Team/*` (original repo contained
  malicious obfuscated code and was purged; audited fork = `xiaoY233/Kimi-Free-API`).
  Legacy path merges all rounds into ONE user message (verified format
  `user:…\nassistant:…` + injected system notice). Two auth shapes route to two
  different APIs (detectTokenType).
- **mimo**: the anonymous v1 free-ai API died 2026-10-21 (V2.5 retirement — every
  model id now 400 "Unsupported model"); keep research sections 1–7 as history only.
  v2 = aistudio.xiaomimimo.com web session: `serviceToken` is httpOnly (captured via
  the login-flow jar merge), and `xiaomichatbot_ph` may not exist until the account
  has sent one web-chat message — chat() raises ProviderRequestError with relogin
  guidance if it's missing. `ph` travels BOTH in the cookie and as a URL query param.
- **Live testing**: never run authenticated live calls without asking the user
  first. The user has offered logins for smoke tests (qwen, deepseek, zai, …).

## Remaining TODOs (in priority order)

1. **Live smoke tests** — ask user to run `npm run cli -- login qwen` (etc.) and
   then `call`/`serve` against real upstreams; fix what breaks. Start with
   longcat (anonymous, no login needed): `npm run cli -- call longcat -p "hi"`.
   mimo now needs a browser login too: `npm run cli -- login mimo` on
   aistudio.xiaomimimo.com with ≥1 web-chat message already sent, then `call mimo`.
2. ~~Website~~ — DONE (2026-10-27): Astro site builds clean, 3 pages
   (index/docs/providers), provider table + field notes updated for
   longcat/mimo/kimi. Site uses base path `/websession/` (astro.config.mjs).
3. Stub providers: grok → sso-cookie flow (discovery.md has the repo refs);
   gemini batchexecute; copilot device flow; tencent Hy3/Hy4 live capture
   (needs user login); meta/vibes specs from mir-ashiq repos.
4. kimi: live smoke test to un-beta it (reasoning channel now implemented —
   verified vs XxxXTeam/kimi2api: mask "block.think" + flags/multiStage phase;
   `prsn` Lore disproven. SCENARIO_K2D5 alias noted, live re-check when possible).
5. ~~Publish prep~~ — `npm publish --dry-run` passes (94 kB tarball, 20 files:
   dist + README + LICENSE only; shebang verified; `npm pkg fix` cleared the
   bin-name warning). BEFORE first real publish: confirm the real public repo
   URL — package.json `repository` still points at the placeholder
   github.com/websession/websession.
6. ~~Optional~~ — both DONE (2026-10-27): gateway request logging
   (`serve --log-requests`, metadata-only lines, injectable onLog) and kimi
   multi-account pooling (`token: "T1,T2,T3"` in sessions.json; rotates on
   429/auth failures before anything streams). Bonus: the new gateway tests
   exposed and fixed a pre-existing bug where every error path returned
   500 'reply is not a function' instead of its real status.

## Git state

- Branch `main`. Identity: Aman Mittal (user's git config).
- Commits so far: core+specs, mimo+PoW, (next) longcat+kimi+docs.
- `research/` and `website/` are part of the repo; `website/node_modules` ignored.
