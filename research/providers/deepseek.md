# DeepSeek Web Chat (`chat.deepseek.com`) — Reverse-Engineered Spec

Researched 2026-10-26. Primary source: **atharvotech/FreeDeepseekAPI-EN** (English port of ForgetMeAI/FreeDeepseekAPI, MIT; server.js 2476 lines, client.js, lib/pow.js, scripts/deepseek_chrome_auth.js, scripts/auth_import.js, docs/api-documentation.md — all read raw).
Cross-validated with:
- **xtekky/deepseek4free** (Python, MIT): `dsk/api.py`, `dsk/pow.py`, `dsk/wasm/sha3_wasm_bg.7b9ca65ddd.wasm` (2025-era contract: `x-ds-pow-response`, OpenAI-ish SSE chunks).
- **Fly143/deepseek-free-api** (Python/FastAPI, README badge MIT, no LICENSE file in repo; pushed 2026-09-18): `app/registrar.py`, `pow_solver.js`, `token.example.json`, `README_EN.md`. Most current; implements email/password login + auto-refresh + bulk registration.
- **xiaoY233/DeepSeek-Free-API** (TypeScript, GPL-3.0; Vinlic-heritage): `src/lib/challenge.ts` (TS PoW solver).
- senatorbok/deepseek-chat (Python, no license): localStorage `userToken` extraction docs only; **its API calls are inconsistent/unreliable — do not use as spec**.

Contract eras: pre-2025 sites (`x-app-version: 20241129.1`, `x-client-version: 1.0.0-always`, `x-ds-pow-response`, SSE chunks shaped like OpenAI `choices[0].delta`) vs current 2026 site (`x-client-version: 2.0.0`–`2.4.2`, `X-DS-PoW-Response`, JSON-patch SSE `{"p":...,"v":...}`). **Current contract = the 2026 one below** (verified in two repos active Sep–Oct 2026 and in FreeDeepseekAPI-EN docs).

## 1. Auth model

### 1.1 Token acquisition — HTTP login (verified in Fly143 `app/registrar.py::login_chat_account`)
```
POST https://chat.deepseek.com/api/v0/users/login
Content-Type: application/json
user-agent: DeepSeek/2 CFNetwork/1568.100.1 Darwin/24.0.0     (iOS-bundle fingerprint — see 1.2)
x-client-bundle-id: com.deepseek.chat
x-client-locale: zh_CN
x-client-platform: ios
x-client-timezone-offset: 28800
x-client-version: 2.0.4
x-rangers-id: <random 18–19-digit integer>
body: {"email":"...","password":"...","device_id":"<base64(32 random bytes)>","os":"ios","mobile":"","area_code":""}
```
- Phone login also exists: body has `"mobile":"<number>","area_code":"+86"` (area_code `+86` default; `email`/`password` empty) — verified via Fly143 `token.example.json` (`login_type: "phone"`, `_mobile`, `_area_code`).
- Response envelope: `{"code":0,"data":{"biz_code":0,"biz_msg":"...","biz_data":{"user":{"token":"..."}}}}`. Token = `data.biz_data.user.token`.
- **Login itself does NOT require PoW** (no pow header used in the login path; iOS fingerprint bypasses the web WAF). PoW is required for registration and for `/chat/completion` only.
- Success → then `POST https://chat.deepseek.com/api/v0/chat_session/create` with `{"}"`, `Authorization: Bearer <token>` → session UUID.
- Failure statuses coded in registrar: HTTP **202** with header `x-amzn-waf-action` ⇒ AWS WAF challenge (web-UA traffic gets challenged; iOS/bundle headers pass); `biz_code=11` = `RISK_DEVICE_DETECTED`; outer `code!=0` or `biz_code!=0` = login rejected. Password rule: ≥8 chars, letters+digits.
- refreshToken: none. Token validity **~24 h**; Fly143 deletes nothing but re-runs the exact login above on 401 ("Token Auto-Refresh").
- device_id: `base64(os.urandom(32))` (Registrar fallback) or a curated fingerprint pool (`app/device_ids.py`, 45 KB pool; burned IDs get blacklisted after `RISK_DEVICE_DETECTED`).
- Registration-only flow (platform domain, needs PoW): `POST https://platform.deepseek.com/auth-api/v0/users/create_guest_challenge` body `{"target_path":"/api/v0/users/register"}` → challenge in `data.biz_data.guest_challenge`; answer sent as header **`x-ds-guest-pow-response`** (distinct from the chat header); then `/create_email_verification_code` body `{"email","turnstile_token":"","locale","device_id","scenario":"register"}` and `/register` body `{"region","locale","device_id","payload":{"email","email_verification_code","password"},"os":"ios"}`. Region codes: `biz_code=6 REGISTER_FROM_MAINLAND` (mainland IP), `EMAIL_REQUEST_TOO_FREQUENT` (send window).

### 1.2 Browser-session capture (no login needed) — verified in FreeDeepseekAPI-EN `scripts/deepseek_chrome_auth.js`
- Launch a dedicated Chrome (`--remote-debugging-port=9334`), user logs in at `https://chat.deepseek.com/`, sends a test message, then script extracts via CDP:
  - **localStorage keys probed**: `userToken`, `token`, `auth_token`, `access_token`, `accessToken`. The canonical key is **`userToken`** (senatorbok README: `JSON.parse(localStorage.getItem("userToken")).value`; auth script's `normalizeToken()` accepts raw string or `{value|token|access_token|accessToken}` wrapper object).
  - Value normalize: token may arrive as JSON string `{"value":"<token>"}` → strip `Bearer ` prefix if present.
  - Cookies read with `Network.getAllCookies`, filtered to `domain ~ /deepseek\.com$/`, joined `name=value; ...`. Keys seen: **`ds_session_id`, `smidV2`** (`auth.example.json`: `"cookie": "ds_session_id=...; smidV2=..."`). Fly143 cookie import also mentions a **`userToken` cookie** (Method 3: "export the cookie string containing `userToken`") — cookie-implemented token exists on the site, storage split cookie-vs-localStorage UNVERIFIED in detail.
  - Extra anti-replay/edge headers captured from recorded network events: **`x-hif-dliq`**, **`x-hif-leim`** (values from real browser requests; optional per code — sent as empty strings when absent and chat still works).
  - WASM URL for PoW captured from `performance.getEntriesByType('resource')` matching `/sha3.*\.wasm/`, fallback `https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm`.
- So: **capture-from-browser fully solves auth; solving PoW ourselves is still needed per request.**

### 1.3 Expiry
- Token ≈ 24 h (Fly143). FreeDeepseekAPI-EN stores `token, cookie, hif_dliq, hif_leim, wasmUrl` in `deepseek-auth.json` and tells users "if 401/403 → re-run auth". A browser local file (`auth_import.js`) re-imports cookie exports: accepted `token|access_token|accessToken|auth_token`, `cookies[]` (name/value/domain with `deepseek.com` filter) or `cookie` string.

## 2. Full chat flow (current 2026 contract)

Base headers (FreeDeepseekAPI-EN `buildBaseHeaders`, exact strings):
```
User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36
x-client-platform: web
x-client-version: 2.0.0        (Fly143 notes UI version is now 2.4.2; stale version disables Expert/Vision modes)
x-client-locale: ru            (FreeDeepseekAPI; en_US in xtekky 2025; locale values both accepted)
x-client-timezone-offset: 14400
x-app-version: 2.0.0
Authorization: Bearer <userToken.value>
x-hif-dliq: <captured-or-empty>
x-hif-leim: <captured-or-empty>
Origin: https://chat.deepseek.com
Referer: https://chat.deepseek.com/
Cookie: <full deepseek.com cookie string>
Content-Type: application/json
```
**No `device_id` header exists in the web chat flow** (device_id is only a login/registration body field). UNVERIFIED: whether iOS-bundle headers can replace the web header set for chat.

### 2.1 POW challenge
```
POST https://chat.deepseek.com/api/v0/chat/create_pow_challenge
body: {"target_path":"/api/v0/chat/completion"}            (docs also show {"target_path":..., "scene":"completion_like"}; both variants appear, no scene in client.js/server.js)
resp: {"data":{"biz_data":{"challenge":{"algorithm":"DeepSeekHashV1","challenge":"<40-char hex string>","salt":"<hex>","signature":"<hex>","difficulty":<int>,"expire_at":<unix int>}}}}
```
- Error case: POST succeeds but `data.biz_data.challenge` missing ⇒ "Auth may be expired, captcha may be required" (Real-world symptom coded in server.js).
- Fresh challenge per completion; server.js keeps the challenge across the in-place session-recreate retry (signature reused with the same answer).

### 2.2 Create session
```
POST https://chat.deepseek.com/api/v0/chat_session/create
body: {}      (xtekky 2025 used {"character_id":null}; senatorbok's {"botId":0,"model":"deepseek_chat"} is wrong/unverified)
resp: session id at data.biz_data.chat_session.id  OR  data.biz_data.id  (code checks both)
```

### 2.3 Completion
```
POST https://chat.deepseek.com/api/v0/chat/completion
headers: <base> + "X-DS-PoW-Response: <base64>"
body: {
  "chat_session_id":"<uuid>",
  "parent_message_id": <int> | null,     // integer! message tree pointer; null for first message & brand-new sessions
  "model_type": "default" | "expert" | "vision",
  "prompt": "<user text>",
  "ref_file_ids": [],
  "thinking_enabled": false,             // true for deepseek-reasoner-style
  "search_enabled": false,               // true for web-search variants
  "action": null,
  "preempt": false
}
```
Variant families (both active repos agree): `model_type` `default` (UI "Fast"), `expert` (UI "Expert"; no search per remote config), `vision` (image understanding; was returning `backend_err_by_model: "Vision is temporarily unavailable"` per FreeDeepseekAPI probe, Fly143 ships it live). Routing + limits come from `GET https://chat.deepseek.com/api/v0/client/settings?did=<uuid>&scope=model` (`model_configs` with `max_input_tokens`, `max_output_tokens`, `thinking_enabled`, `search_enabled`) — README-verified code snippet, exact response shape UNVERIFIED file-level.
File upload endpoints used by Fly143 (`/api/v0/file/upload_file`, `fork_file_task`): mentioned in README; details UNVERIFIED (didn't read 252 KB proxy.py).

### 2.4 PoW solver (needs WASM)
`sha3_wasm_bg.7b9ca65ddd.wasm` (26 612 bytes) — byte-identical blob across xtekky, xiaoY233, Fly143, FreeDeepseekAPI (GitHub blob sha `ac92b1d8…` for all) ⇒ the module is stable over 2025→2026 and can be hardbaked. Pure-JS solver exists in 3 projects; zero deps needed. Node recipe (verified `lib/pow.js` + `pow_solver.js` + TS `challenge.ts`):
```js
const module = await WebAssembly.compile(wasmBytes);         // cache compiled module per URL
const instance = await WebAssembly.instantiate(module, { wbg: {} });   // wbg: {} empty imports
const e = instance.exports;
const prefix = `${challenge.salt}_${challenge.expire_at}_`;
const cBytes = new TextEncoder().encode(challenge.challenge);
const pBytes = new TextEncoder().encode(prefix);
const cP = e.__wbindgen_export_0(cBytes.length, 1) >>> 0;     // alloc (align=1)
const pP = e.__wbindgen_export_0(pBytes.length, 1) >>> 0;
new Uint8Array(e.memory.buffer, cP, cBytes.length).set(cBytes);
new Uint8Array(e.memory.buffer, pP, pBytes.length).set(pBytes);
const sp = e.__wbindgen_add_to_stack_pointer(-16);
e.wasm_solve(sp, cP, cBytes.length, pP, pBytes.length, challenge.difficulty);   // difficulty passed as-is (int)
const dv = new DataView(e.memory.buffer);
const code = dv.getInt32(sp, true);          // 0 = failed
const ans  = dv.getFloat64(sp + 8, true);    // answer
e.__wbindgen_add_to_stack_pointer(16);
if (code === 0 || !Number.isFinite(ans) || ans <= 0) throw new Error('POW failed');
const answer = Math.floor(ans);
```
Header payload (identical recipe in JS/TS/py): `JSON.stringify({algorithm, challenge, salt, answer, signature, target_path:"/api/v0/chat/completion"})` → UTF-8 → **base64** → `X-DS-PoW-Response` header value. Algorithm name is `DeepSeekHashV1` (challenge.ts checks `algorithm !== 'DeepSeekHashV1'` → throw). Fly143 also ships a pure-Python fallback (`pow_native.py`, `hashlib.sha3_256` brute force — slower). Python port size ~60 lines; a from-scratch TS SHA3-256 brute-force of `salt_expireAt_` prefix == wasm behavior is feasible; exact native semantics (what exact string is hashed vs "guess a number" loop) UNVERIFIED outside the wasm path — using the wasm via node/ffi is the safe route.
Runtime: `x-client-version` mismatch → "Update to the latest version to use Expert/Vision"; footer error `Missing Header` if `x-rangers-id` absent on auth-api calls.

## 3. Streaming — exact wire format (verified in server.js `readDeepSeekResponse`)

POST returns `200` with SSE; per line: only lines starting with `data: ` are parsed (single JSON object per line, `line.slice(6)`). No `event:` lines, no `[DONE]` sentinel observed (stream just ends; token placeholders like `data: [DONE]` are only in the repo's own OpenAI side). Frames are **JSON-patch datagrams**:

```
data: {"p":"response/metadata","v":{"response":{"message_id":<int>,"content":"<first chars>"}}}
data: {"p":"response/content","v":"<text delta>"}
data: {"p":"response/done"}
```
(line shapes from docs/api-documentation.md; remaining paths from parser code — values illustrative)

Parser state machine (every rule below is in code):
- `d.v.response.message_id` (or bare `d.response_message_id`) ⇒ assistant `parent_message_id` for the next turn.
- `d.v.response.content` ⇒ overwrite; `p:"response/content"` with scalar `v` ⇒ append. First chars can arrive inside the metadata frame (docs: on reuse, e.g. "TO" in metadata).
- **Fragments** (main content carrier): `d.v.response.fragments` (array, resets) or `p:"response/fragments"` APPEND, or `p:"response"` with `d.v` = ops array `[{"p":"fragments","o":"APPEND","v":<fragment>...}]`. Fragment objects `{type, content}` with types **`RESPONSE`** (answer text), **`THINK`** / **`REASONING`** (chain-of-thought), **`SEARCH`** (search-status/streamed search commentary — FreeDeepseekAPI treats SEARCH text as assistant output too). Assistant text = concat of non-think fragment contents; think = concat of THINK/REASONING contents.
- `p:"response/fragments/-1/content"` scalar `v` ⇒ append to last fragment.
- Finish: `d.finish_reason` / `d.v.response.finish_reason` / `p:"response/finish_reason"` / `p:"response/status"` (value `"FINISHED"` is not an error); error frames `{type:"error", content:"..."}` handled as model error (`backend_err_by_model` observed offline for vision). "finish_reason" == `"length"` surfaces truncation.
- Thinking: for `thinking_enabled:true`, reasoning text streams as THINK/REASONING fragments → OpenAI shim `delta.reasoning_content` / `message.reasoning_content`; usage in web stream carries no official token counts (proxy estimates `reasoning_tokens = chars/4`).
- Legacy 2025 format (still seen in xtekky): `{"choices":[{"delta":{"content":"...","type":"thinking"|"text"...},"finish_reason":...}]}` — do NOT parse this on current endpoint unless DeepSeek regresses; both parsed shapes are implemented in different repos' parsers.

## 4. Session expiry, limits, blocks (all from code/READMEs)

- HTTP status → meaning (code-verified):
  - **401/403** → token dead/auth fail ⇒ account cooldown (default 10 min, `DEEPSEEK_ACCOUNT_COOLDOWN_MS`), proxy auto-relogin possible only with saved password.
  - **429** → rate limit; honors `Retry-After` header (seconds or HTTP-date) for cooldown; mapped to `rate_limit_error`.
  - **400/404/500 on completion** → treated as remote-session expiry ⇒ `chat_session/create` anew, resend with `parent_message_id:null` and the SAME PoW blob.
- Error envelope (upstream): non-JSON/HTML ⇒ "DeepSeek returned non-JSON response" (Cloudflare/WAF page). Empty-content responses (DeepSeek ends stream with no text) happen at message-chain lengths ~17–34 ⇒ proxy reset+compact+retry (max 2 retries, prompt shrinks).
- Rate limits: **~2 concurrent requests/account** (Fly143); account ban ladder (Fly143 ban warning): 1st strike = 1-day ban, 2nd = 3-day, 3rd = 8-day, then permanent. Recommended: many accounts in pool, ~2-30 registrations/IP window.
- Region/hostile edge: AWS WAF challenge = HTTP **202** + `x-amzn-waf-action` header (web UA on login path); Cloudflare bypass code evidence = "<!DOCTYPE html>" + "Just a moment" in body (xtekky, solved via `curl_cffi impersonate=chrome120` TLS fingerprint + cookie refresh); Mainland-China block on registration = `biz_code 6 REGISTER_FROM_MAINLAND`; device risk = `biz_code 11 RISK_DEVICE_DETECTED`; `EMAIL_REQUEST_TOO_FREQUENT` (65 s window).
- Proxy-side architecture pitfalls fixed in code: per-account sticky sessions (chat sessions belong to the token that created them), concurrency backpressure cap 24 (`DEEPSEEK_MAX_CONCURRENT`), request deadline 120 s, per-request timeout 60 s.

## 5. Implementation-ready snippets (copy targets)

Best source files (all MIT unless noted):
- `atharvotech/FreeDeepseekAPI-EN/lib/pow.js` — most robust node solve (compiled-module cache, 15 s wasm fetch timeout, `wbg:{}`).
- `atharvotech/…/client.js::askDeepSeek` — minimal 3-call happy path (challenge → session → completion + `data: ` line parse into `response/content`).
- `atharvotech/…/server.js::readDeepSeekResponse` (lines ~2000–2091 in blob) — complete patch-frame parser incl. fragments THINK/RESPONSE/SEARCH, `response/fragments/-1/content`, `response/status`, error frames, `parent_message_id` chaining.
- `atharvotech/…/scripts/deepseek_chrome_auth.js::readPageAuth` — CDP capture of localStorage `userToken`, cookies, `x-hif-*`, wasm URL.
- `Fly143/deepseek-free-api/app/registrar.py` — `login_chat_account` (email+password login incl. WAF handling), guest-challenge registration, device_id pool logic.
- `Fly143/deepseek-free-api/pow_solver.js` — subprocess-style JS solver cloning `JSON config → base64 answer` CLI contract.
- `xiaoY233/DeepSeek-Free-API/src/lib/challenge.ts` — TS class DeepSeekHash (V8 worker variant `src/workers/challengeWorker.ts`).
- `xtekky/deepseek4free/dsk/pow.py` — Python wasmtime equivalent (np.float64 read at ret+8).

## 6. License + portability + ecosystem

| Repo | License | Lang | Notes |
|---|---|---|---|
| atharvotech/FreeDeepseekAPI-EN | MIT (LICENSE blob read) + ToS-liability disclaimer | Node JS, zero npm deps | **Safest to port**; server.js is self-contained |
| ForgetMeAI/FreeDeepseekAPI | MIT (GitHub API `license: mit`) | Node JS | Original (Russian UI), pushed 2026-10-07 |
| xtekky/deepseek4free | MIT (verified) | Python | 2025-era branch; PAS reference port |
| Fly143/deepseek-free-api | no LICENSE file in repo (GitHub API license:null); README badge claims MIT — enforcement UNVERIFIED | Python + Node | richest current feature set; active 2026-09 |
| xiaoY233/DeepSeek-Free-API (Vinlic lineage) | **GPL-3.0** | TypeScript | TS PoW + OpenAI/Anthropic/Gemini shims |
| snake-aabb-wtf/deepseek-web2api-free | **Unlicense** | Python | FastAPI, DSML tool call parser, active (last push 2026-10-26) |
| SreejanPersonal/DeepSeek-API-Unofficial-v2 | Other | Python | stale 2024, low trust |
| orrinzeng/chat-deepseek-vision | none | JS | vision-only plugin, confirms vision `model_type` |

Git-trees verified via api.github.com (2026-10-26). Note the whole space churned: Vinlic/DeepSeek-Free-API (the 2024 viral TS one) is 404 — its lineage lives in jonnyquan (master, GPL-3.0 mirror) and xiaoY233. Attempts to websearch "x-ds-pow-request" were unavailable; no repo implements that spelled header — only `x-ds-pow-response` (chat) and `x-ds-guest-pow-response` (platform register). Mark `x-ds-pow-request` as UNVERIFIED/likely-wrong.

## 7. Ready-to-use calls

### curl (chat completion — current contract)
```bash
CHALLENGE=$(curl -s -X POST https://chat.deepseek.com/api/v0/chat/create_pow_challenge \
  -H 'Content-Type: application/json' \
  -H 'User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36' \
  -H 'x-client-platform: web' -H 'x-client-version: 2.0.0' -H 'x-client-locale: ru' \
  -H 'x-client-timezone-offset: 14400' -H 'x-app-version: 2.0.0' \
  -H 'Authorization: Bearer <userToken>' \
  -H 'x-hif-dliq: <capture-or-empty>' -H 'x-hif-leim: <capture-or-empty>' \
  -H 'Origin: https://chat.deepseek.com' -H 'Referer: https://chat.deepseek.com/' \
  -H 'Cookie: ds_session_id=<...>; smidV2=<...>' \
  --data '{"target_path":"/api/v0/chat/completion"}'
)
# solve challenge with wasm → ANSWER (int); then:
POW=$(printf '{"algorithm":"DeepSeekHashV1","challenge":"<c>","salt":"<s>","answer":%s,"signature":"<sig>","target_path":"/api/v0/chat/completion"}' "<ANSWER>" | base64 -w0)

curl -N -X POST https://chat.deepseek.com/api/v0/chat/completion \
  -H 'Content-Type: application/json' \
  -H 'User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36' \
  -H 'x-client-platform: web' -H 'x-client-version: 2.0.0' -H 'x-client-locale: ru' \
  -H 'x-client-timezone-offset: 14400' -H 'x-app-version: 2.0.0' \
  -H 'Authorization: Bearer <userToken>' \
  -H 'x-hif-dliq: <capture-or-empty>' -H 'x-hif-leim: <capture-or-empty>' \
  -H "X-DS-PoW-Response: $POW" \
  -H 'Origin: https://chat.deepseek.com' -H 'Referer: https://chat.deepseek.com/' \
  -H 'Cookie: ds_session_id=<...>; smidV2=<...>' \
  --data '{"chat_session_id":"<uuid-from-session/create>","parent_message_id":null,"model_type":"default","prompt":"hi","ref_file_ids":[],"thinking_enabled":false,"search_enabled":false,"action":null,"preempt":false}'
```

### Raw SSE block (structure verified in parser code, values illustrative)
```
data: {"p":"response/metadata","v":{"response":{"message_id":171,"content":"Reply"}}}
data: {"p":"response/fragments","v":[{"type":"THINK","content":"Thinking about"}
data: {"p":"response/fragments","v":"the problem..."}}       ← when p===response/fragments, v is a fragment or array (APPEND)
data: {"p":"fragments","o":"APPEND","v":{"type":"REASONING","content":"more thought"}}
data: {"p":"response/fragments/-1/content","v":" more text"}
data: {"p":"response/fragments","v":{"type":"RESPONSE","content":"Answer"}
data: {"p":"response/content","v":" tail text"}
data: {"p":"response/fragments","v":{"type":"SEARCH","content":"searching…"}}
data: {"p":"response/finish_reason","v":"stop"}
data: {"p":"response/status","v":"FINISHED"}
data: {"p":"response/done"}
```
Actual on-the-wire datagrams most commonly observed: `{p, v}` alone (metadata/content/fragments/…-1/content/finish_reason/status), and full-object frames `{"v":{"response":{message_id, content, fragments, finish_reason}}}`. `o:"APPEND"` appears inside `p:"response"` ops arrays. Mark line shapes above as reconstructed — mirrors the exact `d.p`, `d.v`, `d.o`, `d.type`, `d.finish_reason`, `d.response_message_id` keys the parser reads.

## 8. aibridge porting checklist (gl prior note)

1. Capture auth from user's real browser (CDP or extension): localStorage `userToken` (JSON `{value}` unwrap → strip `Bearer `), full deepseek.com cookie header, optional `x-hif-dliq`/`x-hif-leim`, wasm URL from `/sha3.*\.wasm/` resource timing.
2. Ship `sha3_wasm_bg.7b9ca65ddd.wasm` (26 612 B) as asset; pop from wasm at runtime; solve ~1-3 s (node: wasm only; python: wasmtime or hashlib fallback).
3. Call `create_pow_challenge` → `X-DS-PoW-Response` = base64 JSON answer per chat call. Fresh challenge per request reuse identical answer across the immediate session-recreate retry.
4. Session create + completion as above; chain `parent_message_id` from `response.message_id` (int); on 400/404/500 recreate session reusing PoW blob; on 401/403/429 cooldown (min 1 s honoring Retry-After) and optionally auto-relogin `/users/login` when password known.
5. SSE parse: only `data: ` lines, JSON, state machine in §3; feed `RESPONSE` fragments as content, `THINK`/`REASONING` as reasoning_content; treat `SEARCH` as auxiliary tool-ish text.
6. Keep 2.2-ish max 1-request-per-account concurrency (~2 allowed); model_type mapping default/expert/vision + `thinking_enabled`/`search_enabled`; `x-client-version` must track the live UI version or Expert/Vision gates refuse ("Update to the latest version").

## 9. Native multi-turn reuse (live-verified 2026-12-31)

- Turn 1: `chat_session/create` → `sessionId`, `completion` with `parent_message_id: null`. First SSE frame carries `{"request_message_id":1,"response_message_id":2,"model_type":"default"}` and metadata frames carry `v.response.message_id: 2`.
- Turn 2: skip `chat_session/create`, send `chat_session_id: sessionId` + `parent_message_id: 2` + latest prompt only. Model retained Turn 1 context (`PINEAPPLE-42`) and advanced `response_message_id` to `4`.
- Delete endpoint (verified 200): `POST https://chat.deepseek.com/api/v0/chat_session/delete` with `{"chat_session_id":"<uuid>"}` → `{"code":0,"data":{"biz_code":0,"biz_msg":"deleted"}}`.
