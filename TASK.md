# TASK.md — ARCHITECTURE.md implementation tracker

> Source of truth: `ARCHITECTURE.md` (the `webbridge` design, 1192 lines).
> Living tracker — update as work progresses. Legend: `[ ]` todo · `[~]` in progress · `[x]` done.

Today: 2026-11-19. Repo dir `websession_as_api`, package name stays `aibridge`.

---

## 0. Strategy decisions
- [x] Keep the npm single-package build; implement "logical packages" as bounded `src/<module>/`
  directories with their own `index.ts`. Physically splitting into a pnpm monorepo would break the
  147 existing tests, the tsup/dts build and the working adapters for no functional gain. Documented in README.
- [x] Published name stays `aibridge` (already renamed once). `webbridge` is the product working name;
      wire extensions use the doc's `x_webbridge` key. No second rename.
- [x] `legacyToAdapter()` wraps all 15 existing `ProviderDefinition` adapters into `ProviderAdapter`.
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
- [x] Content-addressed blob store, unguessable `/files/:id`, LRU, `x_webbridge.files[]`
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
- [x] Committed on `main`: "Implement webbridge architecture: core pipeline, tool
      emulation, sessions, media, control plane and dashboard" (see `git log -1`)

---

## Progress log
- 2026-11-19 — Created tracker after reading ARCHITECTURE.md and mapping the codebase.
- 2026-11-19 — Phases 1–10 implemented; 211 tests green; daemon + dashboard verified in browser.
- 2026-11-19 — Live longcat calls hit the documented IP-level 429. Error propagation verified;
  final success retry pending cooldown.
- 2026-11-19 — Final verification: 211 tests / 28 files green, typecheck + both builds clean,
  dashboard verified in browser with zero console errors, docs + README + AGENTS + TASK updated.
