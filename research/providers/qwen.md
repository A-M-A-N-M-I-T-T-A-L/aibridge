# Qwen Web Chat (chat.qwen.ai) — Reverse-Engineered Provider Spec

Research date: 2026-10-26. Primary target repo: https://github.com/encryptarun/qwen-api (docs-only; no source committed).
Cross-verified in **code** (fetched raw files) from:

- `angyedz/QwenFreeApi` (JS, master, updated 2026-08) — `src/qwen-client.js`, `src/config.js`, `src/chat-adapter.js`, `src/account-store.js`, `scripts/login.js`, `scripts/offline-sse-test.js`
- `Godde3s/qwen-free-api` (Go, main, updated 2026-10) — `internal/qbridge/qwen.go`, `internal/qbridge/features.go`
- `youssefvdel/qwengate` (TS, dev, MIT, 205★) — `src/services/qwen.ts`, `qwenModels.ts`, `qwenFileUpload.ts`, `tokenRefresh.ts`

Anything not seen in those sources is marked **UNVERIFIED**.

---

## 1. Auth model

- **Token**: JWT (HS256, starts `eyJ...`). Stored in the web UI at **localStorage keys `token`** and `active_token` (verified fallback in `angyedz/QwenFreeApi/scripts/login.js`), **and** sent upstream purely as a **cookie** `token=<JWT>` (Go: `qwenHeaders` → `h.Set("Cookie", "token="+token)`; qwengate: `cookieStr = token=...`). No repo observed sending `Authorization: Bearer` upstream; Bearer in encryptarun/qwen-api is that proxy's own auth layer only. `buildCookieHeader` also appends other captured cookies + generated `ssxmod_itna`/`ssxmod_itna2` (an `angyedz` detail).
- **JWT claims observed**: `{"id":"<uuid>","last_password_change":1790414169,"exp":1795585236,...}` (example in encryptarun README). Delta ≈ 59.8 days → token lifetime ~60 days after issuance. Refresh flow exists: **`POST https://chat.qwen.ai/api/v2/auths/refresh`** body `{"refresh_token": "<string>"}` → response `data.data.token`, `data.data.refresh_token` (verified in `qwengate/src/services/tokenRefresh.ts`).
- **Login**: email+password (qwengate `loginFresh` automates via Playwright/Chromium), or Google/GitHub OAuth (Godde3s README). Phone/QR: **UNVERIFIED**. Token capture without browser: DevTools → localStorage `token` (encryptarun + angyedz manual mode), or F12 → Application → Cookies → `token` (Godde3s). Profile check `GET /api/v1/auths/` returns email/username (open-webui-style API, seen in login.js).
- **Anonymous/guest mode exists**: yes. `chat_mode: "guest"` in both `/api/v2/chats/new` and `/api/v2/chat/completions` bodies, no cookie, with Aliyun Baxia anti-bot headers `bx-ua`, `bx-umidtoken`, `bx-v` (Go `_guest` builder). Works from residential IPs; datacenter IPs get RGV587 captcha unless real captured Baxia headers are replayed (`cmd/qwen-bx` writes `qwen-bx.json` with `{"bx-ua","bx-umidtoken","bx-v"}`). `bx-v` value seen: `"2.5.36"` (qwengate) / `"2.5.37"` (Go). Umid token source: `GET https://sg-wum.alibaba.com/w/wu.json`, value starting `T2gA`.

## 2. Chat endpoint spec

Two-step flow (both verified in `angyedz` qwen-client.js and Go qwen.go):

**Step 1 — create chat:**
`POST https://chat.qwen.ai/api/v2/chats/new`

Go body (exact keys):
```json
{"title":"New Chat","models":["qwen3.8-max"],"chat_mode":"normal","chat_type":"t2t","timestamp":1758860000000,"project_id":""}
```
(`angyedz` sends the same keys without `title`, plus `chatId:""` and `chat_mode:"normal"`; guest mode uses `chat_mode:"guest"`.) Response: `{"success":true,"data":{"id":"<chat_id>"}}` (Go parse struct). Errors: `{"success":false,"data":{"code":"...","message":"..."}}`.

**Step 2 — stream completion:**
`POST https://chat.qwen.ai/api/v2/chat/completions?chat_id=<CHAT_ID>` (query param optional per qwengate: `chat_id` set only when present; body carries `chat_id: <chatId>|null`).

Headers (union from Go `qwenHeaders`, angyedz `buildHeaders`, qwengate `createQwenStream`; all actually `Set` in code):
`accept: application/json, text/event-stream` (Go) / `application/json` (angyedz), `content-type: application/json`, `origin: https://chat.qwen.ai`, `referer: https://chat.qwen.ai/c/<CHAT_ID>` (new chat: `.../c/new-chat`), `source: web`, `version: <SPA build id>` — **critical, changes with FE releases (seen: `0.2.83`, `0.2.91`, `0.2.66`); stale value → WAF/`Bad_Request`/504**, `x-request-id: <uuid>`, `x-accel-buffering: no`, `timezone: <IANA tz>`, `user-agent` (real Chrome desktop), `accept-language`, `sec-ch-ua`/`sec-ch-ua-mobile`/`sec-ch-ua-platform`/`sec-fetch-*` client-hint set, `cookie: token=<JWT>` **only this cookie (no Authorization header)**; guest mode adds `bx-ua`, `bx-umidtoken`, `bx-v`.

**Request body (complete, exact key names)** — from `angyedz` `buildChatBody` (comment: "upstream не принимает «минимальное» тело — только точную форму, которую шлёт живой SPA ... иначе Aliyun WAF отвечает FAIL_SYS_USER_VALIDATE") и qwengate `QwenPayload` interface (identical):

```json
{
  "stream": true,
  "version": "2.1",
  "incremental_output": true,
  "chatId": "<chat_id>",           // angyedz sends both casings; Go sends only chat_id
  "chat_id": "<chat_id>",
  "chat_mode": "normal",           // "guest" for anonymous
  "model": "qwen3.8-max",
  "parent_id": null,               // qwengate: nullable string, parentId of the turn
  "timestamp": 1758860000000,
  "messages": [{
    "id": null,
    "fid": "<uuid>",
    "parentId": null,
    "childrenIds": [],
    "role": "user",
    "content": "<text>",
    "user_action": "chat",
    "files": [],
    "timestamp": 1758860000000,
    "models": ["qwen3.8-max"],
    "model": "",
    "chat_type": "t2t",
    "feature_config": {
      "thinking_enabled": false,
      "output_schema": "phase",
      "research_mode": "normal",
      "auto_thinking": false,
      "thinking_mode": "Auto",       // also seen "Thinking", "Disabled"
      "thinking_format": "summary",
      "auto_search": false,
      "code_interpreter": false,
      "plugins_enabled": false,
      "function_calling": false,
      "enable_tools": false,
      "enable_function_call": false,
      "tool_choice": "none"
    },
    "extra": { "meta": { "subChatType": "t2t" } },
    "sub_chat_type": "t2t",
    "parent_id": null
  }]
}
```

`chat_type` values seen in code (`getChatType`, angyedz): `t2t` (default), `search`, `t2i`, `image_edit`, `t2v`, `deep_research`, plus `image_edit`; payload-level `sub_chat_type` mirrors it.

**Multi-turn context**: upstream is the source of truth — you do NOT need a full messages list. Each request carries **one user `message`** bound to `chat_id` (+ `parent_id` for the turn chain); the thread keeps prior turns server-side. Implementations diverge on safety: angyedz folds the *entire client history* into the first message of a fresh thread as a JSONL envelope ("# Conversation history (JSONL)" / "# Current message" markers) and, when reusing an existing `chat_id`, still sends a folded envelope because "Qwen does not reliably reconstruct context from chat_id" (their test comment). Go/qwengate work stateless — each request is a fresh throwaway chat (Go deletes it after: `DELETE https://chat.qwen.ai/api/v2/chats?ids=<chat_id>`). Three options for an aibridge-style package: (a) qwen-side thread reuse with single current message, (b) throwaway chat per request with folded history, (c) encryptarun's method: full OpenAI `messages` each turn + hidden `<!-- qwen_metadata: {"response_id":"...","request_id":"..."} -->` in assistant content to reattach to the same upstream chat.

**Gotcha (qwengate code comment, exact)**: "Only send tools via feature_config.local_mcp (Qwen native format). Do NOT inject top-level tools/tool_choice — that triggers OpenAI compatibility mode which silently downgrades thinking_format to summary."

## 3. Streaming wire format — SSE

Content-type `text/event-stream`. Lines `data: <JSON>`; **no `event:` field**; ends with either `data: true` (boolean true, verified in parsers of both JS and noted in angyedz), or `data: [DONE]`, or a frame with `delta.status === "finished", "phase": "answer"` (some versions end without any terminal marker).

Raw sample — verbatim `SAMPLE` array in `angyedz/QwenFreeApi/scripts/offline-sse-test.js` (described as "реальном формате 0.2.83"):

```
data: {"response.created":{"chat_id":"abc","parent_id":"p1","response_id":"r1","response_index":"0"}}
data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","extra":{"summary_title":{"content":["Reasoning"]},"summary_thought":{"content":["First thought","Second thought"]}}}}]}
data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","status":"finished"}}]}
data: {"choices":[{"delta":{"role":"assistant","content":"Hello, ","phase":"answer","status":"typing"}}]}
data: {"choices":[{"delta":{"role":"assistant","content":"world!","phase":"answer"}}]}
data: {"choices":[{"delta":{"content":"","role":"assistant","status":"finished","phase":"answer"}}]}
data: true
```

Frame JSON notes (all from parsers `parseQwenSSE` / Go `qwenSSEEvent`):
- `response_id` — upstream may interleave multiple competing candidate responses; lock onto the first `response_id` and drop others (angyedz `acceptFrame`).
- `delta.phase`: `"thinking_summary"` | `"answer"`. Reasoning paragraphs arrive as a **growing array** `delta.extra.summary_thought.content` — emit only new items (dedupe by length). Also `delta.reasoning_content` and `delta.reasoning` fields.
- Text deltas: `delta.content` (alternates seen: `delta.text`, top-level `choices[0].text`, terminal `choices[0].message.content`, array form `content:[{"type":"output_text","text":...}]`). Some models emit `Ӈ...Ӊ` inline inside `content`; the JS adapter extracts it into `reasoning_content` deltas (verified `processThinkBuffer`).
- Terminal metadata frames: `response.created`, `response.updated` (ignored). `usage` frame: `{"usage":{"input_tokens":n,"output_tokens":n,"total_tokens":n}}`.
- In-stream errors (verify these JSON keys): `{"error":{"details":"...","message":"...","code":"..."}}`; app error `{"success":false,"data":{"code":"RateLimited","num":7}}` (num = wait hours); WAF/captcha `{"ret":["FAIL_SYS_USER_VALIDATE","<details>",...]}` or `ret` containing `RGV587_ERROR` with `data.url` challenge link.

## 4. Models

- Live catalog: **`GET https://chat.qwen.ai/api/models`** (open-webui shape; qwengate + angyedz both hit it). `{ "data": [ { "id": "<model_id>", "owned_by": "qwen", "info": { "created_at": ..., "meta": { "max_context_length": n, "max_summary_generation_length": n, "modality": [...], "short_description": "...", "description": "...", "capabilities": {...} } } } ] }`.
- Text model IDs (seen in code/config, exact strings): `qwen3.8-max`, `qwen3.7-max`, `qwen3.7-plus`, `qwen3.6-plus`, `qwen3.5-plus`, `qwen3-coder-plus`, `qwen3.8-max-preview`, `qwen3.6-max-preview`, `qwen3.6-27b`, `qwen3.6-35b-a3b`, `qwen3.5-flash`, `qwen3.5-omni-flash`, `qwen3.5-omni-plus`, `qwen3.5-397b-a17b`, `qwen3-max-2026-01-23`, `qwen-plus-2025-07-28`, `qwen3-vl-plus`, `qwen3-omni-flash-2025-12-01`. encryptarun adds `qwen3.8-omni-flash`. Context/output limits per model (from `/api/models` snapshot 2026-08-07, angyedz `MODEL_LIMITS`): qwen3.8-max 1,000,000/131,072; qwen3.7-plus 1,000,000/65,536; qwen3.7-max 1,000,000/81,920; qwen3-coder-plus 1,048,576/65,536.
- Special modes are `chat_type`/model-suffix switches (search, t2i, t2v, deep_research, image_edit), plus proxy-side model names `qwen-image`, `qwen-video`, `qwen-deep-research`, `qwen-web-dev`, `qwen-full-stack`, `qwen-slides` (encryptarun only).
- **Premium/free distinction: UNVERIFIED** — encryptarun spec only notes "Inclusion does not guarantee account access or remaining quota"; per-account daily quota observed via `RateLimited` errors; Godde3s notes 403 "model not allowed for this account" (account-level model gating, no pricing code found).

## 5. Gotchas

- **SPA `version` header** must match the live web build; outdated → WAF slider / 504 / `Bad_Request` (angyedz README, qwengate comment "required or Qwen returns Bad_Request").
- **WAF/anti-bot (Aliyun Baxia)**: detect via `content-type: text/html` or body matching rgv587|RGV587_ERROR|punish|action=deny|pureDenyWait|_____tmd_____|x5secdata|FAIL_SYS_USER_VALIDATE|aliyun_waf|baxia (both repos' regexes), or HTTP 504. Client-hint headers (`sec-ch-ua` etc.) materially help (qwengate comment: "critical for WAF bypass").
- **Rate limit / expired / session error shapes**:
  - App-level: `{"success":false,"data":{"code":"RateLimited","num":<hours>,"details":"..."}}` — daily per-account quota (qwengate throttles `num` hours; angyedz cools 6h).
  - `{"success":false,"data":{"code":"Not_Found"|"UpstreamError"|...}, "message": "..."}`.
  - HTTP 401 (`unauthorized`; message variant "session has expired") → token dead; 403 forbidden (model gated/blocked); 429 rate limited; 504 WAF.
  - In SSE `data:` frames: `{"error":{"details": "...", "message": "...", "code": "..."}}` (Go `extractQwenSSEError`).
  - "chat is in progress" in `data.details` → retryable after 2-4s (qwengate).
- **Message length**: max **131,072 characters** per message; overflow → upload as file ( qwengate `QWEN_CONTENT_CHAR_LIMIT`, from Qwen UI error text).
- **File attachment to message** (`messages[].files[]`): complex nested object captured from browser HAR (exact interface in qwengate `QwenFileAttachment`): `{type:"file"|"image", file:{id,user_id,meta:{name,size,content_type,parse_meta:{parse_status}},filename,url,...}, id, url, name, collection_name, progress, status:"uploaded", greenNet:"success", size, error, itemId, file_type, showType, file_class, uploadTaskId}`.
- **Upload pipeline** (verified qwengate `qwenFileUpload.ts`):
  1. `POST https://chat.qwen.ai/api/v2/files/getstsToken` body `{"filename":"a.txt","filesize":"1024","filetype":"file"|"image"}` → `data:{access_key_id,access_key_secret,security_token,bucketname,region,endpoint,file_id,file_path,file_url}`.
  2. `PUT` bytes to Alibaba OSS: URL `https://{bucketname}.{endpoint-host}/{objectKey}`; headers `Authorization: OSS <access_key_id>:<base64(hmacsha1(secret, canonical))>`, `x-oss-security-token`, `Date`; canonical = `PUT\n\n<content-type>\n<Date>\nx-oss-security-token:<securityToken>\n/<bucket>/<objectKey>`.
  3. non-image only: `POST /api/v2/files/parse` `{"file_id":"<id>"}`; poll `POST /api/v2/files/parse/status` `{"file_id_list":["<id>"]}` until `data.data[0].status` = `success`|`failed`. Images skip parsing.
  - `user_id` = first segment of `file_path` (`"<user_id>/<file_id>_<filename>"`). Limits (encryptarun docs, not code-verified): images 5×20 MB, docs 5×20 MB, audio 1×2 GB, video 1×2 GB.
- Other endpoints verified: settings `POST /api/v2/users/user/settings/update` (qwengate, payload includes `tools_enabled`, `memory`, `personalization.instruction`); delete chats `DELETE /api/v2/chats?ids=<id>`; delete-all `DELETE /api/v2/chats/`.
- Region blocks: not directly observed in code; Baxia captcha from datacenter IPs is the practical blocker (Go README). Other UNVERIFIED.

## 6. Implementation-ready snippets (with repo paths)

**curl — Step 1+2 in account mode** (composed verbatim from `Godde3s/qwen-free-api/internal/qbridge/qwen.go`; angyedz equivalent adds `chatId:""` to chats/new body and full client-hint headers):

```bash
TOKEN="<JWT from localStorage/cookie 'token'>"
# 1) create chat
curl -sS 'https://chat.qwen.ai/api/v2/chats/new' \
  -H 'content-type: application/json' -H 'source: web' -H 'version: 0.2.91' \
  -H 'x-request-id: 11111111-2222-3333-4444-555555555555' \
  -H 'origin: https://chat.qwen.ai' -H 'referer: https://chat.qwen.ai/c/new-chat' \
  -H 'user-agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36' \
  -H "cookie: token=$TOKEN" \
  --data-raw '{"title":"New Chat","models":["qwen3.8-max"],"chat_mode":"normal","chat_type":"t2t","timestamp":1758860000000,"project_id":""}'
# -> {"success":true,"data":{"id":"<CHAT_ID>"}}

# 2) stream completion
curl -sS -N "https://chat.qwen.ai/api/v2/chat/completions?chat_id=<CHAT_ID>" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H 'source: web' -H 'version: 0.2.91' -H 'x-request-id: <uuid>' -H 'x-accel-buffering: no' \
  -H 'timezone: America/New_York' -H 'origin: https://chat.qwen.ai' \
  -H 'referer: https://chat.qwen.ai/c/<CHAT_ID>' \
  -H 'user-agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36' \
  -H "cookie: token=$TOKEN" \
  --data-raw '{"stream":true,"version":"2.1","incremental_output":true,"chat_id":"<CHAT_ID>","chat_mode":"normal","model":"qwen3.8-max","parent_id":null,"timestamp":1758860000000,"messages":[{"fid":"<uuid>","parentId":null,"childrenIds":[],"role":"user","content":"Hello","user_action":"chat","files":[],"timestamp":1758860000000,"models":["qwen3.8-max"],"chat_type":"t2t","feature_config":{"thinking_enabled":false,"output_schema":"phase","research_mode":"normal","auto_thinking":false,"thinking_mode":"Auto","thinking_format":"summary","auto_search":false},"extra":{"meta":{"subChatType":"t2t"}},"sub_chat_type":"t2t","parent_id":null}]}'
```

- SSE consumer, Node (battle-tested incl. multi-candidate response lock, `Ӈ...Ӊ` extraction, usage, terminal variants): `angyedz/QwenFreeApi/src/chat-adapter.js` (`parseQwenSSE`).
- Minimal Go client incl. WAF classification, guest/Baxia synthesis, JWT decode: `Godde3s/qwen-free-api/internal/qbridge/qwen.go`.
- File upload (STS→OSS→parse): `youssefvdel/qwengate/dev/src/services/qwenFileUpload.ts`.
- Token refresh: `youssefvdel/qwengate/dev/src/services/tokenRefresh.ts`.
- Playwright login/token capture: `angyedz/QwenFreeApi/scripts/login.js`.

## 7. License / portability

- `encryptarun/qwen-api`: **MIT** (badge + LICENSE file) — but the repo contains **no source code** (only README/WORKFLOW/OpenAPI spec/Actions); the implementation runs as a private Cloudflare Worker. Nothing to port beyond README text/snippets; attribution not required by MIT but the absence of code means reimplement from its documented behavior.
- `Godde3s/qwen-free-api`: MIT. `youssefvdel/qwengate`: MIT. Both safe to port with attribution/notice retained.
- `angyedz/QwenFreeApi`: **no LICENSE file observed** → all-rights-reserved by default; consult author before direct porting (clean reimplementation from observed wire format is standard practice here).

## 8. Other Qwen web implementations

- `LLM-Red-Team/qwen-free-api` — the historically canonical Node/TS one; **now 404 on GitHub (org removed)**. Survives as forks, e.g. `xiaoY233/Qwen-Free-API` (updated 2026-02), `Yanyutin753/qwen-free-api` (2024). These target the older Alibaba chat backends; cookie `token` based; largely superseded.
- `aigem/qwen-free-api-worker` — Cloudflare Worker targeting old domain `chat.qwenlm.ai` (legacy).
- `youssefvdel/qwengate` (aka qwen-gate, MIT, 205★) — TS/Bun; email+password Playwright login, browserless TLS-impersonated fetch (`wreq-js`), per-account rotation + throttling, native `local_mcp` tool support, file upload, `/api/v2/auths/refresh`.
- `Godde3s/qwen-free-api` (MIT) — single Go binary; stateless throwaway-chats, Guest mode + Baxia header capture (`cmd/qwen-bx`, `cmd/qwen-login`), OpenAI+Anthropic.
- `angyedz/QwenFreeApi` — Node/Express; persistent chat threads, Playwright + manual token, ssxmod cookie generation, JSONL history folding.
- Also: `y13sint/FreeQwenApi` (Node browser-automation based), `Staks-sor/qwen_free_api` (Python CLI), `spf3509/FreeAI-Gateway` (multi-provider incl. Qwen). Differences vs target repo: they all talk to `chat.qwen.ai` directly with cookie `token` JWT (encryptarun hides it behind Bearer proxy).

---

## 9. Live verification (2026-12-27, Brave 159 / CDP)

- **Session / JWT TTL**: Captured 17 cookies + `localStorage.token` via `aibridge login qwen --from-chrome 9222` (`spaVersion` confirmed live: `qwen-chat-fe/0.3.74`). Live access JWTs are **short-lived (~15 min)** (not 60 days as in older captures); the page automatically calls `GET https://auth.qwen.ai/api/v2/auths/refresh` using the `refresh_token` cookie.
- **Plain HTTP**:
  - `GET /api/v1/auths/` (with `Authorization: Bearer`, `source: web`, `version: 0.3.74`): **200 OK**.
  - `GET /api/models`: **200 OK** — returned **2 account-scoped models**: `qwen3.7-plus` and `qwen3.8-max` (both advertise `vision`, `document`, `video`, `audio`, `thinking`, `search` capabilities). `qwenModels` in `src/providers/qwen.ts` retains the broader catalog list until registry changes are approved.
  - `GET /api/v2/chats/?page=1&exclude_project=true` without `Authorization: Bearer` returns HTTP 200 `{"success":false,"data":{"code":"Unauthorized","details":"401 Unauthorized"}}`.
  - `POST /api/v2/chat/completions`: **HTTP 200 `{"ret":["FAIL_SYS_USER_VALIDATE",...]}`** (Aliyun WAF challenge).
- **Headless Chromium (`brave.exe --headless`)**: Initial load succeeded with injected cookies (scoped to `url: "https://chat.qwen.ai"` to avoid host-only vs `.qwen.ai` cookie duplicates) and `localStorage.token`/`active_token`. Observed DOM selectors:
  - Composer: `textarea.message-input-textarea` (`placeholder="Ask Qwen"`)
  - Temporary chat toggle: `button[aria-label="Temporary Chat"]`
  - Model header: `.header-left` (showed `Qwen3.7-Plus`)
  - Captcha overlay: `[id*='baxia'], [class*='baxia'], .nc-container, iframe[src*='captcha'], iframe[src*='punish']`
  - Sending triggered Aliyun Baxia's interactive slider: `"Access Verification — For better experience, please slide to complete the verification process before accessing the web page."`
- **Real running Brave (CDP throwaway tab)**: **Also blocked** by Aliyun Baxia's interactive slider (`title: "Verification"`, `"Drag to complete the puzzle"`).
- **Verdict**: Keep `beta: true`. `aibridge` does **not** bypass or solve captchas. An optional `qwenBrowserTransport` (`setQwenBrowserTransport`) is exported for environments where the web UI loads without a challenge, and fails cleanly with `ProviderRequestError(..., 403)` when verification appears.

---

## 10. `encryptarun/qwen-api` review & live re-verification (2026-12-31, Brave 159 / CDP)

Re-inspected `https://github.com/encryptarun/qwen-api` (`README.md`, `qwen.json` OpenAPI 3.1.0 spec — MIT, docs-only; source runs on a private Cloudflare Worker at `qwen.aikit.club`; **never send user credentials to any third-party proxy**):

- **Refresh flow (live-verified 200 OK from plain Node HTTP!)**:
  - `GET https://auth.qwen.ai/api/v2/auths/refresh` with `source: web`, `version: 0.3.82`, `timezone: new Date().toString().replace(/\s*\(.+\)$/, "")`, `x-request-origin: https://chat.qwen.ai`, and `cookie` containing httpOnly `refresh_token`.
  - Returns `{ success: true, data: { access_token, refresh_token, id, email, name, ... } }`. Access JWT expires in **900 s (15 min)** (`exp - iat = 900`); `refresh_token` lasts ~30 days.
  - Accepted pasted key formats: `base64(access_token|refresh_token)`, raw `access_token|refresh_token`, plain JWT, or plain `refresh_token`.
  - Note: `document.cookie` does **not** carry `token` on live sessions — `localStorage.token` must be mirrored into `cookie: token=<JWT>` alongside `Authorization: Bearer <JWT>`.
- **SPA version & DOM updates**:
  - Live SPA version bumped: `qwen-chat-fe/0.3.82` (`baxia/2.5.38`, `awsc.js`).
  - Composer changed from `textarea.message-input-textarea` to `div[contenteditable="true"].index-module__content-editable___UDmc6`.
  - **Bug fixed**: Old selector `[id*='baxia']` matched the invisible `<script id="aplus-baxia">` tag (`0×0`) on every logged-in page and falsely threw `Access Verification`. Fixed to ignore `SCRIPT`/`STYLE`/`LINK`/`META` and check rendered bounds (`> 10×10 px`) or visible challenge text.
- **Models & capabilities**:
  - Account `/api/models` returned 2 models: `qwen3.7-plus` and `qwen3.8-max`, both with **`max_context_length: 1,000,000`** (updated in `adapter-bridge.ts`).
  - `encryptarun/qwen-api` documents `qwen4-max`, `qwen3.8-omni-flash`, `qwen3.5-omni-plus`, retired alias `qwen3-coder-plus` → `qwen3.7-plus`, and `thinking_mode` (`fast`/`auto`/`thinking`) mapped from `reasoning_effort`.
- **Captcha / WAF reality (both plain HTTP and real Brave)**:
  - `GET /api/v1/auths/`: **200 OK**.
  - `POST /api/v2/chats/new`: **200 OK** (returned real `chat_id`).
  - `DELETE /api/v2/chats/<id>`: **200 OK**.
  - `POST /api/v2/chat/completions`: **HTTP 200 `{"ret":["FAIL_SYS_USER_VALIDATE","RGV587_ERROR::SM::..."],"data":{"url":"...action=captchacappuzzle..."}}`**.
  - Fresh headless Brave (`--headless=new`) AND fresh real Brave CDP throwaway tab on `https://chat.qwen.ai/`: **both** rendered `title: "Verification"` (`Access Verification — Drag to complete the puzzle`).
  - Even `encryptarun/qwen-api`'s own `qwen.json` documents `error.code: "captcha_required"` (*"stop automatic retries and use Qwen's normal verification flow"*).
- **Verdict**: Keep `beta: true`. Implemented token parsing, automatic `auth.qwen.ai` refresh + cookie sync, `0.3.82` header update, `1M` context capability, retired alias routing, `thinking_mode` / `reasoning_effort` mapping, `response.created` session metadata + `conversationId` reuse, `response_id` stream locking, and visible-only captcha detection.

