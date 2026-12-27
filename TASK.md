# TASK.md — ARCHITECTURE.md implementation tracker

> Source of truth: `ARCHITECTURE.md` (1194 lines).
> Living tracker — update as work progresses. Legend: `[ ]` todo · `[~]` in progress · `[x]` done.

Today: 2026-12-27. Package name: `aibridge` (`https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge`, default branch `master`).

---

## 0. Strategy decisions
- [x] Keep the npm single-package build; implement "logical packages" as bounded `src/<module>/`
  directories with their own `index.ts`. Physically splitting into a pnpm monorepo would break the
  147 existing tests, the tsup/dts build and the working adapters for no functional gain. Documented in README.
- [x] Product, package, CLI, daemon, and wire extensions standardized on **`aibridge`**
      (`x_aibridge`, `x-aibridge-token`, `AIBRIDGE_HOME`, `AIBRIDGE_KEY`,
      `AIBRIDGE_BROWSER_EXECUTABLE`, port `8787`).
- [x] `legacyToAdapter()` wraps all existing `ProviderDefinition` adapters into `ProviderAdapter`.
- [x] Primary integration point is `createDaemon()`; TUI + web dashboard are thin clients of the control API.
- [x] Live testing uses anonymous longcat only (no authenticated live calls without user permission).

---

## Phase 1 — Foundation: types, config, errors, observability
- [x] Read ARCHITECTURE.md end-to-end + map current codebase
- [x] Architecture types (`src/core/architecture-types.ts`)
- [x] Typed error model (`src/observability/errors.ts`) + HTTP status + recovery action
- [x] Structured logger + request IDs + metrics registry (`src/observability/`)
- [x] Zod config + dependency-free YAML subset + hot reload (`src/config/`)
- [x] Tests: `tests/config.test.ts`, `tests/errors.test.ts`

## Phase 2 — Core pipeline & stream translator
- [x] Normalizer with legacy `functions`/`function_call` + multimodal parts
- [x] Adapter bridge + capability inference + `ProviderEvent` decoder
- [x] Stream translator: role/content/reasoning/tool_calls/usage/finish + keep-alive
- [x] Pipeline `handleChat()` per §5 appendix
- [x] Tests: `tests/pipeline.test.ts`

## Phase 3 — Tool-call emulation (§6)
- [x] Profiles `xml-json` / `fenced-json` / `compact`
- [x] Prompt renderer: tiered schemas, `describe_tool`, `tool_choice`, history rewrite
- [x] Streaming parser state machine with hold-back + chunked args + fence tolerance
- [x] JSON repair + Ajv validation + coercion + fuzzy names + corrective retries
- [x] Tests: `tests/tools.test.ts`

## Phase 4 — Sessions v2 (§7)
- [x] Atomic state store, canonicalization + cumulative hashes
- [x] CONTINUE / FORK / NEW / REPLAY-TAIL matcher with replay seed
- [x] Retry/edit/revert, TTL + LRU, naming, bridge compaction
- [x] Tests: `tests/sessions.test.ts`

## Phase 5 — Media (§8)
- [x] Attachment service (data/http images, files, oversize text→virtual file, SHA-256 cache, vision policy)
- [x] Content-addressed blob store, unguessable `/files/:id`, LRU, `x_aibridge.files[]`
- [x] Tests: `tests/media.test.ts`

## Phase 6 — Auth & router (§11–12)
- [x] AES-256-GCM vault (optional keychain / env key / scrypt passphrase / warned 0600 key)
- [x] Auth manager state machine, silent refresh, keepalive, cookie rotation, degraded/challenged/reauth
- [x] Router: token bucket + semaphore, AIMD, circuit breaker, affinity, jitter, failover, aliases
- [x] Extension pairing-token `POST /capture`
- [x] Tests: `tests/auth.test.ts`, `tests/router.test.ts`

## Phase 7 — Control plane (§14)
- [x] Event bus + WebSocket `/events` with replay buffer
- [x] Full control REST API + daemon `createDaemon()`
- [x] CLI `serve`, `start` (`--no-ui`), `open`; TUI serve screen starts the daemon
- [x] TUI: `R` one-key re-auth, dashboard URL in header
- [x] Tests: `tests/control.test.ts`

## Phase 8 — Web dashboard & marketing site (§14.4)
- [x] Self-contained offline dashboard SPA at `/ui` (all 11 sections + WS live traffic + playground)
- [x] Redesigned docs page: architecture / tools / control plane / configuration sections,
      updated CLI + gateway tables and wire examples; landing page dashboard callout
- [x] Website + main build both pass; browser loaded dashboard with zero console errors
- [x] Browser fix: SSE error chunks now render in the playground output
- [~] Live longcat success in browser — blocked by upstream IP rate limit (see Phase 11)

## Phase 9 — Orchestrator (§13)
- [x] L1 in router; L3 `swarm/auto` planner→workers→synthesizer with gate + budgets
- [x] L2 `swarm/hedge` speculative requests with loser cancellation
- [x] Tests: `tests/orchestrator.test.ts` (4)

## Phase 10 — Testing & conformance (§18)
- [x] Conformance harness: scripted agent loop, fixture scrubber, capability matrix
- [x] Chaos tests: mid-stream 429, truncated stream, SSE error serialization
- [x] Full suite green: `npx tsc --noEmit` + `npm test` → **211 tests / 28 files**, `npm run build`

## Phase 11 — Live browser smoke with longcat
- [x] Built + started daemon on :8799 with isolated `AIBRIDGE_HOME`; `/health`, `/v1/models`
      (longcat-chat + longcat-thinking), control API and `/ui` all verified
- [x] Browser: dashboard loads with zero console errors; navigation, playground wiring,
      and live SSE error rendering verified
- [!] Browser: successful streamed longcat answer — **blocked by the provider**: this IP
      returns HTTP 200 + `{"code":429,"message":"操作太快啦，请稍后再试～"}` on every live
      attempt, including after 3–5 minute cooldowns and a fresh daemon. Per AGENTS.md this is
      the documented LongCat IP-level limit; no evasion was attempted. What *was* verified live:
      model listing, request acceptance, typed `RATE_LIMITED` error propagation, SSE error chunk,
      dashboard rendering of that error, router AIMD cooldown, and all 6 offline longcat wire tests.
      Streaming/non-streaming success shapes are covered by `tests/control.test.ts` with a fake
      provider through the real daemon + pipeline.
- [x] Non-streaming + streaming OpenAI shapes verified end-to-end through the daemon
      (`tests/control.test.ts`: 200 JSON completion, SSE chunks, reasoning, usage, `[DONE]`).

## Phase 12 — Cleanup & docs
- [x] README.md + AGENTS.md updated (architecture map, new commands, dashboard, config)
- [x] Public API exports + `./control` subpath
- [x] Website README untouched (existing doc drift noted, not blocking)
- [x] Removed `.tmp-probe.cjs` scratch file
- [x] Final `tsc --noEmit` + `npm test` (211 / 28) + `npm run build` + website `npm run build`
- [x] Committed: "Implement aibridge architecture: core pipeline, tool
      emulation, sessions, media, control plane and dashboard" (see `git log`)

## Phase 13 — Full QA pass, live providers, consistency (2026-12-25)
- [x] Raw-CDP browser capture (`src/core/browser-capture.ts`): `--from-chrome` drives a
      throwaway tab through `provider.capture()`, gates on `isLoggedIn()` (10 s poll),
      merges the cookie jar, closes the tab; Brave executable paths in `chrome-cookies.ts`
- [x] Live `login --from-chrome 9222` on the user's real Brave profile: qwen, zai,
      deepseek, gemini, chatgpt captured; grok/kimi/mimo fail cleanly (not signed in)
- [x] Provider fixes: deepseek bare continuation frames (`{"v":"..."}`) — live chat OK
      stream + non-stream; qwen SPA version `0.3.74`, validate headers, WAF JSON/HTML
      surfaced (live chat blocked upstream by `FAIL_SYS_USER_VALIDATE`); zai models
      glm-5.4/5.3-flash/5.3, signed query + `x-device-id`, captcha error surfaced
      (live chat blocked by `FRONTEND_CAPTCHA_REQUIRED`); gemini live chat OK;
      longcat live OK; chatgpt validate live OK (chat blocked by Sentinel Turnstile)
- [x] Copilot marked beta; registry test updated for glm-5.4
- [x] CLI consistency: `doctor` prints resolved session home, `login --all` skips
      beta/anonymous, `list` wording, error hint cleanup, `start --no-ui` wired to
      `createDaemon({ noUi })` (hides `/ui`, API stays up)
- [x] Control API: `POST /api/accounts` 404 for unknown providers, derives origin
      from `loginUrl`, anonymous providers mint via `captureNoBrowser()`; dashboard
      live traffic panel, connect snippets use real origin/key, new-key propagation,
      favicon
- [x] Dashboard tested end-to-end in Brave (all 11 tabs, account add/delete, playground
      non-stream + stream, key generation, logs, traffic, WS events, zero console errors)
- [x] Gateway live tested through daemon: keyless + key enforcement (401/200),
      non-stream + SSE stream, sessions/metrics/logs/WS events populate
- [x] Website: provider counts/tiers (4 live + 6 beta + 6 roadmap), glm-5.4 examples,
      docs copy buttons hydrated (`client:load`), assistant history fix (newest turn
      included), live assistant reply through local gateway, all pages verified in Brave
- [x] Tests: +10 regression tests → **221 tests / 29 files** (browser-capture fake CDP,
      chrome-cookies Brave paths, qwen WAF/validate envelope, deepseek bare delta,
      control accounts origin/anonymous/404 + headless noUi + session export GET)
- [x] Docs reconciled: README provider table/commands/counts, AGENTS status/gotchas,
      TESTING counts + `--from-chrome`, ARCHITECTURE implementation note, REPORT.md
- [x] Final `tsc --noEmit` + `npm test` (221/29) + `npm run build` + website
      `npm run check` + `npm run build`

## Phase 14 — Provider expansion, removals, docs & screenshots (2026-12-26)
- [x] Removed `vibes` and `lmarena` from the registry, providers, research, website
      (logos, tables, field, assistant prompt) and TUI brand table; deleted `.tmp-*` scratch files
- [x] Implemented + registered `claude` (claude.ai cookie jar, org discovery, temp
      conversation Anthropic SSE; live chat verified 2026-12-25) — 9 tests
- [x] Implemented + registered `tencent` (aistudio.tencent.ai via `api.hy.tencent.ai`,
      httpOnly `hunyuan_token`, generate/id → chat SSE → delete; live verified 2026-12-26) — 8 tests
- [x] Implemented + registered `mistral` (chat.mistral.ai `/api/chat`, `<len>:<json>`
      JSON-Patch frames; live verified 2026-12-26) — 18 tests
- [x] Implemented + registered `perplexity` (next-auth jar, schematized `perplexity_ask`
      workflow, answer-source pinning, citations, error mapping) — 26 tests; live capture
      pending (test Brave profile signed out)
- [x] Shared `src/core/browser-http.ts` headless-Chromium BrowserContext fetch fallback
      for Cloudflare-challenged providers (mistral/perplexity, injectable transports)
- [x] Rewrote `mimo` to the live `mimo.mi.com/studio` `react/chat` protocol — live verified
      (thinking on/off) — 12 tests
- [x] Fixed `grok` session probe for live `{status, session:{userId}}` shape + `x-userid`
      cookie fallback — live verified — 12 tests
- [x] `kimi` `loginUrl` fixed to `https://www.kimi.ai/` — live verified 2026-12-26
- [x] Tier flags aligned: live = deepseek, longcat, gemini, mimo, kimi, grok, claude,
      tencent, mistral; beta = qwen (WAF-blocked), zai (captcha-blocked), chatgpt
      (Turnstile-blocked), perplexity (live pending), copilot (marked experimental);
      roadmap = meta (confirmed server-validated DGW frames, HTTP GraphQL chat removed)
- [x] Docs: `research/providers/{mistral,tencent}.md` added; `claude`, `perplexity`,
      `meta` status notes; `research/Research.md`, `README.md`, `AGENTS.md`, `TESTING.md`,
      `REPORT.md`, `TASK.md` reconciled (15 providers, 101 models, 9 live / 5 beta / 1 roadmap)
- [x] Website: provider table/field/tiers (9/5/1), home stats 101/15/9, docs model count,
      assistant upstream prompt, `mistral.svg` logo; `npm run check` + build green
- [x] Screenshots refreshed in `docs/images/` (TUI dashboard, web dashboard, website)
- [x] Final `tsc --noEmit` + `npm test` (286/33) + `npm run build` + website check/build;
      stray worktrees removed; committed on `master`

## Phase 15 — Meta AI live browser-driven adapter (2026-12-27)
- [x] Live capture `login meta --from-chrome 9222`: 5 `.meta.ai` cookies (`ecto_1_sess`
      httpOnly + `datr`, `wd`, `dpr`, `rd_challenge`), validate OK
- [x] Implemented `src/providers/meta.ts`: drives www.meta.ai in headless Chromium
      (lazy Playwright + `findChromiumExecutable()`, injected `.meta.ai` jar, composer
      `[contenteditable="true"][role="textbox"]`, `Send`, assistant state/prose/reasoning
      extraction, append-only delta folding); injectable transport `setMetaBrowserTransport`
- [x] Mode menu: `thinking:false` → Instant, `true` → Thinking, unset → site default;
      persisted account mode restored from the home composer (`98081c3f…`), cleanup
      waits for the persisted GraphQL response
- [x] History cleanup: wait for sidebar `conversation-item` link, `More options → Delete →
      Delete`, await delete GraphQL response (`ad35bda8…`) before closing; server list
      can lag a few seconds
- [x] Live verification: default `pong`; Instant `pong` with 0 reasoning; Thinking
      streamed live reasoning (~1,105 chars) + clean two-paragraph answer (~321 chars;
      earlier prompt 24 reasoning chunks + 9 content chunks); hidden empty `.prose`
      placeholder filtered (fixes duplicated answer prefix); no leftover temporary
      conversations; account mode restored to Thinking
- [x] `tests/meta.test.ts`: 19 offline tests (fake DOM incl. empty-prose regression +
      fake transport) → **305 tests / 34 files**; cleaned leaked test conversations from
      Meta history
- [x] Docs: `research/providers/meta.md` live findings, `research/Research.md`, `README.md`,
      `AGENTS.md`, `TESTING.md` §1.3c manual Meta smoke guide, `REPORT.md`, `TASK.md`
- [x] Website: meta moved to live in ProviderTable / ProviderField / providers.astro /
      index.astro / assistant prompt; tiers 10 live / 5 beta / 0 roadmap; stats 101/15/10/10
- [x] Final `tsc --noEmit` + `npm test` (305/34) + `npm run build` + website check/build;
      scratch files removed; committed on `master`

## Phase 16 — OSS polish, bug fixes, Qwen/Z.ai re-check & Cobalt redesign (2026-12-27)
- [x] Playwright-free login UX (`findChromiumExecutable` across Chrome/Brave/Edge/Chromium/Vivaldi
      + `AIBRIDGE_BROWSER_EXECUTABLE`, persistent per-provider profiles, friendly errors),
      `cli` fixes (`resolveTarget`, `--thinking`/`--no-reasoning`, CDP auto-detect, `doctor`,
      port `8787`), atomic `session-store`, `import.meta.url` DeepSeek WASM resolution, gateway
      abort propagation + Pages CORS, `src/control/index.ts` wired into `exports["./control"]`
- [x] Repo-wide `aibridge` branding cleanup (`x_aibridge`, `x-aibridge-token`, `ab-local-`,
      `[aibridge]`, `AIBRIDGE_HOME`/`AIBRIDGE_KEY`/`AIBRIDGE_PASSPHRASE`, `master`, GitHub URLs)
      plus control-plane, vault, dashboard, tool-repair, router, and TUI bug fixes
- [x] Provider + `adapter-bridge` bug fixes (`auth.token` round-trip, `tencent`/`mistral`/`meta`
      capabilities, `thinking: false`, `longcat` retry re-fetch, `chatgpt` error/PUA/WS fixes,
      `meta` missing-browser error, `perplexity` validate CF fallback, `kimi` signal/finally/status,
      `deepseek`/`gemini`/`grok`/`claude`/`mistral`/`copilot`/`registry` fixes)
- [x] Qwen & Z.ai live re-verification on Brave 159: kept `beta: true` with opt-in ethical
      browser UI transports (`qwen-chat-fe/0.3.74` ~15m TTL, `prod-fe-1.2.115` ~1h TTL)
- [x] Website redesigned with Hallmark **Cobalt** theme (`astro check` 0 errors/warnings/hints,
      `astro build` green, static `sloplint` 0 FAIL / 0 REFLEX)
- [x] Added `CONTRIBUTING.md`, `SECURITY.md`, `.github/workflows/ci.yml`; removed stray root
      `website-home.png` and `website-providers.png`
- [x] Final verification: `npx tsc --noEmit` exit 0, `npm test` **356 passed / 36 files**,
      `npm run build` exit 0, `npm pack --dry-run` (`aibridge@0.1.0`, 44 files, 447.7 kB /
      1.8 MB unpacked); all 10 live providers re-verified `pong` + `chatgpt` validate OK

---

## Progress log
- 2026-11-19 — Created tracker after reading ARCHITECTURE.md and mapping the codebase.
- 2026-11-19 — Phases 1–10 implemented; 211 tests green; daemon + dashboard verified in browser.
- 2026-11-19 — Live longcat calls hit the documented IP-level 429. Error propagation verified;
  final success retry pending cooldown.
- 2026-11-19 — Final verification: 211 tests / 28 files green, typecheck + both builds clean,
  dashboard verified in browser with zero console errors, docs + README + AGENTS + TASK updated.
- 2026-12-25 — Phase 13 full QA pass: live Brave `--from-chrome` captures and calls,
  provider + control + dashboard + website fixes, 221 tests / 29 files green, REPORT.md written.
- 2026-12-26 — Phase 14: claude/tencent/mistral/perplexity adapters, browser-http
  fallback, mimo/grok/kimi live fixes, vibes/lmarena removed, 286 tests / 33 files green,
  docs + website + screenshots refreshed, committed on `master`.
- 2026-12-27 — Phase 15: Meta AI promoted to live browser-driven adapter (headless
  Chromium, Thinking/Instant modes, temp-conversation cleanup + mode restore), 19 tests
  added, 305 tests / 34 files green, docs + website updated to 10 live / 5 beta / 0 roadmap.
- 2026-12-27 — Phase 16: OSS polish, Playwright-free login UX, branding cleanup, provider/control/TUI
  bug fixes, Qwen/Z.ai live re-check (kept beta), Cobalt website redesign, CI/OSS docs;
  356 tests / 36 files green, `npm pack --dry-run` 44 files / 447.7 kB, all 10 live providers
  re-verified `pong`.
