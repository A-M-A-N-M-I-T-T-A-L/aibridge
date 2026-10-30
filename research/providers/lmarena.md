# LMArena (lmarena.ai) — reverse-engineered spec

Primary sources (web-verified 2026-10-29 in this session):

- **xtekky/gpt4free** LMArena provider (`g4f/Provider/needs_auth/LMArena.py`)
  — the endpoint rename `api/stream/create-evaluation` → `nextjs-api/stream/create-evaluation`
  (issue #3157, 2025-09).
- **ehdwn1/LMArena-Api** (browser userscript + FastAPI proxy, DeepWiki-documented
  request processing) — payload shapes + SSE chunk shapes + Turnstile handling.
- **CloudWaddie/LMArenaBridge** (FastAPI) — the *client-side generated ids* for a
  brand-new conversation; token/401 handling; model-name ↔ UUID mapping from a
  bundled models file.
- **Shuairen51/LMArena** (FastAPI + userscript) — battle/direct_chat mode split,
  session-pool per model, Tavern mode.

## 1. Login / does it offer Google?

Yes — lmarena.ai has "Continue with Google" on its sign-up page
(`/nextjs-api/sign-up`; OpenUserJS LMArena_Auto_Refresh lists the Next.js
server-action id for sign-up). Sign-up is NOT required for anonymous battles,
but the anonymous flow still needs the fresh `arena-auth-prod-v1` cookie and
Turnstile tokens. For aibridge the cookie capture from a real browser session
(login --chrome) is the whole auth story.

Auth token observed in the wild: a long base64 JWT-ish blob (3–4 KB), used as a
plain header on the arena API. Repos round-robin these tokens and **drop them
on 401** ("Invalid or expired token — LMArena API ⇒ remove from pool") — treat
401 here as session expiry, re-login.

## 2. Endpoints (2026 state)

| call | URL | notes |
|---|---|---|
| POST streaming turn | `https://lmarena.ai/nextjs-api/stream/create-evaluation` | (older builds used `/api/stream/create-evaluation`; auto-detect: try nextjs-api, fall back to api) |
| sign-up (server action) | `https://lmarena.ai/nextjs-api/sign-up` | Next.js action id `40b0280bb60c443da043f8c177fb444d955700cdef` — moving target |
| model catalog | embedded in the Next.js page bundle — no stable public JSON endpoint found | scrape at login; some repos bundle a static models.json (299 entries) |

## 3. The create-evaluation payload (direct chat mode)

Content-Type: `text/plain;charset=UTF-8`. **Client-generated UUIDv7-shaped ids**
(every repo generates session/user/model message ids locally — `019b…` style):

```jsonc
{
  "id": "<uuid7 session id>",            // NEW conversation per request group
  "mode": "direct",                      // or "battle" (unsuitable for API use)
  "modelAId": "<model uuid from catalog>",
  "userMessageId": "<uuid7>",
  "modelAMessageId": "<uuid7>",
  "userMessage": {
    "content": "Hi",
    "experimental_attachments": [],
    "metadata": {}
  },
  "modality": "chat"
}
```

A fresh conversation per turn works (that's what bridges do); BYO
multi-turn requires replaying conversation ids — v1 folds history into one
prompt like the other adapters.

## 4. Response stream — NOT `data:`-prefixed SSE

The body is a plain text stream of prefixed lines (Vercel AI data-stream
protocol):

```
a0:"delta text"          → text delta (a0 … a9 increments per run)
ad:{"finishReason":"stop"}   → turn end (ad = finish)
af:{"image_url": …}      → image model output (markdown as text)
ae:{"…error…"}           → error payload
```

Parse each line by the two-char marker before the `:`; JSON-unescape the `a`
values. `[DONE]` is not guaranteed — end on `ad`/EOF.

## 5. Gotchas

- **401 handling**: expired token ⇒ the repos REMOVE the token and 503 out.
  For aibridge: 401 ⇒ AuthExpiredError (re-login).
- **Cloudflare + Turnstile**: the cookie jar from a real browser carries the
  turnstile state; a Node-only session without it gets challenged. Same
  capture pattern as chatgpt/grok.
- **Rate limit / 503**: "Max retries exceeded" surfaces when all tokens fail —
  throttling is per-IP and per-token.
- **Models are UUIDs**: the web UI model names (`deepseek-v3-0324`,
  `gemini-2.5-pro`, …) map to opaque uuids found in the page bundle. Keep a
  static seed map + refresh it at login from the bundle (`meta.models`).

## 6. aibridge plan

- Login: browser capture of the cookie jar (+ scrape the model UUID map from
  the loaded page).
- validate: GET `https://lmarena.ai/nextjs-api/` … cheapest probe = fetch the
  main page and confirm the auth cookie is present + not challenged.
- chat: POST create-evaluation with generated uuid7 ids; parse the
  `a0/ad` line protocol; fold messages into one prompt.

## 7. Working curl (shape)

```bash
curl -N 'https://lmarena.ai/nextjs-api/stream/create-evaluation' \
  -H 'content-type: text/plain;charset=UTF-8' \
  -H 'cookie: arena-auth-prod-v1=<captured>' \
  --data '{"id":"019b…","mode":"direct","modelAId":"<uuid>","userMessageId":"019b…",
           "modelAMessageId":"019b…","userMessage":{"content":"hi",
           "experimental_attachments":[],"metadata":{}},"modality":"chat"}'
# ← lines: a0:"…deltas…" … ad:{"finishReason":"stop"}
```
