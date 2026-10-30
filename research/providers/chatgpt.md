# ChatGPT web (chatgpt.com) — reverse-engineered spec

Primary source: **aurora-develop/aurora** (Go, MIT, 2587★, tree `cbfbabc`
fetched 2026-10-28; discovery table says pushed 2026-09-20 — freshest of the
ChatGPT repos). Secondary: **aurorax-neo/chat2api** (Go, master @ 2026-07-21)
and **lanqian528/chat2api** (Python, 2025-05-17 — **stale**, used only to
understand the *legacy* conversation format). Live anonymous probe:
`https://auth.openai.com/log-in` fetched 2026-10-28 ✅.

License note: aurora is MIT — facts may be reimplemented freely without the
GPL-family constraints that bind grok/broken forks. lanqian/chat2api is MIT
too, but it is a year behind the wire protocol; do not copy its endpoint
set.

**One-sentence verdict.** The protocol is fully mapped and reimplemented in
aurora, but it is the most *defended* web-chat surface in this project: TLS
fingerprinting (bogdanfinn/tls-client) + Cloudflare cookies + a 3-phase
sentinel/PoW/Turnstile gauntlet + geo-fragile anonymous pool + mid-stream
handoff to a WebSocket. Feasible for a logged-in session captured by a real
browser (websession's model), **hard-fail without a browser-born
`cf_clearance`**. WebAI2API already proves the browser-login → HTTP-calls
hybrid works for ChatGPT [(verified-with-repo: foxhui/WebAI2API adapter list, discovery.md)].

---

## 1. Login / does it offer Google?

**Yes — Google, Apple, Microsoft, and phone** on `https://auth.openai.com/log-in`
[live-verified 2026-10-28, anonymous fetch returned: `Continue with Google /
Continue with Apple / Continue with Microsoft / Continue with phone`].
This is OpenAI's own OIDC page (hosted on `auth.openai.com`), not ChatGPT's
Next-auth surface, so websession's generic "does the login page offer
Google?" checkbox applies simply: Playwright-extract an access token from the
logged-in `chatgpt.com` session.

## 2. Auth data model — three account classes

`internal/accounts/account.go` defines exactly three types [verified-with-repo]:

| class | what it is | token | can do | common gotcha |
|---|---|---|---|---|
| `TypeNoAuth` ("noauth") | anonymous device UUID, no login | a UUIDv4 as `Token` | chat + responses only | routed to the **"mini pool"**; WSS 401; files/TTS/Turnstile-heavy flows unavailable |
| `TypeFree` ("free") | logged-in free account | `access_token` (JWT) + optional `refresh_token` / `session_token` | everything, rate-limited | session token is **one-time rotating** (§3) |
| `TypePUID` ("puid") | paid/PRO account | access_token + **`_puid` cookie** | everything, higher limits | `Chatgpt-Account-Id` header for team workspaces |

Capability gate is centralized in `internal/accounts/capabilities.go`:
`CapToolCalling / CapImage* / CapTTS / CapTranscribe / CapFileUpload /
CapWebSocket` all `RequiresLogin: true`; `CapChat`/`CapResponses` are open to
noauth. Reimplement this table verbatim — "when policy changes, only this
file's constants change" (repo comment).

## 3. Token acquisition (browser-capturable paths)

### 3.1 Session-token → access-token (the websession path)

- Cookie: `__Secure-next-auth.session-token` (chunked ⇒ also
  `__Secure-next-auth.session-token.0` — `hasUsableCookies` in
  `internal/chatgpt/cookie_bootstrap.go` accepts either).
- `GET https://chatgpt.com/api/auth/session` with that cookie returns
  `{user:{id,name,email,image,...}, expires, accessToken, authProvider}`
  [verified-with-repo: API.md `/auth/session` section].
- **Critical gotcha [verified-with-repo: internal/bootstrap/bootstrap.go
  `exchangeSessionToken`]**: the session token is **consumed/rotated on every
  successful exchange** ("OpenAI 会话令牌为一次性轮换"). The fetch must use a
  plain (non-fingerprinted) client — if Cloudflare blocks the response the
  rotation has *already happened upstream* and any retry gets an empty
  anonymous session. Persist the rotated token (aurora rewrites
  `session_tokens.txt` atomically, Windows-style remove+rename). websession
  must store the rotated session token back into `sessions.json` after each
  refresh or the captured login dies after one refresh.

### 3.2 refresh_token grant (mobile client identity)

`POST https://auth.openai.com/oauth/token` [verified-with-repo: API.md `/auth/refresh`]

```json
{
  "redirect_uri": "com.openai.chat://auth.openai.com/ios/com.openai.chat/callback",
  "grant_type": "refresh_token",
  "client_id": "pdlLIX2Y72MIl2rhLhTE9VV9bN905kBh",
  "refresh_token": "<refresh_token>"
}
```
→ `access_token` (+ rotates the refresh token). This is the *iOS app* client
identity, not the web — useful for non-browser long-lived operation but it is
a distinct capture surface from a Playwright web login.

### 3.3 Access-token claims

`ChatGPTAccountID` is extracted from the access-token JWT — comment names
claim `https://api.openai.com/auth.chatgpt_account_id`
[verified-with-repo: internal/accounts/account.go field comment;
internal/accounts/jwt.go exists (2567 B), exact claim-parsing code not fully
reassembled — [unverified] beyond the name].

### 3.4 isLoggedIn / capture / validate (websession contract)

- `isLoggedIn(page, auth)`: page has a user avatar / `GET
  /api/auth/session` returns `user` non-null with `accessToken`.
- `capture(page, auth)`: `__Secure-next-auth.session-token(.0)` cookie +
  `accessToken` + optional `_puid` cookie + `oai-device-id` /
  `oai-session-id` (random UUIDs are fine and fresher than stealing the
  page's — aurora *deliberately* regenerates device/session UUIDs per
  process [verified-with-repo: internal/chatgpt/common.go `oaiDeviceID = uuid.NewString()`]).
  `_puid` cookie: sent as bare `Cookie: _puid=<puid>;` on some calls
  (`common.go getURLAttribution`, `headers.go` headers sets).
- `validate(auth)`: session probe `/api/auth/session` — **do NOT** probe with
  the chat/prepare stack (it is fully guarded by sentinel; §5). A second
  good probe is `GET /backend-api/models` (401/403 when token is dead /
  anonymous; §9).

## 4. Base URL, lanes, and the spoofed-target pattern

```go
// internal/chatgpt/common.go
BaseURL default = "https://chatgpt.com/backend-api"   // env BASE_URL override
```

- SameURL, different lane: `TypeNoAuth` requests hit the URL lane
  `backend-anon` — built by `strings.Replace(BaseURL, "backend-api",
  "backend-anon", 1)` (`internal/chatgpt/conversation.go`).
- **Target-path headers [verified-with-repo: conversation.go
  `POSTConversationInit`]**: regardless of which URL lane is used, the
  headers declare the real path:

  ```
  X-Openai-Target-Path:  /backend-api/conversation/init   ← always /backend-api/...
  X-Openai-Target-Route: /backend-api/conversation/init
  ```
  These are the Next.js public route → private Kubernetes routing headers
  (aurora sends them on every backend call). `conversationURL()`/
  `sentinelURL()` helpers return `(apiUrl, targetPath)` pairs; their bodies
  weren't reassembled here, but the init call proves the shape —
  [unverified] whether the oai gateway rewrites `backend-anon` lane via those
  headers or via the URL path.

- Cookie add-on for noauth: `client.SetCookies("https://chatgpt.com", …
  {name: "oai-device-id", value: account.Token})` before
  `/f/conversation` (`conversation.go POSTconversationPreparedWithState`).

## 5. The sentinel gauntlet (biggest complexity, biggest risk)

Modern pipeline — 3 sentinel/requirements phases plus per-request headers
[verified-with-repo: internal/chatgpt/sentinel.go]:

```
requirementsToken = "gAAAAAC" + base64(json(25-el fingerprint config)) + "~S"   ([3] = 1)
                                                              │
   POST /backend-api/sentinel/chat-requirements/prepare       ▼
     body: {"p": requirementsToken}
     ← ChatRequire {
         persona?, token, prepare_token,
         proofofwork: {required, difficulty, seed},
         turnstile:    {required, dx},
         so:           {required, collector_dx, snapshot_dx},
         force_login
       }
                                                              │
   [if proofofwork.required] solve FNV-1a PoW  (§5.2, config [3]=nonce [9]=elapsedMs)
   [if turnstile.required && dx]  run XOR-VM solver  (§5.3)
   [if so.required]              build so token        (§5.4)
                                                              │
   POST /backend-api/sentinel/chat-requirements/finalize
     body: {"prepare_token": …, ["proofofwork": t], ["turnstile": t]}
     ← {persona?, token, expire_after}        → becomes ChatRequirementsToken
                                                              │
   (optional) POST /backend-api/sentinel/req
     body: {"p": "gAAAAAC…~S" (config[3]=2), "id": deviceID, "flow": "conversation"}
     ← {token, flow, expires_at?, chat_req?, persona?}
                                                              │
   (optional) POST /backend-api/sentinel/ping  (keepalive/heartbeat)
     headers: ALL of the Openai-Sentinel-* below + Openai-Sentinel-Extra-Data
     ← {"status": "…"}
```

- Prepare endpoint references `Referer:
  https://chatgpt.com/backend-api/sentinel/frame.html?sv=20260423af3c`
  (`sentinel.go POSTSentinelReq`) — `sv=20260423af3c` is the **sentinel SDK
  version stamp** (also constants `SentinelSV` in prooftoken.go; sentinel
  sdk.js lives at `chatgpt.com/sentinel/<sv>/sdk.js` inside the Turnstile VM
  fixture).
- `force_login: true` in prepare ⇒ access token dead/not accepted unless the
  caller is noauth (then aurora rotates its UUID and retries, max 2 times,
  2s sleep, 1s between forced-login retries).
- The whole stack is **fresh** (nid 2026-04 → 2026-10 era SDK); treat
  aurora's exact constants as a moving target and re-derive `sv` and build
  ids at runtime (the doc's §5.5 note).

### 5.1 The 25-element fingerprint config

Single canonical schema [verified-with-repo: sentinel.go `GetInitConfig` +
prooftoken.go `buildConfig` + internal/fingerprint fingerprint.go 2026-06-24
chatgpt.com capture alignment]:

| idx | value |
|---|---|
| [0] | `screen.width + screen.height` (sum — 6 of 8 profiles land on 2048/1920/3024…) |
| [1] | `Date().toString()` string, browser-formatted (Go uses `Mon Jan 02 2006 15:04:05` + ` GMT-0800 (Pacific Standard Time)`) |
| [2] | `4294967296` (`jsHeapSizeLimit`) |
| [3] | **context-specific**: `1` for requirements, `2` for `sentinel/req` token, `nonce int` inside PoW loop |
| [4] | `navigator.userAgent` (aurora pins `Chrome/150.0.0.0` Windows UA) |
| [5] | current `script.src` (drawn from cached homepage `<script src>` list) |
| [6] | `documentElement[data-build]` (usually null) |
| [7] | `navigator.language` |
| [8] | `navigator.languages.join(",")` |
| [9] | context-specific: `Math.random()` for requirements, `elapsedMs int` in PoW loop |
| [10] | navigator-probe string, e.g. `"vibrate−function vibrate() { [native code] }"` |
| [11] | `"_" + "reactListening" + 11 random [a-z0-9]` react key on `document` |
| [12] | random window key: from `{onseeking, onfocus, onblur, requestIdleCallback, webkitRequestAnimationFrame, __oai_so_bc, __oai_so_ly}` |
| [13] | `performance.now()` float |
| [14] | **device_id (UUID)** — "must be non-empty; empty ⇒ server routes to mini pool" (`prooftoken.go` comment) |
| [15] | `location.search` string |
| [16] | `hardwareConcurrency` (8/12/16/24 rounds) |
| [17] | `performance.timeOrigin` |
| [18–24] | all `0` (env probes `"X" in window` — Go always sends 0) |

### 5.2 Proof-of-work token (`Openai-Sentinel-Proof-Token`)

[verified-with-repo: internal/prooftoken/prooftoken.go] Format:

```
"gAAAAAB" + base64(json.stringify(config_array)) + "~S"
config[3] = nonce (int, 0…500000), config[9] = elapsed milliseconds (int)
```

- Hash: **FNV-1a 32-bit + finalizer avalanche** (offset 2166136261, prime
  16777619, then `h ^= h>>16; h *= 2246822507; h ^= h>>13; h *=
  3266489909; h ^= h>>16`), 8-hex-digit lowercase output of
  `imul32`-simulated JS Math.imul arithmetic.
- Input = `seed + base64(config)`; accepted when `hash[:len(difficulty)] <=
  difficulty` (string compare), max 500 000 iterations, `len(difficulty) ≤ 8`
  else fail.
- **Failure fallback** (different prefix) [verified-with-repo:
  prooftoken.go `ErrorPrefix` / `DefaultErrorPayload`]: valid-looking but
  poison token `gAAAAAB` + `wQ8Lk5FbGpA2NcR9dShT6gYjU7VxZ4D` +
  base64(`"e"`) = `ImUi` + `~S` — mirrors the chatgpt.com JS
  buildGenerateFailMessage path. Don't invent your own; replay this
  byte-exact.
- Nonce difficulty strings are tiny (3–5 hex digits) — GPU-free JS
  single-threaded pace is enough; Go local likewise.

### 5.3 Turnstile (openai "turnstile dx") — XOR-VM solver

[verified-with-repo: internal/turnstile/turnstile.go 47.5 KB; *approach*
verified, byte-level correctness is brittle]

- Input: `turnstile.required && turnstile.dx` from prepare. `dx` = base64
  over **Latin-1** of an XOR-with-requirementsToken of a JSON program (each
  byte of the program XORed with `requirementsToken.charCodeAt(i % len)`).
- The decoded JSON is a bytecode queue: instructions are arrays
  `[opcode, args…]` executed against a register VM (`regs` map + opcode
  functions). ~35 opcodes seen (`setReg`, `getProp`, `call`, `xor`, base64
  en/decode, `JSON.parse/stringify`, regexp-search over
  `document.scripts[*].src`, sub-queue run, `Reflect.set`-like ops,
  `Math.random`, comparisons).
- The VM emulates a **full chatgpt.com-shaped window object**: ordered-key
  `window` (167 ordered keys, incl. `$RB/$RV/$RC/$RT`, `__STATSIG__`,
  `SentinelSDK`, `__sentinel_token_pending`, `__sentinel_init_pending`,
  react-router internals), ordered `navigator` prototype (≈ 180 keys), fake
  `localStorage` with statsig keys (`statsig.stable_id.444584300`,
  `statsig.session_id.444584300`, `statsig.network_fallback.2742193661`),
  `document.{scripts:[{src: "https://chatgpt.com/sentinel/20260423af3c/sdk.js"},
  {src: "https://chatgpt.com/backend-api/sentinel/sdk.js"}]}`, WebGL probe
  names, UA-client-hints.
- `localStorage["__oai_cached_session"]` used as windowProbe,
  `__reactContainer$b63yiita51i` as documentProbe — these strings come from
  the prepare-time requirements token (parsed back out — the program reads
  your own fingerprint).
- Success → `resolve(value)` opcode → **Latin-1 base64 of the token string**
  becomes the `Openai-Sentinel-Turnstile-Token` header value.
- Treat this whole section as: *works in aurora as of 2026-09, wrong by
  construction if `sv=` SDK version bumps semantics — re-derive when it
  changes.*

### 5.4 SO token (`Openai-Sentinel-So-Token`)

- Triggered when `prepare.so.required` with non-empty `collector_dx` +
  `snapshot_dx` and a chat token present [verified-with-repo: sentinel.go
  `TurnStile.soSession` + `ensureSOToken`].
- Built as: run `so.Session.Start()` (collector) → `Snapshot(snapshot_dx)` →
  `so.BuildToken(snapshot, chatToken, deviceID, flow)` where `chatToken` =
  prepare token (or requirements token) and `flow = "chatgpt-freeaccount"`
  when a UA is set, else `"chatgpt"`. `internal/so/so.go = 27.6 KB` —
  **[unverified internals]**; porting requires reading that file.

### 5.5 Sentinel headers (per request, only what's set)

| header | value |
|---|---|
| `Openai-Sentinel-Chat-Requirements-Prepare-Token` | prepare_token |
| `Openai-Sentinel-Chat-Requirements-Token` | finalize token (or `TurnStileToken`) |
| `Openai-Sentinel-Proof-Token` | `gAAAAAB…~S` PoW token |
| `Openai-Sentinel-Turnstile-Token` | XOR-VM output |
| `Openai-Sentinel-So-Token` | so token |
| `Openai-Sentinel-Extra-Data` | base64 JSON, see below |

Extra-data JSON [verified-with-repo: sentinel.go
`buildSentinelExtraData`]: `{"v":1, "sequence_number":n,
"signals":{"ping_source":"…","so_token_present":"0/1",
"turnstile_token_present":"0/1","proof_token_present":"0/1",
"prepare_token_present":"0/1","chat_requirements_token_present":"0/1"},
"conversation_id":"WEB:<conv-id>"?, "last_message_id":"…"?}`.
Defaults: ping_source = `"session_observer_background_submit"`,
sequence 0. Sent on `/sentinel/ping`.

### 5.6 Cloudflare cookies

[verified-with-repo: internal/chatgpt/cookie_bootstrap.go] Warm-up GETs of
`https://chatgpt.com/`, `/api/auth/session`, `/cdn-cgi/trace` populate
`cf_clearance / __cf_bm / oai-chat-web-route / oai-sc / __Secure-oai-is /
_dd_s / _uasid / _umsid` (names enumerated in the file's doc comment).
Exact quote to preserve: *"CookieBootstrap 不会"破解" Turnstile —— 那是 JS
challenge,纯 HTTP 过不去"* — **cf_clearance (15–30 min TTL) can only be
born in a real browser. This is precisely the cookie capture websession
does.** The jar "usable" test = has `cf_clearance` OR
`__Secure-next-auth.session-token.0`.

## 6. Conversation flow (Oct-2026 canonical order)

```
① POST  {base}/conversation/init            {_ target-path: /backend-api/conversation/init}
      body: {"requested_default_model":null, "conversation_id":null,
             "timezone_offset_min":-480, "conversation_origin":null}
      ← {"type", "banner_info", "default_model_slug", "atlas_mode_enabled"}
   (noauth URL lane swaps to /backend-anon/conversation/init)

② sentinel: prepare → (PoW / turnstile / so) → finalize → chat-req token  (§5)

③ POST {base}/f/conversation/prepare   ×3   (state machine none → sent → success)
      [verified-with-repo: conversation.go getConduitTokenWithState]
      body always: {"action":"next", "parent_message_id", "model":"auto",
        "client_prepare_state":"none|sent|success", "client_prepare_dispatch":"debounced",
        "client_prepare_source":"composer_editor_state",
        "timezone_offset_min":-480, "timezone":"America/Los_Angeles",
        "conversation_mode":{"kind":"primary_assistant"},
        "system_hints":[…], "supports_buffering":true, "supported_encodings":["v1"],
        "client_contextual_info": {…, "app_name":"chatgpt.com"},
        "local_function_names":["local.continue_in_work"]}
      + when state ∈ {sent, success}: "partial_query": {"id":uuid,
        "author":{"role":"user"}, "content":{"content_type":"text",
        "parts":[<first 5 RUNES of the user prompt; fallback "h">]}}
      + when resuming: "conversation_id"
      ← {"conduit_token": "…"}   (each step returns one; step3's is the final
        conduit token; step2/3 also receive previousConduitToken in header)

④ POST {base}/f/conversation    Accept: text/event-stream
      [verified-with-repo: conversation.go POSTconversationPreparedWithState]
      headers: X-Conduit-Token (set EVEN IF EMPTY string — builder quirk),
               X-Oai-Turn-Trace-Id <uuid>,
               Oai-Echo-Logs: "0,943,1,65876,0,68124,1,68930",
               Oai-Telemetry: "[1,null]",
               Openai-Sentinel-* per §5.5
      body: ChatGPTRequest (§7) **sanitized** (§7.3)
      ← SSE stream (§8)  |  WS handoff may take over (§10)
```

Websession mapping for one turn: init is idempotent-but-cheap, run once per
login warm-up; sentinel + 3×prepare + conversation is per-turn.

## 7. `/f/conversation` request body

Full JSON schema [verified-with-repo: typings/chatgpt/request.go
`ChatGPTRequest`] —

```jsonc
{
  "action": "next",
  "messages": [ // chatgpt_message[]
    { "id": "<uuid>", "author": {"role": "user|assistant|system|critic"},
      "create_time": 1730000000.123,       // float seconds
      "content": {"content_type": "text", "parts": ["…"]},
      "metadata": {                          // user msg default
        "developer_mode_connector_ids": [], "selected_sources": [],
        "selected_github_repos": [], "selected_all_github_repos": false,
        "serialization_metadata": {"custom_symbol_offsets": []},
        "system_hints": []                   // only if set
      } }
  ],
  "parent_message_id": "client-created-root" | "<msg-id>",  // per ChatClientState
  "conversation_id": "…",          // omitted on new thread
  "model": "auto",                 // or explicit slug (§9)
  "client_prepare_state": "success",  // REQUIRED on main request (§7.3)
  "timezone_offset_min": 420, "timezone": "America/Los_Angeles",
  "conversation_mode": {"kind": "primary_assistant"},
  "system_hints": ["reason"],      // optional
  "history_and_training_disabled": true,   // default unless ENABLE_HISTORY=true
  "paragen_cot_summary_display_override": "allow",
  "force_parallel_switch": "auto",
  "thinking_effort": "standard|extended|max",
  "force_use_sse": true,           // optional (ForceUseSse field)
  "force_rate_limit": false, "reset_rate_limits": false   // test knobs, omit
}
```

Notes [all verified-with-repo unless edited otherwise]:

- **thinking_effort enum**: only `standard` / `extended` / `max` are valid —
  sending OpenAI-native `low`/`medium`/`high` gets **422 "Invalid conversation
  body"** (aurora maps `none|minimal|low|standard`→standard,
  `medium|extended`→extended, `high|xhigh|max`→max). Reply with
  `{{…"/f/conversation returns 422"}}` when this happens.
- **`system_hints:["reason"]`** is how thinking mode activates web-side; with
  it, `model:"auto"` routes server-side to `gpt-5-6-t-mini`. Explicit slugs
  known from code: `gpt-5-6-t-mini`, `gpt-5-6-thinking`
  [verified-with-repo: conversion/requests/chatgpt/convert.go
  `usesReasonSystemHint`]. Comments in the same file also call current
  default model routing "gpt-5-6-t-mini".
- **role mapping**: OpenAI `system` messages collapse into ONE merged system
  parts block sent as first message with role `system`; historical assistant
  tool calls are re-serialized into `<tool_call>` text; tool results come back as
  `role:"user"` text `[tool result of <name>]: <result>` (role `tool` is
  silently ignored by upstream!) [verified-with-repo: request.go
  `AddToolMessage` comment].
- **multimodal**: `content_type:"multimodal_text"`, parts entries like
  `{"content_type":"image_asset_pointer","asset_pointer":"file-service://<file_id>",
  "size_bytes":…,"width":…,"height":…}`, and message metadata carries
  `attachments:[{id,size,name,mime_type,mimeType,source:"library",
  is_big_paste:false, width,height,library_file_id}]`. Free accounts cannot
  upload ⇒ aurora drops the image and keeps text [verified-with-repo:
  conversion/requests/chatgpt/convert.go `enrichFiles`].
- **timezone**: value seen duplicated with an inconsistency 420 vs -
  480 between NewChatGPTRequest and prepare payload — preserve as observed;
  likely content changes upstream; test both.
- Files flow: `POST {base}/files` + `/files/<id>/download` setup, TTS via
  `/synthesize`, transcribe via `/transcribe` [files.go/tts.go/transcribe.go
  exist; not read — [unverified] details].

### 7.3 Sanitization gotcha (behavioral tripwire)

`sanitizeConversationCompletionRequest` — on the main conversation call,
aurora **strips** `enable_message_followups`, `supports_buffering`,
`supported_encodings`, `client_contextual_info` ("these fields change the
upstream streaming delivery path and previously caused premature completion
endings"), and sets `thinking_effort` (normalized) + `client_prepare_state:
"success"` — the comment says sending no `client_prepare_state` gets you
routed to the **mini pool** [verified-with-repo: client_state.go comment +
request.go sanitize]. Mirror these exactly.

## 8. SSE chunk format (2026-07 **new format**, plus legacy)

Two coexist [verified-with-repo: internal/sseparser/parser.go +
docs/superpowers/plans/2026-07-15-sse-parser-new-format-audit.md]:

### 8.1 Legacy frames — full message objects

`data:` JSON is the old full `ChatGPTResponse`
(`{message:{id,author,content,content_type,"parts":[…],metadata},conversation_id,error}`),
parsed via `ResponseFromValue()` with usability test `error != null ||
message.ID || author.role || parts.length || endTurn != null`.

### 8.2 New format (2026-07/08 web client) — JSON-Patch frames with `event: delta`

| frame shape | meaning |
|---|---|
| `{"p":"/message/content/parts/0","o":"append","v":"text"}` | delta text append into parts[0] |
| `{"p":"<pointer>","o":"patch|replace|append","v":…}` | generic patch; `p` is a JSON-Pointer |
| `{"p":"","o":"patch","v":[{"p","o","v"},…]}` | batch of patches |
| `{"v":[{…p/o/v…},…]}` | bare array — **dominant 2026-07+ frame for content deltas**; was *unhandled* in the audit (dropped), test `internal/chatgpt/sse_newformat_test.go` exists suggesting a fix shipped — re-verify handling if porting |
| `{"v":"<text>"}` | bare-string delta |
| `{"type":"<t>", …}` | top-level typed frames (§8.3) |

- Patch paths handled (`sseparser.ApplyPatch`): `/conversation_id`,
  `/message` (whole message, resets state), `/message/id` (different id ⇒
  message reset), `/message/channel`, `/message/author/role`,
  `/message/recipient`, `/message/content/content_type`,
  `/message/content/parts` (replace all),
  `/message/content/parts/0:type:/message/metadata/message_type`,
  `/message/metadata/model_slug`, `/message/metadata/finish_details`,
  `/message/end_turn`,
  `/message/metadata/content_references[/N][/matched_text|/alt]` (web search
  citations).
- Every delta frame carries `"c":N` monotonic counter (`c`), usable for
  out-of-order protection; ignoring it is safe today
  [verified-with-repo: audit doc §Problem 4].
- **Channels / noise to skip** [verified-with-repo: audit §Problem 2]:
  - `channel:"commentary"` + `metadata.is_thinking_preamble_message:true`
    message objects (`/message` frames) — thinking preamble that *will* leak
    into user-visible text unless filtered;
  - `channel:"commentary"` general frames,
  - `c:6` = search query (`content_type:"code"`), `c:7/8` = tool outputs
    (`role:"tool"`), `c:10` = `content_type:"thoughts"` (reasoning stream —
    websession maps this to `reasoning` chunks!),
    `c:11` = `reasoning_recap`,
  - `role:"assistant"` + `content_type` ends in `text` + `message_type:"next"`
    = the real answer channel.
- **Citations (Private-Use-Area)**: content embeds PUA-wrapped markers
  `citetype…payload…` — mapped via `content_references` patches carrying
  `matched_text` (the PUA marker) and `alt` (markdown link). **alt arrives
  1–2 frames AFTER the marker**, and markers get split across two deltas ⇒
  hold-back pipeline required: don't emit the tail until the marker closes
  and `alt` resolves; hard cap 4096 bytes (`MaxCiteHoldBytes`).
  `citetypeentity…` markers carry display name in arr[1]; other types
  (image_group, residual cite) are dropped
  [verified-with-repo: sseparser.go `ReplaceCiteMarkers`/`SplitCiteHold`/
  `markerFallback`].
- **Cumulative vs incremental**: `NormalizeContentDelta` — if incoming
  starts with accumulated content, treat upstream as cumulative and emit the
  suffix; else emit as-is.
- Scalar turn fields you'll want: `message.metadata.model_slug`,
  `finish_details:{type:"stop_message"|"max_tokens"|…}`,
  `message.end_turn:boolean`.
- `[DONE]` after last frame ends the stream.

### 8.3 Top-level typed frames

`type:`-prefixed payloads (no `event:`) [verified-with-repo: audit §Problem 3
+ sseparser `HandoffTopicFromPayload`]:

| type | handling |
|---|---|
| `resume_conversation_token` | signal — no data |
| `input_message`, `message_marker`, `title_generation`, `url_moderation` | ignore |
| `message_stream_complete` | turn end signal (use to finish robustly) |
| `conversation_detail_metadata` | contains `limits_progress` incl. `image_gen.remaining` — free quota data (useful for rotation) |
| `server_ste_metadata` | `{turn_exchange_id}` ⇒ WS handoff topic `conversation-turn-<turn_exchange_id>` |
| `stream_handoff` | `{options:[{type:"subscribe_ws_topic", "topic_id":"…"}]}` mid-stream switch from HTTP SSE to WebSocket |
| (sentinel frames) | objects with `event:` keys nested anywhere — collect via `SentinelsFromResponse` |

## 9. Models

- Browser slugs: only `auto` + reasoning slugs are hard-coded knowledge in
  code ([verified-with-repo: convert.go]). Old-era chat repos map `gpt-4o`,
  `gpt-4o-mini`, `o3`, `o4-mini` etc. — treat as legacy.
- **`GET /backend-api/models` [verified-with-repo: internal/chatgpt/models.go]**
  returns `{"models":[{"slug":…}, …]}` but is **forbidden for noauth** (403
  raised pre-emptively in repo; token-cookie discovery). For websession this
  is the natural `models[]` discovery endpoint on every logged-in capture.
- `model:"auto"` in requests means "server routes" — do not surface fake
  model ids in the public API: expose `auto` + whatever `/models` returns.

## 10. WebSocket delivery (`/celsius/ws/user`) and mid-stream handoff

[verified-with-repo: internal/chatgpt/websocket.go]

- When is WS required: `RequiresConversationWebsocket` returns true for any
  streaming request, **or when `thinking_effort ∈ {extended,max}` even if
  request is non-streaming** — extended/max reasoning sometimes completes the
  turn over WS only.
- Fetch a one-shot WSS URL: `GET {base}/celsius/ws/user` (headers normal)
  → `{"websocket_url": "wss://…dynamic…"}`. NOT a stable hostname — fetch
  per turn.
- Headers on dial: `User-Agent` (pinned Chrome/150) + `Origin:
  https://chatgpt.com` only (no auth header on the socket itself; access is
  granted by the obtained URL). Anonymous devices get **401** here —
  non-stream fallback [verified-with-repo: API.md notes + websocket code path].
- After dial, send one 4-command init frame (JSON array):

  ```
  [{id:1,command:{type:"connect",presence:{type:"presence",state:"background"}}},
   {id:2,command:{type:"subscribe",topic_id:"calpico-chatgpt"}},
   {id:3,command:{type:"subscribe",topic_id:"conversations"}},
   {id:4,command:{type:"subscribe",topic_id:"app_notifications"}}]
  ```

  Then, when a topic id is known (`conversation-turn-<turn_exchange_id>` from
  `server_ste_metadata`, or `subscribe_ws_topic` option in a
  `stream_handoff` event), subscribe with `{"id":N,"command":{"type":
  "subscribe","topic_id":"<topic>","offset":"0"}}`. `id` counter starts at 4
  (`chatWebsocketIDCounter = 4`) and only increases.
- Inbound frames (may be a single object or a JSON array of frames):
  `type:"reply"` (initial catchups, `reply.topic_id`, `reply.catchups[]`) /
  `type:"message"`. Payload extraction: `frame.topic_id` (skip if different),
  `frame.payload.payload.encoded_item` = **raw SSE text** (e.g. `data:
  {…}\n`) — feed to the SAME SSE parser (§8); or
  `frame.payload.type == "conversation-update"` → re-marshal payload as
  `"data: " + json + "\n"`.
- Keep-alive: ping every 25 s, 120 s read deadline.
- End condition: `data: [DONE]` seen in any streamed item.
- Mid-stream handoff — `shouldUseWebsocketHandoff`: if the HTTP SSE stream
  has produced no `text` and no image source so far and a handoff topic id is
  known, switch to reading from the WS topic. Both streams converge on the
  same SSE parser so downstream behavior is unchanged.

## 11. Errors

[verified-with-repo: internal/chatgpt/conversation.go Handle_request_error;
internal/apierrors errors.go exists (not read)]

- Upstream error bodies on non-200 are JSON with `detail` string — surfaced
  as `{error:{message:<detail>, type:<HTTP status text>, code:"error"}}`.
- 422 `Invalid conversation body` — wrong `thinking_effort` (§7) / bad body.
- 401 — expired access token, or, for noauth, exhausted/flagged device UUID
  (aurora rotates UUID + retries ≤2 with 2s sleep [sentinel.go]).
- 403 — model listing on anon, force_login final, or `retry>1` force login.
- 429-style rate limits: `conversation_detail_metadata.limits_progress` (§8.3)
  carries remaining quotas within-stream; `force_rate_limit` /
  `reset_rate_limits` request flags exist as test knobs (don't ship).
- Sentinel "poison" fallback tokens (§5.2) and `force_login` from prepare are
  the server-side "we don't trust you" signals.
- Cloudflare block (no `cf_clearance`) usually shows up as challenge HTML on
  non-OK JSON paths — check for status != 200 + HTML content-type.

## 12. Rate limiting / bot-protection surface (summary table)

| layer | mechanism | mitigation used by aurora |
|---|---|---|
| TLS | JA3/JA4 fingerprinting (Cloudflare) | bogdanfinn tls-client per-account profiles (Chrome_150 / Safari_16 / Safari_iOS_18_5 / …) [verified-with-repo: accounts/account.go resolveTLSProfile] |
| Cookies | `cf_clearance` (15–30 min) + CF bootstrapping | real-browser capture + warm-up GETs (§5.6) |
| Device | `oai-device-id`, `oai-session-id`, device_id [14] consistency | regen UUIDs per process; never empty ⇒ mini pool |
| Sentinel | requirements + PoW + Turnstile dx + SO (§5) | reimplement all four |
| Identity | Bearer access_token (32 KB JWT), `_puid` cookie, `Chatgpt-Account-Id` for teams | captured per login |
| Geo | noauth WSS 401; account classes geo-sensitive (US best) — noauth from JP/EU 401s documented in discovery [V] | proxy pools per account (aurora: proxies.txt + PROXY_URL) |
| Account classes | noauth = "mini pool"; free = rate-limited; puid = limits relaxed | class-aware scheduling (capabilities table §2) |

## 13. Node/undici plausibility verdict

- **Plain Node/undici fetch is *not* enough** — the TLS hello is the single
  biggest discriminator Cloudflare sees on this surface; aurora ships
  five+ TLS profiles because of it. Options for websession:
  1. Playwright login capture (websession-style) gives real browser
     `cf_clearance` and matching cookie jar — but subsequent Node requests
     still speak Node-TLS. In practice this *has worked* for WeAI2API on
     XOAI-fronting hosts but is the known ChatGPT-client failure point —
     budget for it.
  2. Use Node 20.10+'s `fetch` with `setGlobalDispatcher(new Agent({…}))`
     plus a TLS-fingerprint shim (e.g. `node-fetch-native`-style getHttpContext
     doesn't solve JA3) — no current stable Node fix exists; consider marking
     ChatGPT **beta/hard** on this surface alone, or route through optional
     native shim.
- Feasibility label for the provider index: **moderate-hard** (browser
  capture solves cookies; TLS hello + sentinel stack + moving `sv=` is
  per-SDK drift).

## 14. Working-style curls

### 14.1 Probe session (websession `validate`)

```bash
curl 'https://chatgpt.com/api/auth/session' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36' \
  -H 'Cookie: __Secure-next-auth.session-token=<captured>'
# → {"user":{...},"expires":"2026-…","accessToken":"eyJ…","authProvider":"auth0"}
# NOTE: this call ROTATES the session token (§3.1) — persist the new value.
```

### 14.2 Sentinel prepare (device-shape step)

```bash
# <req-token> = "gAAAAAC" + base64(JSON of the 25-el config array) + "~S"  (§5.1, config[3]=1)
curl -X POST 'https://chatgpt.com/backend-api/sentinel/chat-requirements/prepare' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36' \
  -H 'Origin: https://chatgpt.com' \
  -H 'Referer: https://chatgpt.com/' \
  -H 'Accept: */*' -H 'Content-Type: application/json' \
  -H 'X-Openai-Target-Path: /backend-api/sentinel/chat-requirements/prepare' \
  -H 'X-Openai-Target-Route: /backend-api/sentinel/chat-requirements/prepare' \
  -H 'Oai-Device-Id: <uuid>' -H 'Oai-Language: en-US' \
  --data '{"p":"<req-token>"}'
# ← {"persona":…, "token":…, "prepare_token":…,
#    "proofofwork":{"required":true,"difficulty":"03cf","seed":"0.a195…"},
#    "turnstile":{"required":false,"dx":$null}, "so":{…}, "force_login":false}
```

### 14.3 Turn body shape (final step; needs conduit flow from §6)

```bash
curl -N -X POST 'https://chatgpt.com/backend-api/f/conversation' \
  -H 'Accept: text/event-stream' -H 'Origin: https://chatgpt.com' \
  -H 'Referer: https://chatgpt.com/' -H 'Oai-Language: en-US' \
  -H 'Oai-Client-Build-Number: 7823760' \
  -H 'Oai-Device-Id: <uuid>' -H 'Oai-Session-Id: <uuid>' \
  -H 'X-Openai-Target-Path: /backend-api/f/conversation' \
  -H 'X-Openai-Target-Route: /backend-api/f/conversation' \
  -H 'X-Conduit-Token: <from prepare step ④>' \
  -H 'X-Oai-Turn-Trace-Id: <uuid>' \
  -H 'Oai-Echo-Logs: 0,943,1,65876,0,68124,1,68930' \
  -H 'Oai-Telemetry: [1,null]' \
  [-H 'Authorization: Bearer <access_token>']        # omit for noauth; then use oai-device-id cookie
  -H 'Openai-Sentinel-Chat-Requirements-Prepare-Token: <prepare_token>' \
  -H 'Openai-Sentinel-Chat-Requirements-Token: <finalize_token>' \
  [-H 'Openai-Sentinel-Proof-Token: <gAAAAAB…>'] \
  [-H 'Openai-Sentinel-Turnstile-Token: <…>'] \
  [-H 'Openai-Sentinel-So-Token: <…>'] \
  -H 'Openai-Sentinel-Extra-Data: <base64 json §5.5>' \
  --data '{"action":"next","parent_message_id":"client-created-root",
           "model":"auto","thinking_effort":"standard",
           "timezone_offset_min":420,"timezone":"America/Los_Angeles",
           "conversation_mode":{"kind":"primary_assistant"},
           "system_hints":[],"history_and_training_disabled":true,
           "client_prepare_state":"success",
           "paragen_cot_summary_display_override":"allow",
           "force_parallel_switch":"auto",
           "messages":[{"id":"<uuid>","author":{"role":"user"},
                        "create_time":1764600000,
                        "content":{"content_type":"text","parts":["hi"]},
                        "metadata":{"developer_mode_connector_ids":[],
                                    "selected_sources":[],"selected_github_repos":[],
                                    "selected_all_github_repos":false,
                                    "serialization_metadata":{"custom_symbol_offsets":[]}}}]}'
# ← text/event-stream; frames per §8 (event: delta + json-patch) or legacy full-message
```
Anonymous variant: URL lane becomes `https://chatgpt.com/backend-anon/f/conversation`
but target-path headers stay `/backend-api/f/conversation`; add no auth
header; add cookie `oai-device-id=<uuid>`.

## 15. Capture checklist

- [ ] `__Secure-next-auth.session-token` **(+ `.0` split variant)** cookie —
      rotate-on-refresh, always persist the newest
- [ ] `accessToken` from `/api/auth/session` (JWT; parse
      `https://api.openai.com/auth.chatgpt_account_id` claim for account
      identity / dedup)
- [ ] optional `refresh_token` (non-browser identity) — only if user offers
      it; client_id `pdlLIX2Y72MIl2rhLhTE9VV9bN905kBh` grant is documented
- [ ] `_puid` cookie for paid accounts (skip metering path otherwise)
- [ ] **`cf_clearance` + `__cf_bm` + `oai-sc` + `oai-chat-web-route` +
      `__Secure-oai-is`** — born from a real-browser session (websession
      capture) — full jar copy is safest
- [ ] `Oai-Device-Id` / `Oai-Session-Id` — do NOT pedigree-capture from the
      page; mint fresh UUIDs per process (aurora pattern) and keep constant
      per session
- [ ] pin ONE fixed User-Agent (Chrome/150 Windows flavor is safe) and reuse
      it across every request and the sentinel config[4]
- [ ] Treat `sv=20260423af3c`, `Oai-Client-Build-Number: 7823760`,
      `Oai-Client-Version` (= chatgpt.com data-build) as **timestamps to
      re-scrape** from the live homepage/sentinel frame on each release, not
      constants
- [ ] NO anonymous live testing beyond warm-up GETs without user clearance
      (rule from AGENTS.md)
