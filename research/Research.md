# Research index — reverse-engineered wire protocols

Every adapter in `src/providers/` is implemented **strictly from the matching
research file below**. The research files contain exact URLs, headers, body
shapes, SSE schemas, error shapes, rate limits, and working curl commands.
When an upstream changes, update the research file first, then the adapter.

Provenance conventions used across all files:
- **code-verified** = read from reference repo source on the pinned branch.
- **live-verified ✅** = probed against the real endpoint (plain/anonymous
  requests only; authenticated probes are run by the user on request).

| file | provider / topic | verification |
|---|---|---|
| [qwen.md](providers/qwen.md) | chat.qwen.ai — chats/new + chat/completions SSE, JWT (~15 min TTL); re-verified 2026-12-27: Aliyun Baxia slider blocks HTTP/headless/real Brave; opt-in browser transport | code (4 repos) + live 2026-12-27 |
| [zai.md](providers/zai.md) | chat.z.ai — 2-layer HMAC `x-signature`, `prod-fe-1.2.115`, JWT (~1 h TTL); re-verified 2026-12-27: `FRONTEND_CAPTCHA_REQUIRED` / interactive Aliyun puzzle; opt-in browser transport | code + live 2026-12-27 |
| [deepseek.md](providers/deepseek.md) | chat.deepseek.com — device token, sha3 wasm PoW (vendored at `assets/deepseek-pow.wasm`), difficulty quirk | code + live chat 2026-12-27 |
| [mimo.md](providers/mimo.md) | mimo.mi.com AI Studio web session — `mimo-mi-st_*` cookies, `react/chat` SSE (api.xiaomimimo.com free-ai v1 is dead) | code + live chat 2026-12-27 |
| [longcat.md](providers/longcat.md) | longcat.chat — oversea no-auth endpoint, 2-entry scaffold, 429-in-200-body, thinking-mode content runs | **live ✅ 2026-12-27** |
| [kimi.md](providers/kimi.md) | kimi.ai — legacy `refresh_token` REST + www.kimi.com Connect RPC `kimi-auth` JWT, token-shape routing | code (audited fork) + live chat 2026-12-27 |
| [grok.md](providers/grok.md) | grok.com — `sso` jar + `/api/auth/session` (uid in `session.userId`), `mgw` WSS gateway event pump | code + live chat 2026-12-27 |
| [gemini.md](providers/gemini.md) | gemini.google.com — batchexecute/StreamGenerate `N = payload+2` framing, rotating `__Secure-1PSIDTS` session | code + live chat 2026-12-27 |
| [chatgpt.md](providers/chatgpt.md) | chatgpt.com — session + `cf_clearance`, Sentinel Turnstile blocks plain HTTP chat | code + live validate 2026-12-27 |
| [copilot.md](providers/copilot.md) | api.githubcopilot.com — GitHub OAuth device flow → short-lived Copilot token (experimental: only device-flow start verified live) | code + live start |
| [claude.md](providers/claude.md) | claude.ai — full cookie jar, `/api/organizations`, temp conversation `/completion` Anthropic SSE | code + **live chat 2026-12-27** |
| [mistral.md](providers/mistral.md) | chat.mistral.ai — cookie jar + `csrftoken`, `<len>:<json>` line frames + JSON-Patch over `/api/chat`, Cloudflare falls back to browser context | **live chat 2026-12-27** |
| [tencent.md](providers/tencent.md) | aistudio.tencent.ai — httpOnly `hunyuan_token`, `api.hy.tencent.ai` generate/id → chat SSE → delete | **live chat 2026-12-27** |
| [perplexity.md](providers/perplexity.md) | perplexity.ai — next-auth cookies, `/rest/sse/perplexity_ask` schematized workflow + answer blocks (adapter implemented; live session pending) | code (5 repos) |
| [meta.md](providers/meta.md) | meta.ai — DGW WS frames server-validated; adapter drives the real web app in headless Chromium with captured `.meta.ai` cookies, streaming Thinking/Instant, temp-conversation cleanup + mode restore | **live chat 2026-12-27** |
| [copilot-web.md](providers/copilot-web.md) | copilot.com consumer chat — WS + Sec-MS-GEC + hashcash/arithmetic PoW (research only) | code survey |
| [discovery.md](providers/discovery.md) | landscape survey: reference repos, login options, ranked candidates | code survey |
| [cn-unknowns.md](providers/cn-unknowns.md) | historical capture plans: Tencent AI Studio, Xiaomi MiMo, LongCat (superseded by live specs) | live probes |

Removed from the roadmap on 2026-12-26: `vibes` (media-generation product, no
Google login) and `lmarena` (needs a browser-minted reCAPTCHA v3 per request).

## Security notes (important)

- The **LLM-Red-Team** family of repos (original kimi-free-api lineage) was
  **purged from GitHub for malicious obfuscated code**. All references in these
  files point to audited clean forks (e.g. `xiaoY233/Kimi-Free-API`). Never copy
  code from the deleted originals; treat any unknown fork as untrusted until
  audited. `aibridge` vendors zero code from them — research files document
  wire formats only, and adapters are implemented from the documented formats.
- Sessions in `~/.aibridge/sessions.json` are live credentials. Never log
  them, never commit them (`.gitignore` already excludes the path), and prefer
  the `AIBRIDGE_HOME` override in CI.

## Method (for future research agents)

1. Find reference implementations (GitHub search: `<provider> api`, `*-free-api`,
   `2api`, `reverse`). Prefer recently-verified forks with readable source.
2. Read the source raw from the pinned branch; extract endpoints, headers,
   bodies, SSE discriminators, and error shapes into `<id>.md` with a curl.
3. Live-probe only what is anonymous/safe; ask the user for logins otherwise.
4. Implement from the doc (never from memory), then write msw tests replaying
   the captured format.
