# Kimi Web Chat — Wire Protocol (code-verified)

Source of truth: GitHub `xiaoY233/Kimi-Free-API` (TypeScript, Koa; cleaned fork of the compromised `LLM-Red-Team/kimi-free-api`). Verified 2026-10-26 from master branch raw files:

- `src/api/controllers/chat.ts` (legacy REST path, all endpoints/headers/body keys)
- `src/api/controllers/chat-v2.ts` (Connect RPC dispatch, token detection)
- `src/api/routes/chat.ts` (token-type routing, `use_search` behavior)
- `src/lib/connect-rpc/{client,protocol,types}.ts` (Connect wire format)
- `src/lib/util.ts` (`generateCookie`), `src/api/routes/models.ts` (model list)
- README.md / README_EN.md (token acquisition, rate limit, ban notes)

> The original Vinlic repo (LLM-Red-Team) is deleted (raw 404) and contained **malicious obfuscated code** at `src/api/chat.js`. The fork audited here removed it. Fork is unmaintained since ~2025-12 ("新项目 xiaoY233/Chat2API 已上线" → successor exists), but its endpoints are the reference lineage.

**TWO STABLE DOMAINS / TWO STABLE APIS:**
1. Legacy REST: `https://kimi.moonshot.cn` (`/api/...`, SSE, refresh_token) — "complete features".
2. New Connect RPC: `https://www.kimi.com` (`/apiv2/...`, kimi-auth cookie JWT) — "basic chat".
kimi.moonshot.cn now redirects into the same www.kimi.com client; the two token shapes are what actually route between the two APIs.

---

## 1. Base URL + endpoint paths

### Legacy path (refesh_token flow) — `BASE_URL = 'https://kimi.moonshot.cn'` (chat.ts)
| Step | Method | Path | Body |
|---|---|---|---|
| Refresh token | GET | `/api/auth/token/refresh` | — (`Authorization: Bearer <refresh_token>`) → `{access_token, refresh_token}` |
| User info | GET | `/api/user` | — → `data.id` = userId used for `X-Traffic-Id` |
| Create conversation | POST | `/api/chat` | `{enter_method:'new_chat', is_example:false, kimiplus_id, name:'未命名会话'}` → returns conv `id` (20-char) |
| **Chat completion (SSE)** | POST | `/api/chat/{convId}/completion/stream` | see §3 |
| Delete conversation | DELETE | `/api/chat/{convId}` | — (called after stream done to hide it from history) |
| Pre-search (N2S) | POST | `/api/chat/{convId}/pre-n2s` | `{is_pro_search:false, kimiplus_id, messages, refs, use_search}` (fire-and-forget camouflage) |
| Token size | POST | `/api/chat/{convId}/token_size` | `{content, refs:[]}` (camouflage) |
| Suggestions | POST | `/api/suggestion` | `{offset:0, page_referer:'chat', query, scene:'first_round', size:10}` (camouflage) |
| Research quota | GET | `/api/chat/research/usage` | — → `{total, used}` |
| Fake traffic | — | `/api/user/usage` POST `{usage:['kimiv','math']}`, `/api/chat_1m/user/status`, `/api/kimi_mv/user/status`, `/api/kimiplus/history`, `/api/kimiplus/search` POST `{offset:0,size:20}`, `/api/chat/list` POST `{offset:0,size:50}` | one is called randomly before streaming |

**Camouflage note:** `pre-n2s`/`suggestion`/`tokenSize`/`fakeRequest` are fired *sponsor-style* (`Promise.catch(()=>'continue')`) purely to mimic the web client's traffic pattern.

### Connect RPC path (kimi-auth flow) — `baseUrl = 'https://www.kimi.com'` (chat-v2.ts / connect-rpc/client.ts)
- **Endpoint:** `POST /apiv2/kimi.gateway.chat.v1.ChatService/Chat` (note: `apiv2`, service `(kimi.)gateway.chat.v1`, method `Chat`)
- Content-Type: `application/connect+json`, `Connect-Protocol-Version: 1`
- Body = **binary Connect envelope** (see §3/§4). The repo reads the whole response as `arraybuffer` and parses all frames afterwards (not incremental streaming).

---

## 2. Auth — both verified forms

### (a) `refresh_token` (localStorage) → Bearer access_token — legacy API
- Source: browser on kimi.moonshot.cn → DevTools → Application → **Local Storage → `refresh_token`**. If displayed as an **array**, join elements with `.` before using (README + example-8.jpg). JWT with `typ: refresh` (payload `app_id:'kimi', typ:'refresh'`).
- Exchange (`requestToken()` in chat.ts): **GET `https://kimi.moonshot.cn/api/auth/token/refresh`** with `Authorization: Bearer <refresh_token>` (+ fake headers). Response JSON keys: **`access_token`, `refresh_token`** (no request body). Then **GET `/api/user`** with `Authorization: Bearer <access_token>` to obtain `data.id` (userId).
- Token lifetime/caching: `ACCESS_TOKEN_EXPIRES = 300` s — the access_token is cached in a Map for **5 min**, then re-exchanged on next use. Different refresh_tokens are single-flighted via `accessTokenRequestQueueMap` (no lock beyond that).
- After exchange, **every** legacy call (chat, files, etc.) uses `Authorization: Bearer <access_token>` + `X-Traffic-Id: <userId>`.
- 401 or `error_type:'auth.token.invalid'` in any response → delete cached access_token (next attempt re-refreshes; a persistent 401 means the refresh_token is dead → **re-login** and re-extract).

### (b) `kimi-auth` cookie (JWT) → Connect RPC — new API
- Source: on kimi.moonshot.cn/www.kimi.com → DevTools → Application → Cookies → domain `https://www.kimi.com` → cookie **`kimi-auth`**. Full JWT starting `eyJ`, payload contains `app_id:'kimi', typ:'access'`, plus `sub` (userId), `device_id`, `ssid`.
- **No exchange step**: it is used as-is: `Authorization: Bearer <kimi-auth JWT>` on `www.kimi.com/apiv2/...` (`ConnectRPCClient` interceptor). Device/session/user IDs are extracted from the JWT payload when available: `X-Msh-Device-Id` ← `payload.device_id`, `X-Msh-Session-Id` ← `payload.ssid`, `X-Traffic-Id` ← `payload.sub`. Lifetime not documented in repo → treat as short-lived; on expiry re-extract cookie / re-login.
- Routing (`detectTokenType()` in chat.ts and chat-v2.ts): token starts `eyJ` AND has 3 dot-segments AND payload `{app_id:'kimi', typ:'access'}` → **Connect RPC**; otherwise → legacy API. This is the complete auth discriminator.

### Dedup/multi-account
- Legacy only: several refresh_tokens may be given as `Bearer T1,T2,T3`; the adapter splits on `,` (`tokenSplit()`) and picks one randomly per request (rate-limit pooling).
- chat-v2 also accepts `x-goog-api-key: <token>` as an alternative auth header.

---

## 3. Request (legacy completion, code-verified keys only)

`POST /api/chat/{convId}/completion/stream` — exact body built in `createCompletionStream()` / `createCompletion()`:

```jsonc
{
  "kimiplus_id": "kimi",            // 'kimi' default; 20-char [0-9a-z] id = agent; K1 → 'crm40ee9e5jvhsn7ptcg'
  "messages": [ { "role": "user", "content": "merged text" } ],  // ALWAYS exactly one user msg (messagesPrepare merges rounds as "user:...\nassistant:...\n"; injects system text "关注用户最新的消息" before final msg from round 2; user URLs wrapped in <url id="" type="url" status="" title="" wc="">URL</url>)
  "refs": [],                        // uploaded file IDs
  "refs_file": [ /* per-file objects: {detail, done:true, file:{}, file_info, id, name, parse_status:'success', size, upload_progress:100, upload_status:'success'} */ ],
  "use_math": false,                 // model contains 'math'
  "use_research": false,             // model contains 'research'
  "use_search": false,               // model contains 'search' (or adapter's use_search:true)
  "extend": { "sidebar": true }
}
```
- **No `max_tokens`, no `references`, no `temperature`** keys exist on this wire. `use_search`/`stream` are OpenAI-adapter-side body params of the proxy (`/v1/chat/completions`), not upstream keys (upstream gets the boolean).
- Segment continuation (after `finish_reason:length`): body `{segment_id, action:'continue', messages:[{role:'user',content:' '}], kimiplus_id, extend:{sidebar:true}}`.

**Headers on the stream call (FAKE_HEADERS + per-call):**
```
Authorization: Bearer <access_token>
X-Traffic-Id: <userId>
Referer: https://kimi.moonshot.cn/chat/<convId>
Accept: */*
Accept-Encoding: gzip, deflate, br, zstd
Accept-Language: zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7
Cache-Control: no-cache    Pragma: no-cache
Cookie: Hm_lvt_358cae4815e85d48f7e8ab7f3680a74b=<ts>; _ga=GA1.1.<10digits>.<ts>; _ga_YXD8W70SZP=GS1.1.<ts>.1.1.<ts>.0.0.0; Hm_lpvt_358cae4815e85d48f7e8ab7f3680a74b=<ts>   (generateCookie(): analytics junk, ts offsets up to 30d)
Origin: https://kimi.moonshot.cn
R-Timezone: Asia/Shanghai
Sec-Ch-Ua: "Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"
Sec-Ch-Ua-Mobile: ?0      Sec-Ch-Ua-Platform: "Windows"
Sec-Fetch-Dest: empty     Sec-Fetch-Mode: cors     Sec-Fetch-Site: same-origin
User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36
Priority: u=1, i
X-Msh-Device-Id: <~19-digit number>       // Math.random()*999999999999999999 + 7000000000000000000
X-Msh-Platform: web
X-Msh-Session-Id: <~19-digit number>      // Math.random()*99999999999999999 + 1700000000000000000
```

### Connect RPC request envelope (protocol.ts)
Binary format: `[flags: u8 = 0x00][length: u32BE][UTF-8 JSON payload]` (flags 0x00 = uncompressed; length is the JSON byte length). Request JSON:
```jsonc
{
  "scenario": "SCENARIO_K2",        // | SCENARIO_SEARCH | SCENARIO_RESEARCH | SCENARIO_K1 (model contains search/research/k1; thinking flag separate)
  "message": {
    "role": "user",
    "blocks": [ { "message_id": "", "text": { "content": "<user text>" } } ],
    "scenario": "SCENARIO_K2"
  },
  "options": { "thinking": false }  // true when model includes 'thinking' (kimi-k2-thinking)
}
```
One user message only (chat-v2 collapses all messages into the last one's text, joining multimodal text parts with `\n`). No file upload / multi-turn / agents on this path.

**Connect request headers:** `Content-Type: application/connect+json`, `Connect-Protocol-Version: 1`, `Accept: */*`, `Accept-Encoding: gzip, deflate, br, zstd`, `Accept-Language: zh-CN,zh;q=0.9`, `Origin: https://www.kimi.com`, `Referer: https://www.kimi.com/`, `R-Timezone: Asia/Shanghai`, `X-Language: zh-CN`, `X-Msh-Platform: web`, `User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36`, `Authorization: Bearer <JWT>`, optional `X-Msh-Device-Id` / `X-Msh-Session-Id` / `X-Traffic-Id` (from JWT).

---

## 4. SSE / response decoding

### Legacy upstream stream (`/completion/stream`, text/event-stream)
SSE lines, one JSON per `data:` line. JSON discriminator: **`result.event`** (string) + payload keys `text`, `id`, `msg`:
```
data: {"event":"req","id":"<segment_id>"}
data: {"event":"cmpl","text":"<text delta>"}
data: {"event":"search_plus","msg":{"type":"get_res","title":"<page title>","url":"<url>"}}
data: {"event":"length"}
data: {"event":"all_done"}
```
(event/value samples reconstructed from the parser branches; key names `event/text/id/msg.type/msg.title/msg.url` are the exact ones read in code.)
- **Content path:** `event=='cmpl'` → `result.text` → adapter appends to `choices[0].message.content` / emits `delta.content`. Careful: deltas are potentially multi-byte-split; repo re-buffers Buffers containing U+FFFD.
- **`req`** event carries the request/segment id (`result.id` → `segment_id`; needed to continue an over-length answer with `action:'continue'`).
- **`search_plus`** `msg.type=='get_res'` carries search hits (`title`,`url`); adapter renders them as `【检索 N】 [title](url)` lines into the content stream.
- **`length`** event → finish_reason `length`, then continue-loop.
- **Terminal markers:** `all_done` (success) and `error` (finish_reason becomes stop + synth text `'\n[内容由于不合规被停止生成，我们换个话题吧]'`; network close also resolves the promise). There is no `data: [DONE]` upstream (the adapter itself emits `data: [DONE]\n\n` to OpenAI clients).
- **Reasoning/thinking on legacy path: NOT handled in this repo.** K1 is hard-routed to `kimiplus_id crm40ee9e5jvhsn7ptcg`; unknown events are silently dropped. Community lore says Kimi reasoning deltas use a `prsn` event type — **not code-verified here**, treat as to-confirm.
- **Usage:** fabricated by adapter: `{prompt_tokens:1, completion_tokens:1, total_tokens:2}` (or message-length counts on Connect path) — **no real usage exists upstream**. Only in the final chunk.
- SSE line format of the adapter output: `data: {"id":convId,"model":…,"object":"chat.completion.chunk","choices":[{"index":0,"delta":{…},"finish_reason":null}],"segment_id":"…","created":<unix>}\n\n`, final chunk carries `usage` + `finish_reason`, then `data: [DONE]\n\n`.

### Connect RPC stream (apiv2)
Response = concatenated binary frames with identical envelope `[u8 flags][u32BE len][JSON]`. JSON message fields (types.ts `ConnectMessage`):
```
op: 'set' | 'append'          // delta operation for the block
eventOffset?: number; mask?: string
chat?: { id, name }                     // chatId (first frames)
message?: { id, parentId?, role, status?, scenario? }  // assistant message id
block?: { id, parentId?, text?: { content, flags? }, think?: { content }, multiStage?: { stages:[{name,status}] } }
heartbeat?: {}   done?: {}              // done:{} = TERMINAL marker

Reasoning channel — **verified against `XxxXTeam/kimi2api` client.py (_extract_phase / _extract_delta), 2026-10-27** (the audited fork's own extraction ignored it):

- `mask` containing **`block.think`** → the frame targets the thinking block: `block.think.content` = a reasoning delta (NOT answer text). Any other mask / no mask → `block.text.content` per phase below.
- **Phase** state machine, carried across frames:
  - `block.multiStage.stages[0].name === "STAGE_NAME_THINKING"` → phase = status `completed` ? `"answer"` : `"thinking"`;
  - else `block.text.flags` — `"thinking"`/`"answer"` — sets the phase literally.
  - Unset fields keep the current phase.
- A `block.text.content` delta during phase `"thinking"` is **reasoning**, not answer.
- Compressed frames: header flag byte has bit 7 set (`flags & 0x80`) → skip payload without decoding (kimi2api does the same).
- `heartbeat:{}` frames → no delta. `done:{}` → terminal. `done`/`heartbeat`/`message`/`chat` frames carry no text.
- **`error:{message}` frames exist on this stream** and must abort the request (kimi2api raises) — the audited fork never checks for them.
- Continuity: `chat.id` (first frames) + `message.id` (assistant) can be fed back as `chat_id` / `parent_id` on the next round (kimi2api keeps server-side conversations this way; the audited fork ignores both and stays single-user-message).
- Scenario `SCENARIO_K2D5` is what kimi2api sends by default (2026-10-09); the audited fork sends `SCENARIO_K2`. Both shapes observed — treat fork values as the conservative baseline, K2D5 as possibly-required-by-newer-routers (re-verify live when possible).

---

## 5. Models (web UI + adapter aliases)

- **Adapter-side route words** (any of them may be freely combined; README: names are cosmetic, the real backend model follows the product's routing): `kimi` (default), `search`, `research`, `k1`, `math`, `silent`, `thinking` — e.g. `kimi-search`, `kimi-silent`, `kimi-k2-thinking` → `options.thinking`. A **20-char `[0-9a-z]`** model string is used verbatim as `kimiplus_id` (agent/model id from the URL, e.g. the agent `coo6l3pkqq4ri39f36bg`).
- **Connect scenarios:** `SCENARIO_K2` (default), `SCENARIO_SEARCH`, `SCENARIO_RESEARCH`, `SCENARIO_K1`.
- **K1 hardcoded kimiplus_id:** `crm40ee9e5jvhsn7ptcg`.
- **`/v1/models` catalog** (mirror of the Moonshot OpenPlatform — not web-UI ids): `kimi-k2-0905-preview`, `kimi-k2-0711-preview`, `kimi-k2-turbo-preview`, `kimi-k2-thinking`, `kimi-k2-thinking-turbo`, `moonshot-v1-{8k,32k,128k}` (± `-vision-preview`), `kimi-latest`.

---

## 6. Gotchas

- **Rate limit:** normal accounts → **30 long-text rounds / 3 h** (short messages unlimited, README claim). Research ("探索版") has a separate quota checked live via `/api/chat/research/usage` → error "探索版使用量已达到上限". Mitigation used by the project: token pooling with `,`.
- **Ban/re-liability:** reverse use is explicitly unstable; original repo author was banned & repo removed for supply-chain malware. Do not host publicly; for production use the paid platform API (platform.moonshot.cn, OpenAI-compatible).
- **Retry policy (adapter):** 3 retries (`MAX_RETRY_COUNT=3`) with 5 s delay on stream errors.
- **Errors:** HTTP 401 → cached access_token dropped (re-login needed if refresh_token dead); `error_type:'auth.token.invalid'` → same; `error_type:'chat.user_stream_pushing'` → stream push conflict; else `[请求kimi失败]: <message>` generally. 401-class mapping in `checkResult()`.
- **Multi-turn:** kill switch — upstream protocol accepts exactly ONE user message; the repo merges prior rounds into one string (`user:`/`assistant:` prefixed) inserting a Chinese attention system message ("关注用户最新的消息"); native multi-turn only via passing back `conversation_id` (and round 1 must pass `none`, otherwise round 2 is empty).
- **File upload (legacy only), 4 steps, ≤100 MB (`FILE_MAX_SIZE=100*1024*1024`):** ① POST `/api/pre-sign-url` `{action:'file'|'image', name}` → `{url (OSS PUT), object_name, file_id}`; ② `PUT <OSS presigned url>` raw bytes with `Content-Type` + auth headers; ③ poll POST `/api/file` (`{type:'file', name, object_name, file_id:'', chat_id}` or `{type:'image', file_id, name}`) until `status` ∈ {`initialized`,`parsed`}; ④ POST `/api/file/parse_process` `{ids:[fileId], timeout:120000}` until parsed. Then pass `refs:[fileId]` + `refs_file` array into completion.
- **Region/locale:** requests pose as CN desktop Chrome (`zh-CN`, `R-Timezone: Asia/Shanghai`, fake CN cookies). No region-block handling exists in code; kimi.com/moonshot.cn signup & access is region-sensitive — assume CN/Intl-Cloudflare friction, verify per-IP.
- **Connect client buffers whole response** (`responseType:'arraybuffer'`), so a true streaming adapter must implement incremental frame parsing (count 5-byte headers while reading the body stream). Trailer/heartbeat/mask fields are parsed but unused.

---

## 7. Complete curl examples

### Legacy curl (2 first steps + stream)
```bash
REFRESH="<localStorage refresh_token>"

# 1) exchange for access_token
curl -s 'https://kimi.moonshot.cn/api/auth/token/refresh' \
  -H "Authorization: Bearer $REFRESH" \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' \
  -H 'R-Timezone: Asia/Shanghai' -H 'X-Msh-Platform: web' -H 'X-Msh-Device-Id: 7123456789012345678' -H 'X-Msh-Session-Id: 1712345678901234567'
# → {"access_token":"...","refresh_token":"..."}

ACCESS="<access_token>"
# 2) create conversation (also GET /api/user for data.id → X-Traffic-Id)
curl -s -X POST 'https://kimi.moonshot.cn/api/chat' \
  -H "Authorization: Bearer $ACCESS" -H 'X-Traffic-Id: <userId>' -H 'Origin: https://kimi.moonshot.cn' \
  -H 'Content-Type: application/json' -H 'Referer: https://kimi.moonshot.cn/' \
  -d '{"enter_method":"new_chat","is_example":false,"kimiplus_id":"kimi","name":"未命名会话"}'
# → id

# 3) streaming completion
curl -N -X POST 'https://kimi.moonshot.cn/api/chat/<CONV_ID>/completion/stream' \
  -H "Authorization: Bearer $ACCESS" -H 'X-Traffic-Id: <userId>' \
  -H 'Referer: https://kimi.moonshot.cn/chat/<CONV_ID>' \
  -H 'Origin: https://kimi.moonshot.cn' -H 'Content-Type: application/json' \
  -H 'Cookie: Hm_lvt_358cae4815e85d48f7e8ab7f3680a74b=1761000000; _ga=GA1.1.1234567890.1761000000; _ga_YXD8W70SZP=GS1.1.1761000000.1.1.1761000000.0.0.0; Hm_lpvt_358cae4815e85d48f7e8ab7f3680a74b=1761000000' \
  -H 'R-Timezone: Asia/Shanghai' -H 'X-Msh-Platform: web' -H 'X-Msh-Device-Id: 7123456789012345678' -H 'X-Msh-Session-Id: 1712345678901234567' \
  --data-raw '{"kimiplus_id":"kimi","messages":[{"role":"user","content":"hi"}],"refs":[],"refs_file":[],"use_math":false,"use_research":false,"use_search":false,"extend":{"sidebar":true}}'
```

### Connect RPC curl (kimi-auth)
```bash
# build Connect frame: [0x00][u32BE len][JSON]
node -e "const j=JSON.stringify({scenario:'SCENARIO_K2',message:{role:'user',blocks:[{message_id:'',text:{content:'hi'}}],scenario:'SCENARIO_K2'},options:{thinking:false}});const b=Buffer.from(j,'utf8');const f=Buffer.alloc(5+b.length);f.writeUInt8(0,0);f.writeUInt32BE(b.length,1);b.copy(f,5);require('fs').writeFileSync('frame.bin',f);"

curl -s -X POST 'https://www.kimi.com/apiv2/kimi.gateway.chat.v1.ChatService/Chat' \
  -H 'Authorization: Bearer <eyJ… kimi-auth JWT>' \
  -H 'Content-Type: application/connect+json' -H 'Connect-Protocol-Version: 1' \
  -H 'Accept: */*' -H 'Origin: https://www.kimi.com' -H 'Referer: https://www.kimi.com/' \
  -H 'X-Language: zh-CN' -H 'R-Timezone: Asia/Shanghai' -H 'X-Msh-Platform: web' \
  -H 'User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36' \
  --data-binary @frame.bin --output resp.bin
node -e "const d=require('fs').readFileSync('resp.bin');let o=0;while(o+5<=d.length){const l=d.readUInt32BE(o+1);if(o+5+l>d.length)break;console.log(JSON.parse(d.slice(o+5,o+5+l).toString('utf8')));o+=5+l;}"
```

### Raw decodings (sample shapes, values illustrative)
Legacy upstream SSE:
```
data: {"event":"req","id":"cmpl-abc123x"}

data: {"event":"cmpl","text":"你好"}

data: {"event":"search_plus","msg":{"type":"get_res","title":"Example","url":"https://example.com"}}

data: {"event":"all_done"}
```
Connect frames (decoded JSON):
```jsonc
{"op":"set",   "chat":{"id":"cvu0ab12cd34","name":"Hi"},"message":{"id":"m0abcd","role":"assistant","status":"in-progress"}}
{"op":"append","block":{"id":"b1","text":{"content":"你好"}}}
{"op":"append","block":{"id":"b1","text":{"content":"！"}}}
{"done":{}}
```

---

## 8. Other Kimi implementations worth noting

- `XxxXTeam/kimi2api` (Python, updated 2026-10-09) — full Connect-path client with the **verified reasoning extraction** (`_extract_delta`: mask/flags/multiStage machinery above), server-side conversation continuity (`chat_id` + `parent_id`), JWT-claim device ids, retry policy (3× backoff), and stream error propagation. Used as the reasoning-channel source of truth.
- `xiaoY233/Chat2API` — the fork's declared successor; unified reverse-API maintenance venue.
- `LLM-Red-Team/kimi-free-api` — original Vinlic-lineage repo; **deleted/banned, contained malicious obfuscated code** → never reuse its `src/api/chat.js`; treat all its forks/distributions as untrusted until audited.
- `dwgx/WindsurfAPI` (JS, active Oct 2026) — Windsurf cloud reverse proxy exposing Kimi among 100+ models via OpenAI/Anthropic/Gemini-compatible surfaces.
- `KalonixReal/chat2api-merged` (TS) — Windows proxy for Kimi (+Qwen/DeepSeek/GLM) with multi-account failover and session affinity.
- `aryaniiil/kimi-reverse-api` (Python) — cookie+header-based unofficial API with refresh support.
- `eraycc/kimi-k2api` (TS) — K2 reverse→OpenAI adapter.
- `ada682/hermes-openclaw` — claims "unlimited pool" K2.x; treat with caution.
- Sane alternative: Moonshot **paid** OpenPlatform API (`platform.moonshot.cn`), OpenAI-compatible, models `kimi-latest`, `kimi-k2-*`, `moonshot-v1-*`.

### Adapter TODO flags (things this fork does NOT verify)
- Exact kimi-auth JWT lifetime & refresh flow on kimi.com (`/apiv2/...auth.v1.AuthService/...`) — repo only re-extracts from browser.
- ~~Reasoning deltas (`prsn`? / separate thinking block filters)~~ — **RESOLVED 2026-10-27** via `XxxXTeam/kimi2api`: the reasoning channel is `mask:"block.think"` → `block.think.content`, with phase tracked via `block.text.flags` ("thinking"/"answer") and `block.multiStage.stages[0]` (`STAGE_NAME_THINKING`, status flips thinking→answer). There is **no `prsn` event** anywhere in either reference; lore was wrong. aibridge implements this on the Connect path (tests/kimi.test.ts). Legacy streaming path still has no verified thinking extraction (K1 hard-routes to its kimiplus_id; unknown events dropped in the fork).
- `use_search:true` adapter param simply rewrites model→`kimi-search` and forwards `use_search` upstream; there is no `references` key anywhere on the wire.
- **Native multi-turn reuse (legacy REST live-verified 2026-12-31):** skipping `POST /api/chat` and posting only the latest user turn to `/api/chat/{convId}/completion/stream` retained Turn 1 context (`req` advanced to a new segment id; `DELETE /api/chat/{convId}` returned 200). Connect RPC `chat_id` reuse remains unverified (no `kimi-auth` JWT available).
