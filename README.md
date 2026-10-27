# websession

**Turn AI chat websites into OpenAI-compatible local APIs.**

`websession` logs you into popular AI chat sites through your own browser,
captures the session, and exposes it as a local OpenAI-compatible endpoint —
so every tool that speaks the OpenAI API (and every coding agent) can use the
free web tiers of Qwen, Z.ai GLM, DeepSeek, Xiaomi MiMo, LongCat and Kimi.

```bash
# 1) capture a session (opens a browser, you log in, we take it from there)
npx websession login qwen

# 2) one-shot chat from the terminal
npx websession call qwen -p "Explain quaternions in one paragraph"

# 3) or serve the OpenAI-compatible gateway
npx websession serve --port 8787
```

```bash
curl http://localhost:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "zai/glm-4.7",
    "stream": true,
    "messages": [{ "role": "user", "content": "hi" }]
  }'
```

## Why

- Most AI web chats are free; their APIs are not.
- Claude Code, aider, Continue, OpenAI SDKs — they all speak OpenAI.
- Sessions expire: `websession` notices and re-runs login capture for you.

## Providers

| provider | models (examples) | login |
|---|---|---|
| **longcat** (longcat.chat) | longcat-chat, longcat-thinking | **none** (anonymous, live-verified) |
| **mimo** (aistudio.xiaomimimo.com) | mimo-v2.5-pro, mimo-v2.5 | browser (AI Studio cookies; send one web chat first) |
| **zai** (chat.z.ai) | glm-4.7 (guest), GLM-5.x on login | optional (guest token works) |
| **deepseek** (chat.deepseek.com) | deepseek-chat, deepseek-reasoner | browser (~24 h token) + wasm PoW |
| **qwen** (chat.qwen.ai) | qwen3.8-max, qwen3.7-plus, … | browser (localStorage JWT) |
| **kimi** (kimi.com) — *beta* | kimi, kimi-search, kimi-research, kimi-k2-thinking | browser (refresh_token / kimi-auth) |
| meta, vibes, grok, gemini, copilot, chatgpt, lmarena, tencent | — | roadmap (see `research/`) |

Model names resolve flexibly: `zai/glm-4.7`, bare `qwen`, or any unique model
string. `GET /v1/models` lists everything with provider prefixes.

## How it works

1. **Capture** — `websession login <provider>` opens the real website in
   Playwright; you log in normally; the provider adapter polls `isLoggedIn()`
   and extracts cookies/tokens (`capture()`) from the browser context.
   Anonymous providers skip the browser entirely and mint device tokens
   (`captureNoBrowser()`). httpOnly cookies are merged from the browser jar
   after capture, so sessions that hide tokens behind `HttpOnly` work too.
2. **Store** — the session lands in `~/.websession/sessions.json` (override with
   `WEBSESSION_HOME`). Treat it like a secrets file — it contains live tokens.
3. **Serve** — the gateway maps OpenAI requests onto each provider's private web
   protocol: PoW headers for DeepSeek, two-layer request signing for Z.ai,
   httpOnly-cookie sessions for MiMo's AI Studio, display-scaffold bodies for
   LongCat — all reverse-engineered and documented in [`research/`](research/Research.md).
4. **Re-auth** — a dead session raises a typed error; the CLI re-runs capture
   instead of failing your request.

## Programmatic use

```ts
import { interactiveLogin, chatStream, providers } from "websession";

await interactiveLogin("qwen");            // opens the browser once
for await (const chunk of chatStream("qwen", [{ role: "user", content: "hi" }])) {
  process.stdout.write(chunk.content ?? "");
}
```

Or host the gateway inside your own fastify app:

```ts
import { createGateway } from "websession/gateway";

const app = await createGateway({ port: 8787 });
```

## CLI

```
websession login [provider]   # capture a session (browser or anonymous)
websession list               # providers + status
websession status             # saved sessions + validity probes
websession models [provider]  # model catalog
websession serve [--port 8787]
websession call <target> -p "prompt"
websession logout [provider]
websession doctor             # environment/dependency checks
```

## Fair use

`websession` drives the same endpoints your browser uses, with your own
account, at human pace. Providers rate-limit aggressively (LongCat especially);
serialized requests are fine, scraping farms are not. Session files are
secrets — never commit them. If you want a production-grade API, buy the
official one; this project exists for personal interoperability.

## Development

```bash
npm test            # 53 offline tests (msw replays captured wire formats)
npx tsc --noEmit    # typecheck
npm run build       # tsup → dist/ (ESM + types)
```

Agent/contributor context lives in [AGENTS.md](AGENTS.md); the reverse-engineered
wire protocol per provider is documented in
[research/Research.md](research/Research.md). MIT licensed.
