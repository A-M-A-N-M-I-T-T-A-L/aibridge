# Claude web (claude.ai) — reverse-engineered spec

> **Live verification (2026-12-25):** implemented in `src/providers/claude.ts`
> and verified against a captured Brave session: org probe, temporary
> conversation create/delete, and live streamed completion (`claude-sonnet-5`).
> Contrary to the TLS blocker noted below, **plain Node fetch worked from this
> machine** with the full browser cookie jar and browser headers — no TLS
> sidecar was needed. `tests/claude.test.ts` replays the wire offline.
>
> **Native multi-turn reuse (live-verified 2026-12-31):** Turn 1 creates the
> conversation with `create_conversation_params.is_temporary: false` and reads
> `message_start.message.uuid`; Turn 2 skips `POST chat_conversations`, omits
> `create_conversation_params`, sends `parent_message_uuid: <prior uuid>` with
> only the latest prompt, and retains full context (`DELETE` returned 204).

Primary source (**code-verified in this session against `Claude2api` master @
`6a9ea13`, pushed 2026-09-05** — the freshest and most complete of the five):

- **aurora-develop/Claude2api** (Go) — `claude/client.go` (cookie synthesis,
  `/api/organizations`, create/delete conversation, SSE loop), `tlsclient/client.go`
  (Chrome-152 TLS profile + browser header set), `claude/models.go`
  (model catalog via `/edge-api/bootstrap/{org}/app_start`), `claude/web_tools.go`
  (captured web `tools` payload), `models/request.go` (exact request structs),
  `models/response.go` (exact SSE event structs), `handlers/*.go`, `config/config.go`,
  `API_EN.md`, `README_EN.md`.

Secondary (code-verified this session, older):

- **cyber-wojtek/Claude-API** (Python, MIT, @ `44537a0` 2026-05-28) —
  `claude_webapi/client.py` (only repo documenting the **Google OAuth exchange**,
  file upload, stop_response, `personalized_styles`, `message_limit` parsing),
  `constants.py`, `session.py`, `types.py`, `README.md`.
- **Adithyan-Defender/claude-ai-re-client** (Python, single file, no LICENSE,
  @ `dde8e10` 2026-04-25) — curl_cffi Chrome-impersonation anti-bot recipe +
  CDP credential capture; `README.md` documents the Cloudflare/JA3 failure mode.
- **realnoob007/claude2api-deploy** (docs-only wrapper for the `pushzx/claude2api`
  fork — account pool + SOCKS proxy + Postgres; source NOT in the repo, only
  `README.md`/`docker-compose.yml`).
- **tkgo11/LLMCookieBridge** (Python, MIT) — `providers/claude.py`. ⚠ **Stale**: its
  handler reads a legacy `{"completion": "…"}` SSE frame format that none of the
  other repos use. Useful only as a cross-check on the org-discovery/create path.

License note: Claude2api, claude-ai-re-client and claude2api-deploy ship **no
LICENSE file** (all rights reserved); Claude-API and LLMCookieBridge are MIT.
→ Reimplement from the wire facts only; do not copy Go/Python code.

**One-sentence verdict.** The wire is *simple* (a session cookie + org UUID →
POST a JSON body → read Anthropic-shaped SSE), but the *edge* is hard: Cloudflare
TLS/JA3 fingerprinting rejects plain Node/Go/Python `fetch`, and the cookies that
matter most (`routingHint`, `cf_clearance`, `__cf_bm`, `_cfuvid`) are **server
signed and un-forgeable**. Same verdict as chatgpt: browser-born session required,
TLS impersonation required for the API calls. Anthropic-shaped SSE means our
gateway can nearly pass through `content_block_delta` verbatim.

---

## 1. Auth & cookies

### 1.1 Cookie session (the aibridge path)

Capture the full `Cookie:` header from a signed-in `claude.ai` tab
(F12 → Network → any `/api/…` request → Request headers → `Cookie:`), exactly like
gemini/chatgpt/copilotweb in this repo. `Claude2api` will run on the **bare
`sessionKey` alone** (`Authorization: Bearer <sessionKey>` mode), but the authors
explicitly warn that mode behaves differently from the browser and gets
rate-limited sooner [verified-with-repo `API_EN.md` §"Full Browser Cookie Usage",
`README_EN.md` lines 199/253].

Cookie inventory (from `claude/client.go` `NewClient` + `doRequest`, and
`Claude-API` `_COMMON_HEADERS`/`init`):

| cookie | required | role | how Claude2api treats it |
|---|---|---|---|
| `sessionKey` | **yes** | the login session (`sk-ant-sid01-…` / `sk-ant-sid02-…`) | the credential; also sent as the proxy's own Bearer token |
| `lastActiveOrg` | recommended | caches the org UUID so `/api/organizations` can be skipped | read into `orgID` at client construction |
| `anthropic-device-id` | recommended | device identity; sent as **header *and* cookie** | read from cookie if present, else a fresh `uuid4` |
| `activitySessionId` | optional | analytics session; paired with header `x-activity-session-id` | fresh `uuid4` if absent |
| `sessionKeyLC` | optional | "last client" timestamp ms | `time.Now().UnixMilli()` if absent |
| `ajs_anonymous_id` | optional | analytics; shape `claudeai.v1.<uuid>` | synthesized if absent |
| `__ssid` | optional | analytics | fresh uuid if absent |
| `_dd_s` | optional | Datadog RUM (`aid=…&rum=2&id=…&created=…&expire=…`) | **synthesized**: expire = now + 15 min |
| `_fbp`, `_gcl_au` | optional | Meta/Google ads analytics | synthesized in the `fb.1.<ms>.<17 digits>` / `1.1.<10 digits>.<s>` shapes |
| `ion-vk` | optional | analytics | fresh uuid if absent |
| `CH-prefers-color-scheme`, `user-sidebar-visible-on-load`, `user-sidebar-pinned` | optional | UI prefs | hard-coded (`light`/`true`/`true`) when synthesizing |
| `routingHint` | **do not forge** | backend-issued routing token, commonly `sk-ant-rh-…`, internal shape ≈ signed JWT; created at login / session refresh / org load [verified-with-repo `API_EN.md`] | pass-through only |
| `cf_clearance`, `__cf_bm`, `_cfuvid` | **do not forge** | Cloudflare clearance/bot-management (§8) | pass-through only |

⚠ `API_EN.md` is explicit: **"Clients can only store and replay a real value; they
cannot generate a valid one locally"** for `routingHint` and the Cloudflare set.

### 1.2 Org discovery

`GET https://claude.ai/api/organizations` → JSON **array**; take `[0].uuid`.
Implemented identically by all four live repos (`Claude2api` `GetOrganization`,
`Claude-API` `_discover_organization_id`, `claude-ai-re-client` via
`page.evaluate("fetch('/api/organizations')")`, `LLMCookieBridge` `refresh`).
The browser also exposes it in the URL of any conversation
(`https://claude.ai/chat/<org_uuid>/<conv_uuid>`) and in the `lastActiveOrg`
cookie [verified-with-repo `Claude-API` README §Authentication].

`LLMCookieBridge` treats a non-200 here as `AuthenticationError`, i.e. this call
is the cheapest **`validate`** probe for the aibridge contract.

### 1.3 "Sign in with Google"

Only `cyber-wojtek/Claude-API` documents it, and only the **last leg**
(`ClaudeClient.from_google_code`, `client.py` L254-340). The Google OAuth dance
itself is done by the browser: *"The browser handles the OAuth sign-in; the
library only exchanges the resulting code and boots a normal Claude session"*
[README §Authentication]. So for aibridge this is a **Playwright** flow (click
"Continue with Google" on `https://claude.ai/login`, let the user complete it),
not an HTTP flow.

```text
POST https://claude.ai/api/auth/verify_google
Content-Type: application/json

headers (on top of the §3.2 browser set):
  anthropic-device-id:   <uuid>
  x-activity-session-id: <uuid>

cookies:  anthropic-device-id=<uuid>; activitySessionId=<uuid>

body:
{
  "code":                 "<google auth code>",
  "locale":              "en-US",
  "source":              "claude",
  "return_to":            null,
  "arkose_session_token": null
}
```

Responses: `Set-Cookie: sessionKey=…` (**required** — the repo raises
`AuthenticationError("Google login did not return a sessionKey cookie")` if it is
missing) and `lastActiveOrg` (used as the org if the caller didn't pass one).
Then `client.init()` re-opens the session with those cookies and calls
`GET /api/organizations`.

- `arkose_session_token` is the Arkose Labs challenge token Claude shows when it
  wants to verify the login; absent/`null` for a normal flow. It is the only
  interactive challenge in the documented login path — **not** solvable headlessly.
- ❌ **`/api/auth/login_methods` was not found in ANY of the five repos** (grepped
  across Go/Py/MD for `login_methods`, `verify_email`, `/api/auth/`). Only
  `verify_google` exists in the surveyed sources. Treat `login_methods` as
  **[UNVERIFIED]** until a live probe.

---

## 2. Creating a conversation

```text
POST /api/organizations/{org_id}/chat_conversations
Content-Type: application/json
```

Three different bodies are in the wild — all four repos agree it is a plain JSON
POST and that **200 or 201** means success:

| repo | body | server assigns uuid? |
|---|---|---|
| `Claude2api` `CreateConversation` | `{"name":"<title>","organization_uuid":"<org>"}` | **yes** — reads `uuid` from the response |
| `claude-ai-re-client` `_create_conversation` | `{"name":"","model":"<model>","uuid":"<client uuid>"}` | no — **client supplies** |
| `Claude-API` `ensure_conversation` | `{"include_conversation_preferences":true,"is_temporary":false,"name":"","uuid":"<client uuid>"}` | no — client supplies |
| `LLMCookieBridge` `_create_chat` | `{"name":"","uuid":"<client uuid>"}` | no — client supplies |

**Does it require a created conversation before completion? → YES, in practice.**

- `claude-ai-re-client` is explicit: `"""Create a new conversation on the server
  (required before posting completion)."""` [verified-with-repo].
- `Claude2api` always calls `CreateConversation` first, then deletes it afterwards
  when the caller didn't ask for a persistent `conversation_id`
  (`handlers/common.go` `runCompletion` → `deleteTemporaryConversation`).
- ⚠ Counter-evidence: `Claude-API` **lazily** creates by embedding
  `create_conversation_params` in the completion body and never POSTing to
  `chat_conversations` (`_build_payload` with `is_new_conversation=True`).
  Both paths are in `Claude2api` too (it sends `create_conversation_params` *and*
  pre-creates). → **Open question**: safest implementation is to POST the create
  first with a client-supplied `uuid` (works for both worlds), and additionally
  send `create_conversation_params`. **[UNVERIFIED]** which is strictly required.

`create_conversation_params` (the lazy-create variant, `models/request.go`
`CreateConversationParams` + `handlers/common.go` L184-193):

```json
"create_conversation_params": {
  "name":                            "",
  "model":                           "<model>",
  "include_conversation_preferences": true,
  "paprika_mode":                    null,
  "compass_mode":                    null,
  "tool_search_mode":                "auto",
  "is_temporary":                    false,
  "enabled_imagine":                 true
}
```

`Claude-API`'s minimal variant omits `paprika_mode`/`compass_mode`/
`tool_search_mode`/`enabled_imagine` — i.e. **those four are optional in practice.**

### 2.1 Other conversation endpoints

```text
GET    /api/organizations/{org}/chat_conversations
GET    /api/organizations/{org}/chat_conversations/{uuid}
         ?tree=True&rendering_mode=messages&render_all_tools=true&consistency=strong
PUT    /api/organizations/{org}/chat_conversations/{uuid}          (rename / settings)
DELETE /api/organizations/{org}/chat_conversations/{uuid}          (200 or 204)
POST   /api/organizations/{org}/chat_conversations/{uuid}/stop_response
POST   /api/organizations/{org}/conversations/{uuid}/wiggle/upload-file
GET    /api/organizations/{org}/conversations/{uuid}/wiggle/download-file?path=<urlenc>
PATCH  /api/account/settings
```

All [verified-with-repo `Claude-API` `client.py` L558-586, L630-658, L871-879,
L1281-1291; `Claude2api` `client.go` L281-300]. Notes:

- `GET .../chat_conversations/{uuid}?…` is the **resume-history** call — it returns
  the message tree our adapter would need for multi-turn context if we did *not*
  replay our own history into the prompt.
- `PUT .../chat_conversations/{uuid}` with `{"name": "…"}` is the rename path →
  see §5.
- `stop_response` body is **empty** (`data=b""`), returns 200.
- `upload-file` is `multipart/form-data` with a single `file` field; response
  carries `file_uuid` (or `id`). ⚠ it lives under `/conversations/`, **not**
  `/chat_conversations/` — different prefix, easy to get wrong.

---

## 3. Streaming completion

### 3.1 Method + path

```text
POST https://claude.ai/api/organizations/{org_id}/chat_conversations/{conv_id}/completion
Content-Type: application/json
Accept: text/event-stream
```

**This is the only generation endpoint.** There is no separate streaming path and
no separate non-streaming path (§6).

### 3.2 Headers

Union of `Claude2api` (`tlsclient.SetBrowserHeaders` + `doRequest` +
`NewRequest`) and `Claude-API` (`_COMMON_HEADERS` + `_post`/`_send`):

| header | value | repo |
|---|---|---|
| `Accept` | `text/event-stream` | both (also set on non-generation requests by Claude2api) |
| `Accept-Language` | `en-US,en;q=0.9` | both |
| `Accept-Encoding` | `gzip, deflate, br` (Claude2api) / `identity` (Claude-API) | either |
| `Content-Type` | `application/json` | both |
| `Origin` | `https://claude.ai` | both |
| `Referer` | **`https://claude.ai/chat/{conv_id}`** (Claude2api) / `https://claude.ai/new` (Claude-API global) / `{base}/chat/{conversation_id}` (LLMCookieBridge) | dynamic per-claude2api/LLMCookieBridge |
| `User-Agent` | Chrome on Windows NT 10.0 (`Claude2api`: Chrome/152; `Claude-API`: Chrome/135 Linux x86_64; `claude-ai-re-client`: Chrome/136) | any plausible Chrome |
| `anthropic-client-platform` | `web_claude_ai` | **both, constant** |
| `anthropic-client-version` | `1.0.0` | Claude-API only — ⚠ **[UNVERIFIED]** whether current web still sends it |
| `anthropic-device-id` | `<uuid>` | **both, header AND cookie** |
| `x-activity-session-id` | `<uuid>` | Claude-API only |
| `sec-ch-ua` / `sec-ch-ua-mobile` / `sec-ch-ua-platform` | `"Google Chrome";v="152"…` / `?0` / `"Windows"` | Claude2api |
| `sec-fetch-dest` / `sec-fetch-mode` / `sec-fetch-site` | `empty` / `cors` / `same-origin` | both |
| `traceparent`, `tracestate`, `x-datadog-origin`, `x-datadog-parent-id`, `x-datadog-sampling-priority`, `x-datadog-trace-id` | W3C trace + Datadog RUM | Claude2api (generated) |
| `Cookie` | §1.1 | manual (`claude-ai-re-client`) or cookie-jar |

**No `anthropic-dangerous-direct-browser-access` and no `x-api-key`/`authorization`
are used by any repo** — claude.ai web is cookie-only. If a live capture shows
`anthropic-dangerous-direct-browser-access: true`, add it; mark as
**[UNVERIFIED]** today.

Datadog header synthesis (`Claude2api` `addDatadogHeaders`, needed only if you
want to look like the RUM SDK):

```text
traceparent: 00-<16-byte-hex-high><16-byte-hex-trace-id>-<16-byte-hex-parent-id>-01
tracestate: dd=s:1;o:rum
x-datadog-origin: rum
x-datadog-parent-id: <decimal>
x-datadog-sampling-priority: 1
x-datadog-trace-id: <decimal>
```

### 3.3 Body — every field

From `models/request.go` `ClaudeCompletionRequest` + `handlers/common.go`
`runCompletion` (Claude2api, richest) and `Claude-API` `_build_payload`:

```json
{
  "prompt":            "<the ENTIRE flattened conversation — see §3.4>",
  "parent_message_uuid": "<uuid of the previous assistant turn; '00000000-0000-4000-8000-000000000000' for a first turn>",
  "timezone":          "Asia/Singapore",
  "locale":            "en-US",
  "model":             "claude-sonnet-5",
  "effort":            "medium",
  "thinking_mode":     "auto",
  "tools":             [ … web tools … ],
  "turn_message_uuids": {
      "human_message_uuid":     "<uuid4>",
      "assistant_message_uuid": "<uuid4>"
  },
  "attachments":       [],
  "files":             [],
  "sync_sources":      [],
  "rendering_mode":    "messages",
  "create_conversation_params": { … }        // omitted once the conversation exists
}
```

Field-by-field meaning:

| key | type | meaning / notes |
|---|---|---|
| `prompt` | string | **the whole conversation as one string**. claude.ai web has no per-turn array; every repo flattens messages into a single prompt with `[System]` / `[Human]` / `[Assistant]` role labels and a trailing `[Assistant]\n` (`claude/client.go` `BuildPrompt`, `handlers/anthropic.go` `buildAnthropicPrompt`). This is the single biggest semantic difference from the Anthropic Messages API. |
| `parent_message_uuid` | uuid | previous assistant message uuid → builds the reply tree. `Claude-API` uses the sentinel `"00000000-0000-4000-8000-000000000000"` for a first turn and afterwards the `uuid` from the `message_start` event. `Claude2api` always uses a fresh uuid for the first turn. |
| `timezone` | string | IANA zone; `Claude-API` hard-codes `"UTC"`, Claude2api defaults `Asia/Singapore`, `claude-ai-re-client` **detects** it (incl. a Windows-registry → IANA map). |
| `locale` | string | `"en-US"` |
| `model` | string | passed through verbatim; the upstream validates availability |
| `effort` | string | `resolveEffort`: `low\|medium\|high\|xhigh\|max`, default `medium`; env `CLAUDE_EFFORT` / `CLAUDE_CODE_EFFORT_LEVEL` |
| `thinking_mode` | string | `"auto"` or `"none"` (mapped from Anthropic `thinking: {type: enabled\|disabled}`; there is **no budget knob** on web) |
| `tools` | array | §3.5 |
| `turn_message_uuids` | object | **two fresh uuid4s per turn** — the human turn being sent and the assistant turn being created |
| `attachments` | array | text-ish attachments, §3.6 |
| `files` | array | uploaded-file references, §3.6 |
| `sync_sources` | array | always `[]` in every repo |
| `rendering_mode` | string | constant `"messages"` |
| `create_conversation_params` | object | §2, only when creating |
| `personalized_styles` | array | **Claude-API only** — style/persona object (`_DEFAULT_STYLE` = `{isDefault:true, key:"Default", name:"Normal", nameKey:"normal_style_name", prompt:"Normal\n", summary:"Default responses from Claude", summaryKey:"normal_style_summary", type:"default"}`); presets `concise`/`explanatory`/`formal`/`learning`. **[UNVERIFIED]** whether omitting it changes behaviour — Claude2api omits it entirely. |

### 3.4 No `system` array

**There is no `system` field.** Anthropic's `system` (string *or* array of blocks)
is folded into the `prompt` string behind `[System]\n` (`handlers/anthropic.go`
`systemToText` handles both shapes, then `buildAnthropicPrompt` concatenates).
Our OpenAI adapter should do the same: concatenate `system` + all messages into
one prompt.

### 3.5 `tools`

Two captured variants exist; both are "what the browser sends" but they disagree,
because claude.ai's tool set is server-configured and has moved:

- `Claude-API` `_DEFAULT_TOOLS` (10 entries, name+type pairs):
  `web_search`/`web_search_v0`, `artifacts`/`artifacts_v0`, `repl`/`repl_v0`,
  `ask_user_input_v0`, `weather_fetch`, `recipe_display_v0`,
  `places_map_display_v0`, `message_compose_v1`, `places_search`,
  `fetch_sports_data`.
- `Claude2api` `web_tools.go` `webToolsJSON`: a single large
  `{"name":"show_widget","description":…,"input_schema":{…}}` entry with a
  `read_me`-before-first-use instruction.
- `Claude2api` deliberately sends `tools: []` (empty) during its tool-simulation
  rounds (`handlers/anthropic.go` L401 `emptyTools`), so **an empty array is
  accepted**.

**Recommendation: omit `tools` entirely** (or send `[]`) — least coupling to a
server-side catalog. Note that the SSE stream can carry `tool_use` /
`input_json_delta` / `tool_result` blocks anyway (§4).

### 3.6 Attachments / images

Both arrays are **always `[]` in Claude2api's live path** (`handlers/common.go`
L180-181); the structs exist but nothing populates them. The documented shapes:

```json
"attachments": [ { "file_name": "…", "file_type": "image/png",
                   "file_size": 1234, "extracted_content": "…" } ],
"files":       [ { "file_name": "…", "file_type": "image/png",
                   "file_size": 1234, "file_base64": "<base64>" } ]
```

- `Claude-API`'s `upload_file` (§2.1) returns a `file_uuid`, which is what lands
  in `files[]` in practice — the base64 form in `Claude2api`'s `ClaudeFile` struct
  may be a proxy-side convenience rather than the wire's real encoding.
  **[UNVERIFIED]** which of `file_uuid` vs inline `file_base64` the live endpoint
  accepts.
- `extracted_content` only appears on text-ish attachments (PDF/text), i.e. the
  server-side extraction result is echoed back.
- ⚠ The upload path is under **`/conversations/{uuid}/wiggle/upload-file`**, a
  different prefix from `chat_conversations` (§2.1).

---

## 4. SSE event schema

Framing: standard `event:` / `data:` lines, blank line terminates an event; both
`Claude2api` (`claude/client.go` L331-375, `utils/sse.go`) and `Claude-API`
(`_send_stream`, splits on `\r?\n\r?\n`) agree. Note the stream is **Anthropic
Messages-API-shaped**, so `type` inside the JSON `data` is authoritative and the
`event:` line is redundant.

Event order for a plain text answer (verified-in-source event types):

```text
event: message_start
data: {"type":"message_start","message":{…}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" there"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{…}}

event: message_stop
data: {"type":"message_stop"}
```

### 4.1 Every event type the repos handle

| `type` | key sub-fields | meaning | repo |
|---|---|---|---|
| `message_start` | `message.uuid` (**the new `parent_message_uuid`**), `message.id`, `message.model`, `message.role`, `message.parent_uuid`, `message.stop_reason`, `message.trace_id`, `message.request_id` | starts the turn; `Claude2api` `ClaudeCompletionMessage`, `Claude-API` reads `message.uuid` | both |
| `content_block_start` | `index`, `content_block.{type,text,id,name,citations,start_timestamp}` | opens a block; `type` ∈ `text`, `thinking`, `tool_use`, `tool_result` | both |
| `content_block_delta` | `index`, `delta.type` ∈ `text_delta`(`.text`) / `thinking_delta`(`.thinking`) / `input_json_delta`(`.partial_json`) | the token stream. `thinking_delta` → reasoning channel | both |
| `content_block_stop` | `index` | closes the block; `Claude-API` enriches `tool_result` blocks with `_tool_result_parsed`/`_tool_use_id`/`_tool_name` here | both |
| `message_delta` | `delta.{stop_reason,stop_sequence,stop_details}`, `usage` | `stop_reason` = the finish reason | Claude2api (`MessageDeltaPayload`) |
| `message_stop` | — | stream end; `Claude-API` also harvests `evt["message"]` as metadata | both |
| `message_limit` | `message_limit.{type, windows}` | quota, §7 | Claude-API |
| `error` | `error.{message, error_code}` / `error.{error_type, message}` | mid-stream failure; `claude-ai-re-client` treats `type == "error"` as terminal and prints `error.message` | re-client + Claude2api (`ClaudeError`) |

Unknown event types are passed through raw by `Claude-API` (the `else:` branch
yields `raw_event`) — **our adapter should do the same** and log new types.

### 4.2 Realistic raw sample

⚠ **No repo ships a captured raw SSE fixture** (no HAR/`.txt` sample anywhere in
the five trees; `Claude2api`'s only fixture-driven test is the `app_start` model
HAR, gated behind `CLAUDE_MODELS_HAR` and `t.Skip`). The only verified-in-source
fragment is `claude-ai-re-client` README L287:

> `data: {"type": "content_block_delta", "delta": {"text": "..."}}`

Everything else below is **[UNVERIFIED] — reconstructed from the parser's field
expectations** (`models/response.go`, `client.py` L947-1121) and the Anthropic
Messages API it mirrors. Treat as *shape* guidance, not as captured bytes.

```text
event: message_start
data: {"type":"message_start","message":{"uuid":"8f1c…","id":"msg_01…","parent_uuid":"00000000-0000-4000-8000-000000000000","type":"message","role":"assistant","model":"claude-sonnet-5","stop_reason":null,"stop_sequence":null,"trace_id":"…","request_id":"…"}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"The user wants a greeting."}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":"","citations":[],"start_timestamp":"2026-10-30T00:00:00.000000Z"}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello!"}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" How can I help?"}}

event: content_block_stop
data: {"type":"content_block_stop","index":1,"stop_timestamp":"2026-10-30T00:00:03.120000Z"}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null,"stop_details":null},"usage":{"input_tokens":0,"output_tokens":0}}

event: message_stop
data: {"type":"message_stop"}
```

Notes:

- `thinking` blocks come **before** the `text` block and have their own index.
- **There is no `ping` event** in any repo's switch — do not rely on keep-alives;
  use an inactivity timeout instead.
- The stream does **not** end with `data: [DONE]` (that's an OpenAI-ism the proxies
  add, e.g. `Claude2api` `handlers/chat.go` L114). Terminate on `message_stop`.
- `LLMCookieBridge`'s `{"completion":"…"}` frame is a **legacy** format — do not
  implement it.

---

## 5. Title / summary generation

**No repo implements a title/summary endpoint.** Grepped all five trees for
`title`, `summarize`, `rename`, `append_message` — the only title-ish keys are
conversation `name` fields and the `summary`/`summaryKey` fields inside
`personalized_styles` (a *style description*, not a title).

What is available instead:

1. Set the name up front — `create_conversation_params.name` (§2) or the create
   call's `name` (`Claude2api` sends `"chat"`; `claude-ai-re-client` sends `""`).
2. Rename later — `PUT /api/organizations/{org}/chat_conversations/{uuid}` with
   `{"name": "…"}` (`Claude-API` `update_conversation_settings`).
3. Generate client-side: take the first N chars of the user prompt (the pragmatic
   choice — matches what our other adapters do).

→ Any dedicated `…/title` or `…/summary` endpoint is **[UNVERIFIED]**; the
`personalized_styles.summary` field is the closest documented `summary` key and it
is unrelated.

---

## 6. Non-streaming fallback

**There is none upstream.** `Claude-API`'s `generate_content` (non-streaming)
still POSTs to `/completion` with `Accept: text/event-stream` and just
accumulates `text_delta` into `full_text` (`client.py` `_send`, L771-869).
`Claude2api` likewise runs the SSE loop and buffers for `stream:false`
(`handlers/chat.go` `chatCompletionNonStream` → `runCompletion` with a nil
callback).

Non-streaming is purely a **client-side aggregation**. Our gateway should stream
upstream always and synthesize the non-streaming JSON at the end — that also
means a `stream:false` request must tolerate the same long TTLs
(`aiohttp.ClientTimeout(total=3600)`).

---

## 7. Usage / limits

### 7.1 In-stream quota (`message_limit`)

The richest documentation is `Claude-API._parse_message_limit_event` (L496-533):

```json
{
  "type": "message_limit",
  "message_limit": {
    "type": "within_limit",
    "windows": {
      "<window-name>": { "utilization": 0.35, "resets_at": 1761878400, "status": "within_limit" }
    }
  }
}
```

- `type`: `"within_limit"` | `"hit_limit"`.
- `windows`: map of named windows (e.g. rolling 5h / weekly). Each has
  `utilization` (0..1), `resets_at` (**unix seconds**), `status` (`"over_limit"`
  when exhausted).
- `Claude-API` computes `remaining_fraction = 1 - max(utilization)`,
  `is_hard_limit = (type == "hit_limit") || any(status == "over_limit")` and
  raises `QuotaExceededError` on hard limit.
- ⚠ It may arrive as a **mid-stream** event (before `message_stop`), so the
  adapter must not treat it as terminal.
- `Claude2api`'s `MessageLimitPayload` only decodes `{"type":"…"}` — it does not
  surface windows. Use `Claude-API`'s shape.
- `LLMCookieBridge` maps `error.resets_at` → `RateLimitError` (different envelope:
  an `error` event, §4.1).

### 7.2 HTTP 429

`Retry-After` header (seconds) — `Claude-API` raises `QuotaExceededError`;
`claude-ai-re-client` also regexes `"retry_after":\s*(\d+)` from the body when the
header is absent, and auto-falls-back from Opus → Haiku. Note
`claude-ai-re-client` claims a 403 whose body mentions `model` means "not
available on your tier" — a useful signal for model validation.

### 7.3 Other

- `PATCH /api/account/settings` exists (`Claude-API` L1281) — no repo reads a
  quota/usage field from it.
- `LLMCookieBridge` `refresh()` = `GET /api/organizations` is its auth probe.
- No dedicated `/api/organizations/{org}/usage*` endpoint appears in any repo.
  **[UNVERIFIED]**

---

## 8. Anti-bot: what fails and how the repos solve it

### 8.1 What fails

`claude-ai-re-client` README ("Phase 2 — TLS Fingerprint Bypass"):

> Direct `requests` calls are **blocked by Cloudflare's TLS fingerprint detection**
> — Solution: `curl_cffi` with `impersonate="chrome"` mimics Chrome's exact TLS
> handshake (cipher suites, ALPN, extensions)

So the failure is **JA3/TLS-fingerprint rejection at the Cloudflare edge**, not a
403-from-app. It manifests as `"Just a moment"` / `cloudflare` in the response
body (`claude_ai_client.py` L560-561 detects exactly that string) or a generic
non-200. Historically that's a `cf_clearance` challenge; the repos do not solve it
without a browser — they **avoid** it by (a) capturing the signed cookies from
real Chrome and (b) impersonating the TLS stack.

### 8.2 How the repos solve it

| repo | mechanism |
|---|---|
| `claude-ai-re-client` | **`curl_cffi.requests` with `impersonate="chrome"`** (Chrome/136 UA). Credentials come from a **real Chrome launched with `--remote-debugging-port` on 127.0.0.1** + Playwright `connect_over_cdp`; Cloudflare "passes automatically" because it's a genuine browser session. |
| `Claude2api` | **`github.com/bogdanfinn/tls-client`** with `profiles.Chrome_152`, a real cookie jar, `WithNotFollowRedirects()`, plus a full Chrome header set (`sec-ch-ua`, `sec-fetch-*`, `Accept-Encoding: gzip, deflate, br`). |
| `Claude-API` | plain `aiohttp` (no impersonation) — works only with a valid `sessionKey`; **no Cloudflare cookies**. Its UA is Chrome/135 **Linux**. |
| `LLMCookieBridge` | plain `httpx`; also cookie-only, no CF cookies. |

Signed cookies that must be **replayed, never forged** (`API_EN.md` §"Generated
Environment in sessionKey Mode"):

```text
routingHint    # sk-ant-rh-…, signed by the backend, issued at login/org-load
cf_clearance
__cf_bm        # short-lived bot-management cookie
_cfuvid
```

`Claude2api` synthesises *only* the client-side analytics identities
(`sessionKeyLC`, `ajs_anonymous_id`, `__ssid`, `_dd_s`, `_fbp`, `_gcl_au`,
`ion-vk`, the Datadog trace headers) and hard-codes UI cookies
(`CH-prefers-color-scheme=light`, `user-sidebar-visible-on-load=true`,
`user-sidebar-pinned=true`).

### 8.3 What this means for aibridge (Node/undici)

Same verdict as chatgpt/gemini, and it is a **hard blocker for a pure-Node
transport**: undici's JA3 is not Chrome's, so `/completion` will land in the CF
challenge. Required before any live call:

1. Capture the **full Cookie header** (incl. `routingHint`, `cf_clearance`,
   `__cf_bm`, `_cfuvid`) from a real Chrome tab — `login claude --cookie "…"`,
   exactly the gemini/chatgpt recipe.
2. Send a Chrome-consistent UA + `sec-ch-ua` + `sec-fetch-*` set (§3.2).
3. If CF still challenges, the Node adapter needs a TLS-impersonating transport
   (a sidecar, or `curl`-impersonate via a child process) — **do not** try to
   forge `cf_clearance`.
4. `__cf_bm`/`_cfuvid` are short-lived → expect re-capture every ~30 min,
   same rotation problem as gemini's `__Secure-1PSIDTS`.

---

## 9. Minimal working curl

Requires `<COOKIE>` = the full browser `Cookie` header and `<ORG>` from
`GET /api/organizations`. **1) probe session (aibridge `validate`):**

```bash
curl -sS -i 'https://claude.ai/api/organizations' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36' \
  -H 'Accept: */*' \
  -H 'Accept-Language: en-US,en;q=0.9' \
  -H 'anthropic-client-platform: web_claude_ai' \
  -H 'anthropic-device-id: <uuid>' \
  -H 'Cookie: <COOKIE>'
# 200 + [{"uuid":"<ORG>","name":"…","role":"…"}]  = logged in
# 401 = expired sessionKey / missing cookies
```

**2) one streaming completion (create → stream → delete):**

```bash
CONV=$(cat /proc/sys/kernel/random/uuid 2>/dev/null || python -c "import uuid;print(uuid.uuid4())")

# 2a. create the conversation (client-supplied uuid)
curl -sS -X POST "https://claude.ai/api/organizations/<ORG>/chat_conversations" \
  -H 'Content-Type: application/json' \
  -H 'Accept: */*' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36' \
  -H 'Origin: https://claude.ai' \
  -H 'Referer: https://claude.ai/new' \
  -H 'anthropic-client-platform: web_claude_ai' \
  -H 'anthropic-device-id: <uuid>' \
  -H 'Cookie: <COOKIE>' \
  -d "{\"name\":\"\",\"model\":\"claude-sonnet-5\",\"uuid\":\"$CONV\"}"

# 2b. stream one turn
curl -sS -N -X POST \
  "https://claude.ai/api/organizations/<ORG>/chat_conversations/$CONV/completion" \
  -H 'Content-Type: application/json' \
  -H 'Accept: text/event-stream' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36' \
  -H 'Origin: https://claude.ai' \
  -H "Referer: https://claude.ai/chat/$CONV" \
  -H 'anthropic-client-platform: web_claude_ai' \
  -H 'anthropic-device-id: <uuid>' \
  -H 'Cookie: <COOKIE>' \
  -d "{\"prompt\":\"[Human]\nSay exactly: pong\n\n[Assistant]\n\",\"model\":\"claude-sonnet-5\",\"parent_message_uuid\":\"00000000-0000-4000-8000-000000000000\",\"timezone\":\"UTC\",\"locale\":\"en-US\",\"rendering_mode\":\"messages\",\"turn_message_uuids\":{\"human_message_uuid\":\"$(python -c \"import uuid;print(uuid.uuid4())\")\",\"assistant_message_uuid\":\"$(python -c \"import uuid;print(uuid.uuid4())\")\"},\"attachments\":[],\"files\":[],\"sync_sources\":[],\"create_conversation_params\":{\"name\":\"\",\"model\":\"claude-sonnet-5\",\"include_conversation_preferences\":true,\"is_temporary\":false,\"enabled_imagine\":true}}"

# 2c. cleanup so it doesn't show in the sidebar
curl -sS -X DELETE \
  "https://claude.ai/api/organizations/<ORG>/chat_conversations/$CONV" \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36' \
  -H 'Cookie: <COOKIE>'
```

Expected stream: `event: message_start` → `content_block_start` →
`content_block_delta(text_delta)` ×N → `content_block_stop` → `message_delta` →
`message_stop` (§4). No `[DONE]` sentinel.

### 9.1 Models

Two ways, disagreeing by repo age:

- **Live catalog** (`Claude2api`, recommended):
  `GET /edge-api/bootstrap/{org_id}/app_start?statsig_hashing_algorithm=djb2&growthbook_format=sdk&cache_bust=1&include_system_prompts=false`
  → `claude_ai_available_models.models[].model_id`. This is what the web app
  itself calls; it returns the **catalog**, not an account-permission list, and
  the repo deliberately does no local allow-listing.
- **Hard-coded lists** (`Claude-API` `constants.Model`: `claude-sonnet-4-6`,
  `claude-opus-4-6`, `claude-haiku-4-5-20251001`; `claude-ai-re-client`:
  `claude-haiku-4-5`, `claude-sonnet-4-6`, `claude-sonnet-4-5`,
  `claude-haiku-4-5-20251001`, `claude-sonnet-4-5-20250929`, `claude-opus-4-7`,
  `claude-3-opus-20240229`; `Claude2api` default `claude-sonnet-5`).
  → **stale by ~Sep 2026**; treat the bootstrap call as source of truth and
  cache it per-org. Note `app_start` is on the **`edge-api`** subdomain path, and
  `statsig_hashing_algorithm=djb2` is required.

---

## 10. Suspicious / obfuscated code audit

Scanned all five trees (incl. `__pycache__`, Dockerfiles, `.github/workflows`,
`docker-compose.yml`) for `postinstall`, `preinstall`, `eval(`, `exec(`,
`base64.b64decode`, `atob(`, `fromCharCode`, `new Function`, `child_process`,
remote-fetch patterns (`httpbin`, `pastebin`, `ngrok`), `powershell -enc`,
`IEX`/`Invoke-Expression`:

- ✅ **No hits** in any of the five Claude repos. No install hooks, no eval, no
  base64-blob remote fetch, no obfuscation.
- ⚠ **Hygiene flags (not malware):**
  - `Claude-API` has committed **virtualenv artifacts** (`pyvenv.cfg`, `lib64/`,
    `claude_webapi/__pycache__/*.pyc`). Read source only; do not install.
  - `claude-ai-re-client` is framed as a **"Security Research Tool" with a
    `--jailbreak` flag** and a "stealth" mode that deletes conversations to hide
    usage; it stores the full cookie jar **in cleartext** at
    `%APPDATA%/claude_re/claude_session.json`. It launches real Chrome with
    `--remote-debugging-port` (bound to 127.0.0.1 with an ephemeral port, which is
    the responsible way to do it). Adopt the *technique*, not the intent — and
    never ship a `--jailbreak` preset.
  - `Claude2api`'s `handlers/tools.go` executes arbitrary local shell commands
    (`Bash`, `Write`, `Edit`) to *simulate* Claude Code's tools over the text-only
    web API. That is a deliberately sandbox-unsafe design. **Do not port it.**
  - `claude2api-deploy` only ships docs for a *different* upstream fork
    (`pushzx/claude2api`); its `POST /api/accounts/test` "banned account"
    detection implies that upstream reuses scraped account pools. Not a template
    for aibridge.

---

## 11. Reference repos

| repo | lang / license | last push | what to take from it |
|---|---|---|---|
| [aurora-develop/Claude2api](https://github.com/aurora-develop/Claude2api) | Go / **no LICENSE** | 2026-09-05 | **primary.** Cookie synthesis, Chrome-152 tls-client, org/create/delete, SSE loop, `app_start` model catalog, `API_EN.md` CF/routing cookie notes |
| [cyber-wojtek/Claude-API](https://github.com/cyber-wojtek/Claude-API) | Python / MIT | 2026-05-28 | `verify_google` exchange, file upload, `stop_response`, `personalized_styles`, full `message_limit` parsing, ChatSession multi-turn |
| [Adithyan-Defender/claude-ai-re-client](https://github.com/Adithyan-Defender/claude-ai-re-client) | Python / no LICENSE | 2026-04-25 | curl_cffi Chrome impersonation + real-Chrome/CDP credential capture; Cloudflare-JA3 failure mode |
| [realnoob007/claude2api-deploy](https://github.com/realnoob007/claude2api-deploy) | docs only | 2026-03-24 | deployment shape only; account pool/SOCKS/Postgres ideas |
| [tkgo11/LLMCookieBridge](https://github.com/tkgo11/LLMCookieBridge) `providers/claude.py` | Python / MIT | 2026-10-26 | ⚠ **stale** legacy SSE (`{"completion":…}`); cross-check on org-discovery/create only |

---

## Open questions (need a live capture with user permission)

1. **`/api/auth/login_methods`** — does it exist, and what does it return
   (needed for the generic "does this login page offer Google?" checkbox). Not in
   any repo.
2. **Is an explicit `POST chat_conversations` required before `/completion`?**
   `claude-ai-re-client` says yes; `Claude-API` says the embedded
   `create_conversation_params` suffices. Implement both, verify live.
3. **`anthropic-client-version: 1.0.0`** — still sent by the current web client?
   (`Claude-API` only, from 2026-05.)
4. **`anthropic-dangerous-direct-browser-access`** — used by claude.ai web?
   (Zero repos.)
5. **Attachment encoding** — `files[]` as `{file_name,file_type,file_size,file_base64}`
   (Claude2api struct) vs `file_uuid` from
   `/conversations/{uuid}/wiggle/upload-file` (Claude-API path)?
6. **Title/summary endpoint** — none found; is there a `…/title` or `…/summary`?
7. **`message_limit` window names and real values** (which windows, `resets_at`
   units); the full SSE sample in §4.2 is reconstructed, not captured.
8. **Current model IDs** — `claude-sonnet-5` (Claude2api, 2026-09) vs
   `claude-sonnet-4-6` (Claude-API, 2026-05). Use `app_start`.
9. **CF cookie TTL** — how long is a captured `__cf_bm`/`cf_clearance` pair good
   for (analogous to gemini's ~40 min PSIDTS)?
10. **`turn_message_uuids` / `parent_message_uuid` semantics** when resuming via
    `GET .../chat_conversations/{uuid}?tree=True…` — which uuid becomes the new
    parent?
11. **Timezone** — does it need to match the account's, or is any IANA value fine?

---

## aibridge adapter sketch (for `src/providers/claude.ts`)

```ts
// contract mapping (all verified-in-source endpoints)
isLoggedIn(page, auth)  →  page.evaluate(fetch('/api/organizations')) → 200 + non-empty array
capture(page, auth)      →  full Cookie header → parse sessionKey / lastActiveOrg /
                            anthropic-device-id / routingHint / cf_* ; org = lastActiveOrg
                            ?? GET /api/organizations → [0].uuid
captureNoBrowser()       →  n/a  (claude.ai is never anonymous)
validate(auth)           →  GET /api/organizations  → throws AuthExpiredError on 401
*chat(auth, msgs, opts)  →  (ensure conversation) POST /completion
                            → yield reasoning on delta.type === 'thinking_delta'
                            → yield content   on delta.type === 'text_delta'
                            → stop on 'message_stop'
                            → message_delta.delta.stop_reason → finishReason
```

Chunk mapping: `content_block_start{type:'thinking'}` opens the reasoning block,
`content_block_start{type:'text'}` the content block, `index` disambiguates them
(`Claude-API` tracks `open_blocks[index]` — copy that pattern, not the code).
`stop_reason`: `end_turn`→`stop`, `max_tokens`→`length`, `stop_sequence`→`stop`.

**Blockers to resolve before implementation:** §18 (TLS impersonation) and TODO 4
(cookie-rotation persistence) — see `AGENTS.md` TODOs.
