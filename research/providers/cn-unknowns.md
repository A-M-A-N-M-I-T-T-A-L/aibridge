# CN "Unknowns" — Tencent AI Studio (Hunyuan), Xiaomi MiMo, LongCat

Research date: 2026-10-26 · for `websession` (browser-login → capture session → call site HTTP endpoints)
Methods: direct `fetch` of HTML/JS bundles via Code Mode (bundle regex mining), GitHub API repo search, unauth upstream probes.
⚠️ `websearch` integration returned zero results for every query (tool appears broken this session); all claims below come from **direct fetches of the sites/bundles/UTF-8 raw GitHub files** unless marked otherwise.

Legend: ✅ verified by direct fetch today · ❓ likely · 🔒 NEEDS LIVE CAPTURE (dynamic auth / browser-only)

---

## A) Tencent Hy AI Studio — https://aistudio.tencent.com (also aistudio.tencent.ai)

Both hosts serve the same SPA titled **"Hy AI Studio"** (`<title>`, zh-CN), CDN:
`cdn-portal.hunyuan.tencent.com/public/*.js` (.com) and `cdn-aistudio-front.hy.tencent.ai/public/*.js` (.ai).
`aistudio.tencent.ai` ≠ Tencent Cloud *AI Studio*; this is Hunyuan's consumer/creator portal (跟 元宝/yuanbao 关联，含并链接 `yuanbao.tencent.com`).

### A1. Models exposed
- Model list is fetched at runtime: `POST /api/agent/model/list` with body `{agentId:"HunyuanDefault"}` (bundle: `GET_MODEL_LIST` → `/api/agent/model/list`; `const E="HunyuanDefault"`). 🔒 live for the real UI list.
- Model-id strings found statically in `index__e4b8f24*.js` (3.9 MB):
  `hy3`, `HunyuanDefault`, `hunyuan-t1-latest`, `hunyuan_t1`, `hunyuan_1119`, `hunyuan_large`, `hunyuan_gpt_175B_0404`, `hunyuan-agent-default`, `hunyuan-image`, `hunyuan-image-retrieval`, `hunyuanLink`.
  The bare string `hy4` **is present** in the bundle (could not extract context in a 3.9 MB minified file) — consistent with user's "Hy3/Hy4" naming; 🔒 confirm exact ids via the model-list API after capture.
- Channel types inside bundle (`E="3d_engine"`, `e.HUNYUAN_LARGE="hunyuan_large"`, `e.MODEL_SQUARE="model_square"`, `e.HOME="h…"`) → Studio = chat + model-square + 3D/video/image tools.

### A2. Login requirements
- OAuth code flow: module builds `<...>/api/auth-center/oauth2/authorize` against **`https://tai.it.tencent.com`** (“太湖合作伙伴登录” / “合作伙伴账号登录方式”) with `state:"abcdefg123456"`, `scope:"openid offline"`, `response_type:code`, `redirect_uri`, per-client `client_id` (constant `r="102785303"` seen near captcha init).
- In-page modal supports **phone + verification code** (`PhoneInput`, `captchaAppId`, `sendVerificationCode`, “根据相关法规要求，请完成一次手机号验证”), plus WeChat/QQ scan (`https://aistudio.tencent.com/scan`, `https://hy.tencent.com/scan`, weapp appid `wxd5201eb08d2fa15c`).
- Post-login token plumbing (bundle, quoted):
  - `w["X-Token"]=…, w["X-Source"]=…, w["X-ID"]=uid` where uid falls back to `localStorage.getItem("weapp-uid")`;
  - `Object.assign(e.headers,{Authorization:\`Bearer ${e.headers["X-Token"]}\`})` (Bearer built from X-Token dynamically);
  - `...(0,o.fc)()?{"X-Token":(0,o.fc)()}:{}, withCredentials:!0, "Space-Id":localStorage.getItem("hy-space-id")||…"`;
  - axios instance: `u=default.create({baseURL:s._n, withCredentials:!0, headers:{"X-Requested-With":"XMLHttpRequest", "X-Source": mobile? (miniProgram?"miniprogram":"h5"):"web"}})`.
- Relevant localStorage keys: `hyUserName`, `userInfo`, `hy-space-id`, `hasNewChat`, `weapp-uid`. Cookie class unknown 🔒.

### A3. Official API presence
- ✅ **Official OpenAI-compatible Hunyuan API exists**: `GET/POST https://api.hunyuan.cloud.tencent.com/v1/models` / `/v1/chat/completions` → `401 {"error":{"message":"Incorrect API key provided: . You can find your API key at https://console.cloud.tencent.com/hunyuan/start.","type":"invalid_request_error"}}`. Paid per-token (docs: https://cloud.tencent.com/document/product/1729). **This is the sane "official" wrap target.**
- ✅ **Free-tier gateway via CodeBuddy**: `POST https://copilot.tencent.com/v2/chat/completions` → `401 openresty/APISIX` unauth. Reverse-engineered repo documents it fully (see A4). Site confirmed to be CodeBuddy assets (`download.codebuddy.cn` favicon). Free activity id `hy3-free-trial-202608`, streaming-only (non-stream returns `code 11101`).
- AI Studio web also has a partner OpenAPI-trial console (paths `/api/admin/auditOpenAPI/*`, `/portal/userApi/applyList`, `/api/vision_platform/apikey/common`) — auth-gated, partner only.

### A4. Reverse repos (GitHub search API)
- ✅ **zhangjianqiang123/hy3-proxy** (★6, MIT): wraps CodeBuddy gateway → OpenAI-compatible. Upstream `https://copilot.tencent.com/v2/chat/completions`, headers `Authorization: Bearer <accessToken>`, `X-User-Id`, model `hy3`, SSE-only; proxy offers `/v1/chat/completions` + `/v1/responses`, tool calling; exchanges agent system prompts to dodge content filter. Token source = “WorkBuddy”(CodeBuddy) client login file on disk (`start-hy3.bat` reads it) — **not a browser session**; 🔒 whether the web portal can mint this token is unverified.

### A5. Static endpoint evidence (regex hits, `index__e4b8f24*.js` unless noted)
Chat core (mapped via `apiType` enum → `a.y` dict in module 32813):
- `POST /api/new-portal/chat` (AGENT_CHAT — main send), `POST /api/new-portal/stop/chat/{id}`, `/api/new-portal/chat/repeat/{id}` (re-send with `{...history, agentId, supportHint:0|1}`), `/api/new-portal/chat/conversation/update|clear|share`, `/chat/conversation/history/del`, `/api/new-portal/user/agent/conversation/v1/detail` (GET_AGENT_CHAT_DETAIL, POST), `/user/agent/conversation/continue`, `/user/agent/conversation/textcheck`
- `POST /api/new-portal/generate/id` (conversation id mint), `GET /api/info/general`, `GET /api/models`, `GET /api/getuserinfo`, `GET /api/agent/model/list` (body `{agentId}`), `/api/new-portal/getChatConfig`
- ASR/RTC over `wss://${(0,l.yA)()}/api/new-portal/asr/realtime/recognize`, `.../asr/chatinput/recognize`, `.../aiRoleClone/realtime` (`yA()` = host fn, not statically resolvable)
- Files: `POST /api/new-portal/chat/resource/genUploadInfo` (COS upload → Tencent COS SDK w/ TmpSecretId auth), `GET /api/new-portal/chat/resource/v1/download?resourceId=`
- Auth center: `GET /api/auth-center/oauth2/authorize`, `/api/jointappid` (hy-web bundle), `POST /api/oalogin`
- Misc: `/api/third_plugin/list`, `/api/inputguide/agentSkills`, `/api/new-portal/audio/synthesis`, podcast `/api/new-portal/podcast/hint|interact|relInfo`, image `/api/image/*`, OCR `/api/vision_platform/ocr`, dozens of `/api/vision_platform/auth/*`.
- Direct probe `GET https://aistudio.tencent.com/api/models` (+ 4 siblings) all returned the **SPA shell HTML** → same-origin endpoints want the axios headers (`X-Source: web`, `X-Requested-With`, X-Token) and/or are served under a different axios `baseURL` (`s._n = i.zo`, module 66964 — value not statically resolvable in minified chunk) → 🔒 confirm base host & shape live.
- SSE chat client uses fetchEventSource-style with `heartbeat: h.Kc` and `sse_end_for_detail_id_{id}` bus.

### A6. Likely request/response (unverified shape)
- `POST /api/new-portal/chat` JSON, streaming SSE; inferred fields from REPEAT_AGENT_CHAT payload `{ ...history/conv map, agentId, supportHint 0|1 }` + `chatId`/conversation id from `/api/new-portal/generate/id`; stop/repeat/feedback use `{id}` path suffix. 🔒 Capture needed for exact field names (convs, speechesV2[0].content arrays exist in the response model; speaker "human" vs assistant).
- Needed headers after login: `Cookie` (withCredentials) + `X-Token` (+ `X-ID`, `X-Source: web`, `Space-Id` on some routes; Authorization-Bearer conversion happens for some X-Token values).

### A7. Capture plan (live session)
1. Open `https://aistudio.tencent.com`, DevTools → Network, Log requests; login (WeChat scan or phone) — note the `tai.it.tencent.com/api/auth-center/oauth2/authorize` chain + any `/api/oalogin`.
2. Record: which cookie/token lands (Application → Local Storage: `userInfo`, `hyUserName`, `hy-space-id`, `weapp-uid`; Cookies domain `tencent.com`).
3. Send one chat message; grab the `POST /api/new-portal/chat` full request (payload JSON, headers, `X-Token`, SSE response frames incl. event `create/content/finish` naming) and `/api/new-portal/generate/id`.
4. Open model picker → capture `/api/agent/model/list` body+response (get exact model ids incl. hy4).
5. Try `stop` + a `/chat/repeat/{id}` once. Check `wss` ASR endpoints (optional; skip for v1).
6. Separately (CodeBuddy path): install CodeBuddy desktop client, login, find accessToken file, replay `POST /copilot.tencent.com/v2/chat/completions {model:"hy3", stream:true}`.
7. Official-API test: buy/claim hunyuan key at console.cloud.tencent.com/hunyuan/start → `curl api.hunyuan.cloud.tencent.com/v1/models` with the key (confirm model list incl. hunyuan-t1/hy equivalents).

**Feasibility: MEDIUM.** Studio web chat is capturable (mobile web view, X-Token in localStorage), but endpoint surface is big and partner-oriented; the officially documented Cloud API is the robust target; CodeBuddy gateway gives free `hy3` but needs client login files, not a browser session.

---

## B) Xiaomi MiMo — https://aistudio.xiaomimimo.com (+ api.xiaomimimo.com)

`www.xiaomimimo.com` NXDOMAIN; `mimo.xiaomi.com` is a model PR page (no API). “Ximi Indigo” not found. Studio title: **"Xiaomi MiMo Studio"**, strict CSP (`script-src 'self'`), React/webpack (458 chunks), much of it an agent/“open-claw” platform UI.

### B1. Models (not in broken UI — from official-API ecosystem, ✅ code+README)
- `MiMo-V2.6-Pro-UltraSpeed`, `MiMo V2.6 Pro`, `MiMo V2.6 Flash` — 1M context (`maxInputTokens 917504`, out 131072), all with `thinking`, `vision`, `toolCalling` (sdcb/xiaomimimo-for-copilot `consts.ts`, MODELS registry).
- Free/anonymous alias model: **`mimo-auto`** (mimocode2api default; auto token + model alias mapping). A `MiMo-V2.5-TTS` voice model also exists (xyuai/XiaomiMiMo-TUI). 🔒 Studio UI model list after login.

### B2. Login requirements (Studio web)
- Sign-in exists (strings "You'll be redirected to the sign-in page", `auth.logout.*`), plus channel OCR-ish paths `/open-apis/user/mimo-claw/channel-login`, `/open-apis/user/mimo-claw/channel`. Identity provider 🔒 (likely Xiaomi account SSO). CSP same-origin only; API keys for the *Studio agent platform* ("mimo-claw token plan", `bindApiKey`, `resetTokenPlanKey`, `quotaUsage`) are managed in-UI.

### B3. Official API presence
- ✅ **Official OpenAI-compatible API**: `https://api.xiaomimimo.com/v1` — unauth `GET /v1/models` → `401 {"error":{"message":"Invalid API Key","param":"Please provide valid API Key",...,"type":"invali[d]"}}` (standard OpenAI error). BYOK: sdcb Copilot extension default base `https://api.xiaomimimo.com/v1` + user API key (Coding Planpurchase).
- ✅ **FREE anonymous path** (from XxxXTeam/mimocode2api `auth.py`/`upstream.py`, MIT):
  1. `POST {base}/api/free-ai/bootstrap` body `{"client": <client_id>}` → resp `{"jwt": "..."}`; client = `sha256(hostname|platform|arch|cpu|username)` — the same id the official mimocode CLI computes (Node OS fields; config.py replicates incl. Windows `os.cpus()[0].model` string). JWT cached, decoded `exp` claim; refreshed on 401.
  2. `POST {base}{chat_path}` headers: `Authorization: Bearer <jwt>`, `Content-Type: application/json`, `User-Agent: "<settings UA> ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14"` (server-side SDK detection), `X-Mimo-Source: <x_source>`, `x-session-affinity: ses_<24 hex>`. Body forced `{"stream":true,"stream_options":{"include_usage":true}, ...}`; upstream always SSE.
  - 🔒 exact `chat_path`/`x_source` defaults live in `config.py` (README shows `.env` only sets names) — grab file during repo clone; then curl the bootstrap once to verify 200 + jwt.
- ❓ Pricing: Coding Plan (subscription) for `api.xiaomimimo.com/v1`; `mimo-auto` free tier quota unknown.

### B4. Reverse repos
- ✅ XxxXTeam/mimocode2api (★17) — protocol documented above.
- ✅ sdcb/xiaomimimo-for-copilot (★26) — official API BYOK into Copilot: reasoning_content streaming, prompt caching (`prompt_cache_hit_tokens`/`cached_tokens`), agent tools, vision.
- ✅ hecaodong/xiaomimimo-extended (★5) — Claude Code unlock for Coding Plan (web search, images hidden caps).

### B5. Bundle evidence (main.41a56ba0.chunk.js, 751 KB)
- Endpoints: `/fastchat`, `/open-apis/chat`, `/open-apis/bot/chat`, `/open-apis/chat/liveKit`, `/open-apis/asr`, `/open-apis/tts`, `/open-apis/user`, `/open-apis/user/mimo-claw/channel-login`, `/open-apis/re* (dialog/chat/react/contact/resource/agreement/event)`, `/chat/dialog/metrics/save`, `/mimo-claw/{create,status,quotaUsage,tokenPlanUsage,apiKeyUsage,bindApiKey,unbindApiKey,resetTokenPlanKey,destroy,restart,repair,reset,archive-url}`.
- Domains: `https://platform.xiaomimimo.com` (exec Platform), `https://ultraspeed.xiaomimimo.com`, `http://mimo.mi.ai.srv` (internal), `https://mimo.mi.com`.
- Studio = agent platform with built-in "claw" (openclaw-like) runtime bound to API key usage — its own surface is separate from the OpenAI API; simplest websession target might be Studio's `/fastchat` UI 🔒 but the **official free-ai/bootstrap path needs no browser at all**.

### B6. Request/response shape (from repo code, ✅)
`{model: "mimo-auto"|ids, messages[], stream:true}` → SSE OpenAI chunks incl. `reasoning_content`, usage w/ cached_tokens. Headers as B3. No cookies.

### B7. Capture plan
1. (Cheap first) `curl -X POST https://api.xiaomimimo.com/api/free-ai/bootstrap -H 'content-type: application/json' -d '{"client":"<sha256>" }'` → expect `jwt`; then `POST` chat path from `config.py` with the headers above → confirm `mimo-auto`.
2. If wrapping Studio web instead: open aistudio.xiaomimimo.com, login (Xiaomi SSO?), watch `open-apis/*` XHRs (Bearer/XSRF?), grab localStorage/cookies; screenshot model list.
3. Coding Plan: purchase/get key, `curl /v1/models` (+ chat streaming) for the three V2.6 models.

**Feasibility: HIGH.** Official OpenAI API + free anonymous JWT = best-supported target of the three; browser session only needed for the Studio UI.

---

## C) LongCat — https://longcat.chat (Meituan)

`longcat.ai` = separate "LongCat AI Coding Agent" marketing/product site (Vue bundle `com.keetapp...longcat.home`). `open.longcat.ai` NXDOMAIN. chat SPA chunks on `s3.meituan.net/static-prod01/com.sankuai.friday.fe.longcat/`, webpack date `truck "model_evaluation"`; loads `H5guard.js` (Meituan anti-bot) + `twitter-tracking (lx)`.

### C1. Models
- Upstream does not take a `model` param; behavior toggles are flags. Model ids in wrappers (✅ README): `longcat-default` (chat), `longcat-reason` (reasonEnabled), `longcat-search` (searchEnabled), `longcat-reason-search`; plus DeepSeek-compat aliases ×10. Agent selector = `agentId` (default `"1"`).
- Public open-source families: LongCat-Flash-Chat / Flash-Thinking (HF; `Meituan-LongCat` GitHub org), Flash-Omni multimodal (InquiringMinds-AI/longcat-next-multimodal repo). 🔒 live UI list (server may expose DeepSeek-Chat-compatible names via `configList`).

### C2. Login requirements
- CN logged-in mode = **Meituan SSO**: `/api/v1/user-loginV3`, `/api/v1/user-login`, `passport.meituan.com/user/api/v1/login/setToken` (also test/i18n hosts), `i.meituan.com/account/logout`, `passport.mykeeta.com` (international). Account = phone/SMS (Meituan account ecosystem). Cookie names used by wrappers (JessonChan): `_lxsdk_cuid=xxx; passport_token_key=yyy; _lxsdk_s=zzz`.
- ✅ **BUT the oversea endpoint needs NO login at all** (longcat2api v3 discovery) — verified today: `POST https://longcat.chat/api/v1/chat-completion-oversea-V2` unauth → `200 {"code":501,"message":"请求出错了，请您稍后再试。","data":null}` (reachable, not 401; likely wrong agentId/body for it to actually serve; 🔒 nail the minimal body).
- ✅ `GET https://longcat.chat/api/v1/configListUnlogin` unauth → `200 {"code":0,"message":"success","data":{genVideoLeftCount,deepResearchLeftCount,deepAgentLeftCount,...}}`.
- ✅ `POST /api/v1/agent` unauth → `400 {"code":400,"message":"对话不存在或已失效"}`.

### C3. Official API presence
- ✗ No public OpenAI-style API confirmed: `api.longcat.ai` exists (OpenResty) but `GET /v1/models` and `POST /v1/chat/completions` → `404 Not Found (openresty)`; `open.longcat.ai` DNS-Fail. `longcat.chat/api-docs|console|pricing|about` → shell/404. Weights on HuggingFace only. ❓ re-check Meituan-LongCat org/HF discussions; nothing obvious from bundle (no `sk-`, no apiKey UI strings found in sampled chunks).

### C4. Reverse repos
- ✅ **kylinpoet/longcat2api** (★3) — the protocol (below).
- ✅ **JessonChan/longcat-web-api** (★3, Go) — OpenAI + Claude (`/v1/messages`) compat, cookie prompt quoted in C2.
- ✅ OleksiyM/longcat-xcode-bridge (★2), yaowenhao666-ai/ai-chat-bot, Fromsko/neuron (terminal client).

### C5. Static endpoint evidence (✅ regex hits from chat SPA chunks)
Full `/api/v1/*` surface (sampled chunks): `/api/v1/agent` (main SSE carrier used by all chat wrappers — fetchEventSource-pattern XHR `accept:"text/event-stream,application/json"`, custom XHR impl), `/api/v1/agent-reconnect`, `/api/v1/chat-completion-V2`, `/api/v1/chat-regenerate-V2`, `/api/v1/chat-reconnect`, `session-{create,list,detail,rename,delete}`, `/configList`, `/configListUnlogin`, `/task-check`, `/task-stop`, `feedback-label`, `message-feedback`, `user-record`, `tts/voice-switch|voice-list`, `audio-conversation-save`, `query-route`, `case-report|remark`, `pre-share|share-record|share-info(/md|/html)|share-cancel`, `wx-config`, `appendix-upload`, `export`, `user-{loginV3,login,logout,current}`, `/useraccount/{ilogin,login}`.
- Stream client headers (bundle): `accept: "text/event-stream,application/json"`, `"Content-Type": "application/json"`, `"X-Requested-With": "XMLHttpRequest"`, `"X-Client-Language": <i18n>`; handles `code 401 → redirectToLogin()`, `code 456` special error, events `systemError`, heartbeat `onHeartbeat`.
- Request body for chat (README ✅ + shape matches V2 bundle calls): `{content, agentId, messages, reasonEnabled, searchEnabled, regenerate}` → SSE events `create/content/reason/finish` (README: `event.type` create/content/reason/finish; "no session-create needed on oversea endpoint").
- `mtgsig`/H5guard: loaded but no signing reference found in sampled chunks — probably applies to login/tracking or server-side black-hat mitigation is IP-based rather than signed headers 🔒 (retry oversea from warm IP).

### C6. Shape & headers summary
- No auth (oversea): plain `POST` + JSON body above; treat `messages` as last-turn context; stream events `create` (session/conv id), `content` (text deltas), `reason` (thinking deltas), `finish` (usage). Logged-in (CN): plus cookies `_lxsdk_cuid, passport_token_key, _lxsdk_s` (+ `X-Client-Language` zh).
- Feasible wrapper mapping: `model=longcat-reason|longcat-search` → flags; tool-calls emitted inline as `<tool_calls>` XML in content (per longcat2api) — parse to OpenAI tool_calls or leave as text.

### C7. Capture plan
1. Open incognito `https://longcat.chat`, Network tab, send a message logged-out: capture exact `POST /api/v1/agent` or `-oversea-V2` request from the international UI (query param? UA? `X-Client-Language`?) and full SSE transcript (event shapes per line).
2. Fuzz oversea-V2 with `{content, agentId:"1", reasonEnabled:false, searchEnabled:false, regenerate:false}` variations (stream true?) to get 200+real answer; test `messages` semantics (does it need history?).
3. Login once (Meituan phone) for CN mode: capture `/api/v1/user-loginV3` flow, then `session-create` → `chat-completion-V2`; record cookie set (passport_token_key lifetime).
4. Check `configList` (login) for quota fields to model rate limits.
5. Confirm no official API: try `api.longcat.ai` with plausible paths (/sse, /api/v1) — or ask HF/GitHub org for docs availability.

**Feasibility: HIGH.** Working, no-auth endpoint already public in community repos; only the minimal-request fuzz + ToS/captcha risk remain.

---

## Cross-cutting notes for `websession`
- Provider traits: Tencent = OAuth+cookie+X-Token heavy, SSE bespoke payload; MiMo = official OpenAI-compatible + free bootstrap (no browser needed); LongCat = cookie-only or zero-auth, keep-alive SSE custom.
- Keep report segments `NEEDS LIVE CAPTURE` marked above; they resolve in one browser session each.
- Suggested skill order in the package: B (MiMo) → C (LongCat oversea) → A-CodeBuddy (free hy3) → A-Studio web (highest effort).
