# Z.ai web chat (chat.z.ai) — reverse-engineered spec

Primary source: **D3-vin/GLM-ZAI-2API** (Go, v1.1.0, 9 commits, 55★). Cross-checked against
xaoLiu1222/zai-openai-proxy (Node/Puppeteer), orbitoo/zai2api (Python),
iloveroblox1234629-create/z-ai-opencode-bridge (`docs/zai-api-notes.md`, HAR 2026-07/2026-08).
Two facts also verified **live**: `GET https://chat.z.ai/api/v1/auths` returns guest JSON
(`{"id":"...","email":"guest-<ts>@guest.com","name":"Guest-<ts>","role":"guest",...}`).

Caveat: repo targets the current (2026) GLM-5/GLM-4.7 lineup; the user-mentioned GLM-4.6 era
is documented in the bridge's model list below. Endpoints/headers are the same generation.

---

## 1. Auth

- **Base**: `https://chat.z.ai` (const `baseURL`, `internal/app/zai.go`).
- **Guest flow (no account needed)**, `ZaiSession.initialize()` in `internal/app/zai.go`:
  1. `POST /api/v1/auths/guest` body `{}` (warm-up; retry with `{}` if step 2 yields no token).
  2. `GET /api/v1/auths/` — **no auth header**, returns JSON with `token` (guest JWT, `eyJ...`).
     Live-verified: also contains `id`,`email`,`name`,`role`,`token_type`,`permissions`;
     bridge notes say it also sets an HttpOnly `token` **cookie**.
  3. `userID`/`userName` are decoded from the **JWT payload** (`jwtPayload`): `payload["id"]`,
     `payload["email"]` (email before `@`). JWT is standard base64url-payload JWT (`ponytail`
     comment: original JS adds `==` and uses std base64).
- **Real account**: no password flow in code. The repo takes `ZAI_TOKEN` from `.env` and
  validates it via `GET /api/v1/auths/` with `authorization: Bearer <jwt>` (`probeZaiAccount`,
  `internal/app/zai.go`); README instructs users to copy it from
  **DevTools → Application → Local Storage → key `token`** (documented in README, not code).
  Pool file `ZAI_TOKENS_FILE` = one JWT per line (`internal/app/zaitoken.go`).
- **Token lifetime / refresh**: UNVERIFIED numerically. Observed policy: on chat `401`
  (`errZAIUnauthorized`) the bridge re-initializes the session (guest re-auth or rotation to
  next pooled JWT) and retries (once, `zaiSendAttempts()` base = 2). `classifyAuthCheck`
  treats HTTP 401/403/410 on `/api/v1/auths/` as "dead". No refresh endpoint in code;
  xaoLiu1222 says "guest token auto-renewal on 401".
- Fe-version is scraped once per session from the homepage HTML: regex `prod-fe-\d+\.\d+\.\d+`
  (`feVersionRegex`), default `prod-fe-1.0.185` (older captures: `prod-fe-1.1.71`,
  `prod-fe-1.0.118` — it changes frequently with deploys).

## 2. Chat flow

- **No server-side chat creation.** No `POST /api/v1/chats/new` anywhere in this repo.
  `chat_id` is a locally generated UUID v4 (`uuidV4()` in `zai.go`; new one per logical
  conversation; `X-Fresh-Session: true` → new `chat_id`). Messages/`chat_id`(s) of the
  OpenAI conversation history are stored bridge-side and forwarded in full on every request.
  Whether the official frontend calls `/api/v1/chats/new` first: UNVERIFIED (not needed here).
- **Endpoint**: `POST /api/v2/chat/completions` (`zai.go doZAIRequest`). Older bundle legacy
  route was `POST /api/chat/completions`, agent mode `POST /api/agent/v2/chat/completions`
  (bridge notes). `POST /api/v1/chat/completions` and friends → 404.
- **URL query params**: this repo sends none; bridge notes observed
  `POST /api/v2/chat/completions?...fingerprint params...&signature_timestamp=<ms>` (UNVERIFIED here).
- **Body** (struct `zaiRequestBody` in `zai.go` — exact JSON keys):
  ```json
  {
    "model": "glm-5.3",
    "chat_id": "<uuid-v4>",
    "messages": [{"role":"user","content":"..."}],
    "signature_prompt": "<flattened all-message text, TrimSpace, joined by blank line>",
    "stream": true,
    "captcha_verify_param": "<base64 JSON payload, see below>",
    "features": {"enable_thinking": true, "flags": [], "image_generation": false},
    "files": []  // vision only: uploaded Z.AI file entries, omitted otherwise
  }
  ```
  `features` keys (from `features.go` + callers): `enable_thinking: bool` (default true),
  `web_search` + `auto_web_search` sent **together** as booleans, `image_generation` is
  **always** forced `false`, `think` key is **never** sent, `reasoning_effort`:
  `"low"|"high"|"max"` only for capabilities-`"reasoning_effort": true` models (harvested
  from `info.meta.capabilities` of `/api/models`), `flags` is pinned to `[]`.
  Messages are forwarded **as-is** (OpenAI shape); `signature_prompt` is only what
  `messagesToPrompt` flattened for signing.
- **Required headers** (exact names, from `zai.go`/`tlsclient.go`):
  ```
  authorization: Bearer <jwt>
  User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36
  content-type: application/json
  x-fe-Version: prod-fe-1.0.185            (scraped from homepage; changes per deploy)
  x-region: overseas
  x-signature: <hex hmac, algorithm below>
  ```
  Header case-insensitive. `Accept-Language: en-US`, browser Client Hints
  (`sec-ch-ua`, `Sec-Fetch-*`) etc. are additionally required by the WAF on **`GET /api/models`**
  (models.go: without Origin/Referer/Sec-Fetch the WAF answers 403). All traffic must ride a
  Chrome TLS fingerprint: bogdanfinn/tls-client profile `Chrome_146` (`internal/app/tlsclient.go`).
- **`x-signature` algorithm** (`generateSignature`, `internal/app/zai.go`) — fully deterministic
  HMAC-SHA256, no RC4 needed. Exact constants/algorithm:
  ```go
  saltKey            = "key-@@@@)))()((9))-xxxx&&&%%%%%"
  timestamp      := time.Now().UnixMilli() as string          // ms, NOT seconds
  requestID      := uuidV4()                                  // random per request
  bucket         := time.Now().UnixMilli() / 300000           // 5-minute epoch bucket
  wKey           := hex(HMAC-SHA256(key="key-@@@@)))()((9))-xxxx&&&%%%%%", msg="<bucket>")
  // sorted-by-key payload of exactly these three keys:
  str            := "requestId,<uuidV4>,timestamp,<timestamp_ms>,user_id,<jwt payload id>"
  promptB64      := base64.StdEncoding(RawTrimSpace(signature_prompt))
  dataToSign     := str + "|" + promptB64 + "|" + timestamp
  x-signature    := hex(HMAC-SHA256(key=wKey, msg=dataToSign))  // lowercase hex
  ```
  Corroboration: xaoLiu1222 calls the site's obfuscated `yM()`/`MM()` in-browser and calls the
  scheme "HMAC-SHA256 with RC4-based string decoding and self-modifying functions";
  ZtoApi-Deno calls it "dual-layer HMAC-SHA256 with Base64 encoding" (`ZAI_SIGNING_SECRET`
  configurable in that port). No `x-fe-sign` header exists anywhere — the actual name is
  `x-signature` (bridge notes: `X-Signature`).
- **`captcha_verify_param`** (`internal/app/captcha.go`) — one per chat request, from Aliyun
  Captcha **V3**, in-process:
  - Public constants (verified, not secrets): `AccessKeyId="LTAI5tSEBwYMwVKAQGpxmvTd"`,
    `SecretKey="YSKfst7GaVkXwZYvVihJsKF9r89koz"`, `SceneId="didk33e0"`,
    `DeviceAppKey="ab034ec0643f91399eb33e062dc7fae1"`, AES key1 `c175a358550d02e2` (IV words
    `808530483, 875902519, 943276354, 1128547654`), AES key2 `45f8ac1e1de14397`,
    arg key `"4xrihv8zb8tf1mfj"`, encrypt key `"3e627e1b4c63f913"`.
  - Flow: `POST https://no8xfe.captcha-open-southeast.aliyuncs.com/` (Action=`InitCaptchaV3`,
    HMAC-SHA1-signed sorted form params) → `CertifyId` → custom RC4-like `generateArg`
    (fixed 64-byte permutation table `argPermTable`) → fake timing `VerifyTime=StartTime+15..41ms`
    → `aliHash(json,'0000')` → zlib → base64 → RC4-like `encrypt` →
    `POST https://no8xfe-verify.captcha-open-southeast.aliyuncs.com/` (Action=`VerifyCaptchaV3`)
    → returns `Result.securityToken`+`certifyId` → final `captcha_verify_param` is
    `base64(JSON {"certifyId":..,"isSign":true,"sceneId":"didk33e0","securityToken":..})`.
  - Device binding: `DeviceData` = double AES-128-CBC over `W.10001.c#saf-captcha#didk33e0#captcha-normal#no8xfe#sgp`
    joined strings; must match the **`deviceToken`** from `tokens.sqlite`, which the separate
    `cmd/token-collector` harvests with playwright + system Chrome (`SG_WEB#<hash>-h-<ts>-<rand>`
    format) — single-use, one per chat request, up to 1250 collected.
  - Alternative: browsers that ran the site once hold the param (`ZAI_CAPTCHA_VERIFY_PARAM`,
    `ZAI_SIGNATURE`, `ZAI_FINGERPRINT_QUERY` in the opencode-bridge). Signature must be
    recomputed per request; captcha param reuse policy UNVERIFIED. `xaoLiu1222` (Puppeteer)
    sends no captcha at all and works — but their browser context satisfies it implicitly;
    bridge notes say plain-HTTP guest attempts can fail with body string
    `FRONTEND_CAPTCHA_REQUIRED`.

### Complete curl example (completions)

```bash
TS=1719400000000
REQ_ID=$(uuidgen)
BUCKET=$(( TS / 300000 ))
SALT_KEY='key-@@@@)))()((9))-xxxx&&&%%%%%'
WKEY=$(printf '%s' "$BUCKET" | openssl dgst -sha256 -hmac "$SALT_KEY" -hex | awk '{print $NF}')
PROMPT='Hello'
PROMPT_B64=$(printf '%s' "$PROMPT" | openssl base64 -A)
DATA="$PROMPT|$PROMPT_B64|$TS"
# str = "requestId,$REQ_ID,timestamp,$TS,user_id,$JWT_ID"  (no spaces)
SIG=$(printf '%s' "$DATA" | openssl dgst -sha256 -hmac "$WKEY" -hex | awk '{print $NF}')

curl -N -X POST 'https://chat.z.ai/api/v2/chat/completions' \
  -H 'authorization: Bearer eyJ...jwt...' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36' \
  -H 'content-type: application/json' \
  -H 'x-fe-Version: prod-fe-1.0.185' \
  -H 'x-region: overseas' \
  -H "x-signature: $SIG" \
  --data-raw '{"model":"glm-4.7","chat_id":"'"$REQ_ID"'","messages":[{"role":"user","content":"Hello"}],"signature_prompt":"Hello","stream":true,"captcha_verify_param":"eyJ...","features":{"enable_thinking":true,"flags":[],"image_generation":false}}'
```

## 3. Streaming format

Stateful parser ported in `internal/app/sse.go` ("edit_content+edit_index replacement,
`<details>` reasoning split, inline errors, delta diffs"). Exact rules:

- Lines are `data: <JSON>`; blank lines ignored; terminal marker `data: [DONE]`.
- Frame shape: single JSON object with a `data` object (NOT OpenAI chunks):
  - `data.edit_content` (string) + optional `data.edit_index` (int, **UTF-16 code units**):
    `full = full.substring(0, edit_index) + edit_content` — a **positional rewrite** of
    already-emitted text; absent `edit_index` ⇒ the bridge appends (frontend default-0
    semantics differ — repo notes this divergence).
    Channels: think-models first stream reasoning into `<details type=\"thinking\" ...>...
    </details>` blocks whose lines are markdown-quoted `> `; parser strips
    `<details>/<summary>/</details>/</summary>` and `> ` prefixes into a separate reasoning
    channel; everything outside the `<details>` block is content.
  - `data.delta_content` (string): append.
  - `data.content` (string): append.
  - `data.phase: "done"` — final frame; ends the stream (equivalent to `[DONE]`).
  - Error-in-200: `{"data":{"error":{"detail":"..."}}}` or top-level `{"error":{"detail"| "message":...}}`.
  - OpenAI-style fallback `choices[0].delta.content` also accepted by the parser (other sources).
- Deltas are **not** sent verbatim: bridge rewinds/re-syncs via common-prefix emitter, holds
  back 24 runes (`holdbackRunes`) so tail `edit_content` rewrites don't leak. For an aibridge
  implementation the important consequence: feeds are "file-like" — a client should treat the
  stream as updatable text, or buffer until `phase:done`.
- Citations/annotations/images in SSE: **not handled in this repo** (no evidence in parser);
  UNVERIFIED for the live site. Vision input: `files` (uploaded via repo's `vision.go`) +
  model `GLM-5v-Turbo`.
- Example raw SSE block (shape, from parser rules; literal timing UNVERIFIED):
  ```
  data: {"data":{"delta_content":"<details type=\"thinking\" open>\n> Let me","\nThey are not real.\n</details>\n\nHello there. I can answer my next thought."},"phase":"editing"}
  data: {"data":{"edit_content":"...","edit_index":42}}
  data: {"data":{"phase":"done"}}
  data: [DONE]
  ```

## 4. Models

From `internal/app/models.go` (live from `GET /api/models`, browser-shaped headers required
there; 5-min cache; fallback snapshot "HAR 2026-08"):

| id (live order = newest first) | name | Guest? | notes |
| --- | --- | --- | --- |
| `x-preview-l` | GLM-5.3-Flash | no | lightweight flagship; `reasoning_effort: true` |
| `glm-5.3` | GLM-5.3 | no | flagship; `reasoning_effort: true` |
| `glm-5.2` | GLM-5.2 | no | previous flagship |
| `GLM-5-Turbo` | GLM-5-Turbo | no | text |
| `GLM-5v-Turbo` | GLM-5V-Turbo | no | **vision** |
| `glm-4.7` | GLM-4.7 | **yes** | the only guest model ("Model not available for current user level" otherwise) |

GLM-5+ models require a real logged-in `ZAI_TOKEN` (README + fallbackModels). Older bridge
capture (2026-07) also listed: `GLM-5.1`, `glm-4.6v`, `glm-4-air-250414`, `glm-4-flash`,
`0727-106B-API`, `0727-360B-API`, `GLM-4.1V-Thinking-FlashX`, `deep-research`, `zero`,
`0808-360B-DR` — repo's cutoff drops everything below `glm-4.7`. GLM-4.5/4.5-V era:
UNVERIFIED on current web frontend; these are on the official `api.z.ai` API only.
"Which are free vs coding plan": `glm-4.7` free (guest); others need a real account
("coding plan" distinction not present in web — that's api.z.ai terminology only).

## 5. Gotchas

- **Aliyun WAF**: non-200 HTML body with `<html`/`<!doctype` is classified as
  `errZAIWAF` ("blocked by Aliyun WAF (rate limit/security)"); per-IP, so the repo rotates
  HTTP proxies from `proxy.txt` for chat retries only (aux routes always direct).
- **Captcha is the real clamp**: one single-use device token per chat request
  (`captchaMaxRetries=2`), each attempt = Init + Verify roundtrip to
  `*.captcha-open-southeast.aliyuncs.com`; running out ⇒ "captcha verification failed".
  xaoLiu1222 and the opencode-bridge avoid roundtrips only by sitting inside a real browser.
- **TLS/browser fingerprint mandatory**: bogdanfinn `Chrome_146` tls-client profile + matching
  UA; plain Go/curl gets WAF'd (direct `curl /api/v1/auths` worked once live for us, but
  `GET /api/models` without Origin/Referer/Sec-Fetch/Client-Hints → 403).
- **401 expiry** on chat ⇒ re-init guest session or rotate pooled JWT; `USER_BLOCKED`
  (in 403 body) or `403 "detail"` ⇒ same "unauthorized" handling.
- **Stream edge cases**: 120 s idle watchdog (Z.AI sometimes stalls mid-stream with no
  `done` phase); streams cut before `done` are retried only if nothing was emitted;
  code forbids hard per-attempt timeouts (thinking streams >90 s are legit); model catalog
  cutoff `glm-4.7`; `enable_thinking` default true; `image_generation` always false.
- **fe_version Decay**: `x-fe-Version` changes with site deploys (1.0.118 → 1.1.71 → 1.0.185
  across sources); scrape homepage or keep fallback. A stale value is the first suspect on
  sudden auth-type failures. `x-region: overseas` needed (China-localized frontend uses
  another value, UNVERIFIED).
- **Case mix**: model IDs mix cases (`glm-4.7` vs `GLM-5-Turbo`) — compare case-insensitively
  (repo does `strings.EqualFold`).

## 6. Implementation snippets and portability

- License: **"Educational Use License"** (LICENSE file: personal/educational/research only,
  NOT standard OSS; no redistribution beyond educational use without the notice; not
  affiliated with Z.AI/Alibaba). Not MIT-like; for entering aibridge, reimplement from
  facts (the algorithms/constants themselves are not protected content).
- `internal/app/zai.go` — session init, guest flow, `generateSignature` (above), request
  headers/body, SSE line splitting, retry matrix. Self-contained; ~600 lines.
- `internal/app/sse.go` — `utf16IndexToByteIndex`, `<details>` split, holdback logic;
  ~350 lines; the semantic reference for edit_content streams.
- `internal/app/captcha.go` — full Aliyun V3 in-process (DeviceData/arg/aliHash/encrypt);
  ~550 lines; the only large/must-have module if you need headless-free captcha.
- `internal/app/models.go` — `GET /api/models` browser-header recipe.
- `internal/app/features.go` — feature flag mapping rules (as in §2).
- `cmd/token-collector/` — playwright-go device-token harvester (Chrome 146 UA, `--headless=new`),
  outputs tokens.sqlite in `SG_WEB#...` format.
- Endpoint-to-browser dependency: `cmd/server` is thin; nothing else calls z.ai.

## 7. Other implementations worth noting

| repo | lang | auth | endpoint | notes |
| --- | --- | --- | --- | --- |
| D3-vin/GLM-ZAI-2API | Go | guest JWT (`/api/v1/auths/`) or ZAI_TOKEN pool | `/api/v2/chat/completions` | captcha in-process, TLS profile, edit_content parser |
| xaoLiu1222/zai-openai-proxy | Node | headless Chrome guest | `/api/v2/chat/completions` | uses site's own `yM()`/`MM()` as signature oracle; **no captcha code**; MIT license |
| orbitoo/zai2api | Python | `ZAI_JWT` → session token refresh, or direct `ZAI_SESSION_TOKEN` | /api/v2 (implied) | fresh upstream chat per request; models `glm-5`, `glm-5.1`, `glm-5-turbo` + `-nothinking` |
| iloveroblox1234629-create/z-ai-opencode-bridge | Python | browser bootstrap capture (storage/cookie/signature/fingerprint/captcha) | same v2 | documents `FRONTEND_CAPTCHA_REQUIRED`, signature_timestamp, fingerprint query massa |
| ZyphrZero/z.ai2api_python | Python | guest token `/api/v1/auths/` | /api/v2 (implied) | large public project (zh community; size of fingerprint set in issue logs) |
| notlousybook (or Zehcarioca)/ZtoApi-Deno | TS/Deno | official api z.ai token env `ZAI_TOKEN` | `https://chat.z.ai/api/chat/completions` | different route; "dual-layer HMAC-SHA256" custom secret |
| lineage: Vinlic/glm-free-api | JS | — | chatglm.cn | "orig GLM-Free-API" cited in repo headers (packed, different site) |

*Written 2026-10-26 from source fetched via raw.githubusercontent.com at these commits (branch `main`); all file paths relative to repo root.*

---

## 8. Live verification (2026-12-27, Brave 159 / CDP)

> **Policy note:** `aibridge` does **not** implement or copy the Aliyun Captcha V3 spoofing/fake-timing flow documented in §2 above.

- **Session / JWT TTL**: Captured 9 cookies + `localStorage.token` + `_arms_uid` via `aibridge login zai --from-chrome 9222`. Live access JWTs are **short-lived (~1 h)**; the page refreshes via `POST https://chat.z.ai/api/v1/auths/refresh` using the `__Secure-owui_refresh` cookie. Live FE build id: **`prod-fe-1.2.115`** (updated fallback in `src/providers/zai.ts` from `prod-fe-1.0.185`).
- **Plain HTTP**:
  - `GET /api/v1/auths/`: **200 OK**.
  - `GET /api/models`: **200 OK** — returned **exact match** with `zaiModels`: `glm-5.4`, `glm-5.3-flash`, `glm-5.3` (all advertise `think: true`, `reasoning_effort: true`, `web_search: true`, `preview_mode: false`; `glm-5.4` and `glm-5.3-flash` advertise `vision: true`).
  - `POST /api/v2/chat/completions`: **blocked** by `FRONTEND_CAPTCHA_REQUIRED` (`"Please refresh the page to update the app, then try again."`).
- **Live SPA wire updates (`prod-fe-1.2.115`)**:
  - Added header `x-client-platform: web`.
  - Default chat sends `features.flags: ["general_agent"]`, `preview_mode: true`, `enable_thinking: true`, `reasoning_effort: "max"` (note: `src/providers/zai.ts` now omits `reasoning_effort` when `opts.thinking === false`).
  - Live DOM selectors:
    - Composer: `textarea#chat-input` (`placeholder="Send a Message"`)
    - Promo modal close: `[role="dialog"] [aria-label="Close"]` (e.g. `"GLM-5.4 Launches"`, also dismissible with `Escape`)
    - Model dropdown trigger: `button[aria-label="Select a model"]` (opens `[role="menu"][data-slot="dropdown-menu-content"]` with `GLM-5.4`, `GLM-5.3-Flash`, `GLM-5.3`, and `Effort` slider; requires real pointer events for Radix/bits-ui)
    - Send button: `button[aria-label="Send Message"]`
    - Assistant container: `#response-content-container` (inside `.chat-assistant.markdown-prose`)
    - Captcha overlay: `[id*='aliyunCaptcha'], .aliyunCaptcha, iframe[src*='captcha']`
    - Delete chat API: `DELETE /api/v1/chats/<id>` with `authorization: Bearer <token>` (verified `200 true` + confirmed absent from `GET /api/v1/chats/?page=1&type=all&channel=zai-web`).
- **Headless Chromium (`brave.exe --headless`)**: Loaded signed in, `chats/new` returned 200, then Z.ai's own frontend called Aliyun Captcha V3 (`no8xfe.captcha-open-southeast.aliyuncs.com`) which answered `captcha_verify_fail` and displayed an interactive jigsaw puzzle (`static-captcha-sgp.aliyuncs.com/qst/PUZZLE/...`). Test chat `151f3436-1eaa-4114-a8fc-87688001f5fa` was deleted (`200 true`).
- **Real running Brave (CDP throwaway tab)**:
  - Attempt 1 (`glm-5.4`): invisible Aliyun Captcha V3 **passed** (`captcha_verify_success`), `POST /api/v2/chat/completions` returned **`200 text/event-stream`**, and the site rendered `"Model is currently at capacity. Please try again later, switch to another model, or upgrade your plan for more stable access."` (chat `f9dfbd11-69a7-4821-82d6-b2a553ab240a` was not persisted; `DELETE` returned 404 and confirmed absent).
  - Attempt 2 (`glm-5.3-flash`, shortly after): tripped `captcha_verify_fail` + interactive jigsaw puzzle. Test chat `1efd8141-3265-4f63-8744-3ec0b482b9cb` was deleted (`200 true`, `stillPresent: false`).
  - Restored user's model selector back to `GLM-5.4 Max` afterwards.
- **Verdict**: Keep `beta: true`. Automated completions are blocked on plain HTTP (`FRONTEND_CAPTCHA_REQUIRED`), blocked in headless Chromium (puzzle), and intermittent even in real running Brave. An optional `zaiBrowserTransport` (`setZaiBrowserTransport`) is exported and fails cleanly with `ProviderRequestError(..., 403)` when an interactive captcha appears.

