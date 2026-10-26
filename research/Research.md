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
| [qwen.md](providers/qwen.md) | chat.qwen.ai — chats/new + chat/completions SSE, WAF-sensitive body, JWT-in-cookie auth | code (4 repos) |
| [zai.md](providers/zai.md) | chat.z.ai — 2-layer HMAC `x-signature`, `edit_content` positional rewrites → holdbackRunes=24 | code |
| [deepseek.md](providers/deepseek.md) | chat.deepseek.com — device token, sha3 wasm PoW (vendored at `assets/deepseek-pow.wasm`), difficulty quirk | code + live PoW |
| [mimo.md](providers/mimo.md) | api.xiaomimimo.com — free-ai bootstrap (sha256 device id), forced `stream:true`, memory-system gate | code + live |
| [longcat.md](providers/longcat.md) | longcat.chat — oversea no-auth endpoint, 2-entry scaffold, 429-in-200-body, thinking-mode content runs | **live ✅ 2026-10-26** |
| [kimi.md](providers/kimi.md) | kimi.moonshot.cn (legacy REST) + www.kimi.com (Connect RPC), token-shape routing, camouflage traffic | code (audited fork) |
| [meta.md](providers/meta.md) | meta.ai — access token refresh, conversation flow | code (mir-ashiq) |
| [vibes.md](providers/vibes.md) | vibes.com — awaiting spec | code (mir-ashiq) |
| [discovery.md](providers/discovery.md) | grok (sso), gemini (batchexecute), copilot (device flow), chatgpt (backend-api), lmarena — evaluated, not yet implemented | code survey |
| [cn-unknowns.md](providers/cn-unknowns.md) | Tencent aistudio (Hy3/Hy4), Xiaomi MiMo (done), LongCat (done) — capture plans | live probes |

## Security notes (important)

- The **LLM-Red-Team** family of repos (original kimi-free-api lineage) was
  **purged from GitHub for malicious obfuscated code**. All references in these
  files point to audited clean forks (e.g. `xiaoY233/Kimi-Free-API`). Never copy
  code from the deleted originals; treat any unknown fork as untrusted until
  audited. `websession` vendors zero code from them — research files document
  wire formats only, and adapters are implemented from the documented formats.
- Sessions in `~/.websession/sessions.json` are live credentials. Never log
  them, never commit them (`.gitignore` already excludes the path), and prefer
  the `WEBSESSION_HOME` override in CI.

## Method (for future research agents)

1. Find reference implementations (GitHub search: `<provider> api`, `*-free-api`,
   `2api`, `reverse`). Prefer recently-verified forks with readable source.
2. Read the source raw from the pinned branch; extract endpoints, headers,
   bodies, SSE discriminators, and error shapes into `<id>.md` with a curl.
3. Live-probe only what is anonymous/safe; ask the user for logins otherwise.
4. Implement from the doc (never from memory), then write msw tests replaying
   the captured format.
