# Mistral chat (chat.mistral.ai) — reverse-engineered + live-verified wire spec

Verified live **2026-12-26** from a signed-in Brave profile (`--from-chrome 9222`):
model catalog, `POST /api/chat` body, length-prefixed JSON-Patch stream, and a
streamed completion (`call mistral -p "Reply with exactly one word: pong"` →
`pong`).

## 1. Auth & cookies

| Cookie | Notes |
|---|---|
| `csrftoken` | also copied into the `x-csrftoken` request header (some accounts use `csrf_token_*`) |
| `ory_session_*` | session cookie(s); `csrf_token_*` / `ory_session_*` identify a signed-in session |
| `cf_clearance`, `__cf_bm`, `_cfuvid`, `__cflb` | Cloudflare cookies captured from the browser jar — replay verbatim |

Full cookie jar only: capture with `aibridge login mistral --from-chrome [port]`
(the anti-bot cookies are httpOnly). Origin is `https://chat.mistral.ai`, work
UI at `/work`.

Session probe / validate:
```
GET https://chat.mistral.ai/api/trpc/version.current?batch=1&input=%7B%220%22%3A%7B%22json%22%3Anull%7D%7D
Cookie: <full chat.mistral.ai jar>
```
A 200 means the session is accepted by the tRPC edge.

## 2. Chat request

```
POST https://chat.mistral.ai/api/chat
Cookie: <full jar>
x-csrftoken: <csrftoken>
origin: https://chat.mistral.ai
referer: https://chat.mistral.ai/work
accept: */*
content-type: application/json
```

Body captured from the web app (`mode:"create"`, `productType:"work"`):

```json
{
  "content": [{ "type": "text", "text": "<flattened prompt>" }],
  "mode": "create",
  "productType": "work",
  "model": "mistral-large-latest",
  "stableAnonymousIdentifier": "aibridge",
  "features": [],
  "incognito": true,
  "files": [],
  "clientPromptData": { "currentDate": "2026-12-26", "userTimezone": "UTC" },
  "disabledFeatures": []
}
```

Models exposed (captured from the Work app picker):

```
mistral-large-latest, mistral-medium-latest, mistral-small-latest,
mistral-mini-5-0-2, magistral-medium-latest, magistral-small-latest,
codestral-latest, devstral-medium-latest
```

## 3. Response framing — length-prefixed JSON lines

Not SSE. The body is newline-delimited `<decimal-length>:<json>` lines, e.g.
`123:{"json":{...}}`; `8:null` ends the stream. Parse by splitting on `\n`,
splitting each line at the first `:` and `JSON.parse`ing the tail.

Frame shapes:

- `{ "json": { "type": "bootstrap", ... } }` — chat bootstrap (ignored).
- `{ "json": { "patches": [ ... ] } }` — JSON-Patch operations over the
  assistant message state.
- `{ "category": "rate_limit", ... }` — surface as HTTP 429.
- `{ "error": ... }` — stream error.
- top-level `generationStatus`: `"success"` ends the generation, `"error"`
  fails it.

Patch operations observed in live captures:

| op | path | value | effect |
|---|---|---|---|
| `replace` | `/` | object | reset message state |
| `replace` / `add` | `/contentChunks` | array of `{text, _context:{type}}` | snapshot of all chunks |
| `add` / `replace` | `/contentChunks/<n>` | `{text, _context:{type}}` | one chunk added |
| `append` | `/contentChunks/<n>/text` | string | stream text delta |
| `replace` | `/contentChunks/<n>/text` | string | rewritten snapshot (emit only appended suffix) |
| `add` / `replace` | `/contentChunks/<n>/_context/type` | `"reasoning"` / `"content"` | channel switch |
| `replace` | `/content` | string | full content snapshot |
| `append` | `/content` | string | content delta |
| `replace` / `add` | `/generationStatus` | `"success"` / `"error"` | terminal |

Chunks with `_context.type === "reasoning"` map to the reasoning channel; all
others map to content. Emit only `next.slice(prev.length)` when a snapshot grows,
and ignore lagging snapshots.

## 4. Transport — Cloudflare vs Node fetch

Plain Node/undici fetch gets **HTTP 403 HTML** ("Just a moment…", Cloudflare
managed challenge) even with a valid full cookie jar. The adapter tries normal
`http()` first (works where the edge does not challenge) and transparently
falls back to a headless Chromium BrowserContext with the captured cookies
injected (`src/core/browser-http.ts`). Live-verified through that fallback.

## 5. Live verification

```powershell
node dist/cli.js login mistral --from-chrome 9222
node dist/cli.js call mistral -p "Reply with exactly one word: pong"   # → pong
```

## Reference notes

No complete open-source Mistral web adapter matched this exact wire; this spec
was captured directly from the Brave network tab + live probe. Tests replay
captured frame shapes offline in `tests/mistral.test.ts`.
