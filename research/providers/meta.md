# Meta AI (www.meta.ai) — reverse-engineered spec

> **Implementation status (2026-12-26):** remains a stub in
> `src/providers/meta.ts` (roadmap). Live research confirmed the status table
> below: chat migrated to DGW WebSocket frames validated server-side and the
> HTTP GraphQL chat path was removed, so a capture-and-HTTP adapter cannot
> complete a chat. No Google login on the consumer app. See AGENTS.md.

Sources (verified Oct 2026): `mir-ashiq/metaai-api` @ main (code `__version__ = "5.3.0"`, PyPI `metaai-sdk` 5.3.0, README v3.0.0 heading, CHANGELOG dated 2026-07-12), MIT license. Corroborated by `Strvm/meta-ai-api` (legacy HTTP flow), `OEvortex/Webscout` `webscout/Provider/meta.py` (same legacy flow), and https://j4eva.io/blog/meta-ai-idor (Mar 2026 bug-bounty writeup). Lines not checkable from these are marked **UNVERIFIED**.

## STATUS SNAPSHOT (critical)

| Capability | Transport | Status |
|---|---|---|
| Chat (text, Instant/Thinking) | browser automation (headless Chrome, `agent-browser`/Playwright) or DGW frame replay over WSS | ✅ works, NOT plain HTTP/SSE |
| Image gen (t2i) | browser automation | ✅ ~30–40 s/image |
| Media fetch by card id | HTTP GraphQL `POST https://www.meta.ai/api/graphql` | ✅ |
| Conversation warmup | HTTP GraphQL | ✅ |
| Video gen / extend / upload_image | — | ❌ ("I can't generate videos right now") |
| Anonymous chat (no login) | HTTP | ❌ removed Mar 2026 after IDOR fix (j4eva) |

Reason: v3.0.0 notes — "Meta AI migrated from HTTP GraphQL to **DGW (Datagram WebSocket)** for all chat and image generation… old HTTP-based methods no longer work — Meta's GraphQL schema changed (removed `RewriteOptionsInput`, `AttachmentInput`, `MentionInput`, `sendMessageStream`)" (CHANGELOG.md; corroborating issue #16 "GraphQL error (GRAPHQL_VALIDATION_FAILED): Unknown type \"RewriteOptionsInput\""). For **websession** this means: token capture + direct HTTP/SSE chat is currently **not achievable for chat/streaming on meta.ai**; only browser-drive or DGW replay paths remain. Official OpenAI-compatible API now exists in private preview: `https://api.meta.ai/v1`, `Authorization: Bearer $MODEL_API_KEY` (dev.meta.ai docs) — it is key-based, **not** cookie-web-based, so out of websession scope.

## 1. AUTH

Required cookies (mir-ashiq `CHANGES_AND_COOKIES.md`, `utils.py get_cookies_from_env()`):

| Cookie | Required | Notes |
|---|---|---|
| `datr` | ✅ yes | long-lived device cookie |
| `ecto_1_sess` | ✅ yes | session token, "expires frequently (hours to days)"; re-extract on auth failures |
| `abra_sess` | optional | "Needed in some regions (e.g. Indonesia)" |
| `fblst`, `c_user`, `lsd`, `fb_dtsg`, `abra_csrf` | not used by this repo | legacy flow only (Strvm); NOT in mir-ashiq code |

Cookie header built literally as (`client.py _cookie_header()`):
```
datr=<datr>; ecto_1_sess=<ecto_1_sess>[; abra_sess=<abra_sess>]
```
Obtaining: fully manual — log in at `https://www.meta.ai/`, DevTools → Application → Cookies → copy `datr` + `ecto_1_sess`; or env `META_AI_DATR` / `META_AI_ECTO_1_SESS`. `MetaAI.__init__` hard-fails without both. `browser.py` only *injects* them (`agent-browser cookies set <name> <value>` then `reload`). Login flow details (redirect to accounts.facebook.com etc.): **UNVERIFIED** in repo; README only says "log in with your Facebook account". Since Mar 2026 anonymous/temporary-ABRA access is gone ("you're required to authenticate with a Facebook or Instagram account before sending a single message", j4eva).

Access token (optional, for WS replay + HTTP GraphQL): format is **`ecto1:` prefix, not `Bearer`**. From `CHANGES_AND_COOKIES.md`: DevTools → Network → WS → open the `wss://gateway.meta.ai/ws/clippy` connection → copy the `Authorization=ecto1:...` value from the **query string**. Env: `META_AI_ACCESS_TOKEN` (should be just the token; `extract_access_token.py` wants `ecto1:<token>` in that env — oldest script, treat as legacy).

Headers repo actually sends to `www.meta.ai/api/graphql` (from `client.py`/`generation.py`):
- `User-Agent`: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0` (`DEFAULT_UA`)
- `Content-Type: application/json`
- `Origin: https://www.meta.ai`, `Referer: https://www.meta.ai/`
- optionally `Authorization: ecto1:<access_token>`

No `lsd`, no `fb_dtsg`, no `X-FB-LSD`, no `X-ASBD-ID` anywhere in current mir-ashiq code. Legacy (Strvm) form posts did use `lsd` + `fb_dtsg` + `x-fb-friendly-name` — see §2.

## 2. HTTP GraphQL (what still works) + legacy chat (does NOT)

Current verified calls (`client.py`, `generation.py`; endpoint constant `ENDPOINT = "https://www.meta.ai/api/graphql"`):

```json
{"doc_id": "e7f802582dbfed8e181b012e010993eb", "variables": {"conversationId": "<uuid>"}}
{"doc_id": "344570a4b8110dd9848829731d35c74a", "variables": {"cardId": "<card id>", "cardType": "IMAGE_CARD"}}   // or "VIDEO_CARD"; card id comes from meta.ai/create/{card_id}
```
Response paths parsed by `extract_media_urls()`: `data.imagineCardMedia.images[].url|fallbackUrl`, `data.imagineCardMedia.videos[].url|fallbackUrl`. doc_ids are constants "discovered in Meta's web JS" and rotate — `CHANGES_AND_COOKIES.md` records an earlier swap (`904075722675ba2c1a7b333d4c525a1b` → `83c79c30d655e0ae6f20af0e129101e2`).

Legacy anonymous chat (verified in `Strvm/meta-ai-api` `src/meta_ai_api/main.py`; known **broken** since mid-2026 schema/DGW change — keep as archaeology):
1. ToS/temp token: `POST https://www.meta.ai/api/graphql/`, body urlencoded `lsd=<lsd>&fb_api_caller_class=RelayModern&fb_api_req_friendly_name=useAbraAcceptTOSForTempUserMutation&doc_id=7604648749596940&variables={"dob":"1999-01-01","icebreaker_type":"TEXT",...}`, cookie `_js_datr=...; abra_csrf=...; datr=...`, header `x-fb-friendly-name: useAbraAcceptTOSForTempUserMutation` → token at `data.xab_abra_accept_terms_of_service.new_temp_user_auth.access_token`.
2. Send: `POST https://graph.meta.ai/graphql?locale=user` (anon) or `https://www.meta.ai/api/graphql/` (authed w/ `fb_dtsg` + cookie `abra_sess=...`); form fields `access_token=<tok>`, `fb_api_req_friendly_name=useAbraSendMessageMutation`, `server_timestamps=true`, `doc_id=7783822248314888`, `variables` JSON: `{"message":{"sensitive_string_value":"..."},"externalConversationId":"<uuid4>","offlineThreadingId":"<gen>","suggestedPromptIndex":null,"flashVideoRecapInput":{"images":[]},"flashPreviewInput":null,"promptPrefix":null,"entrypoint":"ABRA__CHAT__TEXT","icebreaker_type":"TEXT","__relay_internal__pv__AbraDebugDevOnlyrelayprovider":false,"__relay_internal__pv__WebPixelRatiorelayprovider":1}`.
3. Search plugin: `AbraSearchPluginDialogQuery`, `doc_id=6946734308765963`, variables `{"abraMessageFetchID":"<fetch_id>"}`.
4. Mid-2026 (j4eva, JSON body + Bearer): `POST https://www.meta.ai/api/graphql` headers `Authorization: Bearer <anon token>`, `x-abra-user-id: <id>`, body `{"doc_id":"d5fffbedf3822eddc3ea62236602ac97","variables":{"conversationId":"<uuid>","content":"...","userMessageId":"<uuid>","assistantMessageId":"<uuid>","userUniqueMessageId":"<uuid>","turnId":"<uuid>"}}`. Anonymous token came from `POST https://www.meta.ai/` with header `Next-Action: 00fdaa700bf1be3b98d1cf6e0893bf85cfbeec1092`, `Content-Type: text/plain;charset=UTF-8`, `Accept: text/x-component`, body `[]` → response contains `accessToken` + `id`. All removed/patched Mar 2026; current liveness **UNVERIFIED**.

`rev` query param: **UNVERIFIED** (none in any fetched code). Legacy anon endpoint used `?locale=user`.

Streaming format (legacy NDJSON era, Strvm `extract_last_response`/`stream_response`): body is newline-delimited JSON objects; each line `{"data":{"node":{"bot_response_message":{...}}}}`; roll conversation/thread ids from `bot_response_message.id` = `"<externalConversationId>_<offlineThreadingId>_<chatId>"`; terminate on `bot_response_message.streaming_state == "OVERALL_DONE"`; media at top-level line path `imagine_card.session.media_sets[].imagine_media[].{uri,media_type,prompt}`; `bot_response_message.fetch_id` → search sources. Sample below is schema-exemplar reconstructed from that parser (not a captured dump). Current DGW payloads: **UNVERIFIED** — no parser for inner chat delta JSON is shipped.

## DGW WebSocket detail (current, verbatim from `parser.py` + `client.py`)

```
wss://gateway.meta.ai/ws/clippy?x-dgw-appid=1522763855472543&x-dgw-appversion=1.0.0&x-dgw-authtype=15:0&x-dgw-version=5&x-dgw-uuid=0&x-dgw-tier=prod&Authorization=ecto1%3A<access_token>&x-dgw-app-origin=meta.ai&x-dgw-app-clippy-request-id=<uuid4>
```
Headers: `Cookie: datr=...; ecto_1_sess=...`, `User-Agent: <DEFAULT_UA>`, `Origin: https://www.meta.ai`. Exchange: recv hello → send EstablishStream ACK for conversation → send captured DATA frame → recv DATA/… until END_OF_DATA.

Frame types (`DgwFrameType`): DRAIN=3, DEAUTH=4, SMALL_ACK=7, PING=9, PONG=10, ACK=12, DATA=13, END_OF_DATA=14, ESTAB_STREAM=15.
- DATA (0x0D): `[0x0D][stream_id u16 BE][payload_len u24 LE][seq_num u8][flags 0x80][JSON payload]`
- ESTAB_STREAM (0x0F): `[0x0F][stream_id u16 BE][payload_len u8][flags 0x00,0x00][JSON ≤127 bytes]`
- ESTAB_STREAM payload: `{"x-dgw-app-x-ecto-conversation-id":"<uuid>","x-dgw-app-client-payload-type":"PROTO_INSIDE_JSON"}`
- DATA message body: outer JSON `{"req-id":"<string>","payload":"<base64 of inner JSON>"}`; conversation uuid = first `8-4-4-4-12` hex uuid found in inner text. DATA JSON may be split across raw bytes mid-frame (`buf.find(b'{')`)
- "The server validates message integrity, so you can't construct valid messages from scratch in Python" (README); frames are one-shot replays (idempotency).

## Capture example (curl)

Legacy/anonymous token provisioning (j4eva, Mar 2026; removed — shown as reference shape):
```bash
curl -s -X POST 'https://www.meta.ai/' \
  -H 'Next-Action: 00fdaa700bf1be3b98d1cf6e0893bf85cfbeec1092' \
  -H 'Content-Type: text/plain;charset=UTF-8' \
  -H 'Accept: text/x-component' \
  -d '[]'
```
Currently-working HTTP shape (mir-ashiq `fetch_card_media`):
```bash
curl -s -X POST 'https://www.meta.ai/api/graphql' \
  -H 'Content-Type: application/json' \
  -H 'Origin: https://www.meta.ai' \
  -H 'Referer: https://www.meta.ai/' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0' \
  -H 'Authorization: ecto1:YOUR_ECTO1_TOKEN' \
  -b 'datr=YOUR_DATR; ecto_1_sess=YOUR_ECTO_1_SESS' \
  -d '{"doc_id":"344570a4b8110dd9848829731d35c74a","variables":{"cardId":"743213812123456","cardType":"IMAGE_CARD"}}'
```

Example responses (reuse-block):
```jsonc
// NDJSON line shape (legacy sendMessageStream era — reconstructed from Strvm parser; not a captured dump)
{"data":{"node":{"bot_response_message":{"id":"9b2f…-uuid_75353444…_740028788…","streaming_state":"OVERALL_DONE","fetch_id":"8e0f21ac-…"}}}}
// imagine card media (HTTP GraphQL, verified path in generation.py)
{"data":{"imagineCardMedia":{"images":[{"url":"https://metaaiusercontent…/…jpeg","fallbackUrl":"…"}],"videos":[]}}}
```

## 3. Capabilities / API surface (repo)

Python SDK `MetaAI`: `prompt(message, thinking_mode=False, new_conversation=True)` → `{"message","conversation_id","raw"}`; `generate_image_new(prompt)` → `{"success","image_urls","conversation_id"}`; `list_conversations()`; `new_conversation()`; `fetch_card_media(card_id, "IMAGE_CARD"|"VIDEO_CARD")`; `replay_frame(frame_b64)`; `warmup_conversation(uuid)`; REST server (`api_server.py`): `GET /healthz`, `POST /chat`, `POST /image`, `POST /video` (501), `GET /conversations`, `POST /media`, `POST /reset`. Browser flow: switch Instant/Thinking via `button`+`[role=menuitemcheckbox]` clicks, fill textbox, Enter, poll for `img[src]/video[src]/a[href]` containing `fbcdn`, or assistant text via `[class*="assistant-message"]`; conversation id from URL `/prompt/([0-9a-f-]+)`. Media domains filter: `("scontent", "metaaiusercontent", "video")` minus statics `("rsrc.php", "static.xx.fbcdn", "/rsrc/", "/y_/")`.

## 4. Gotchas

- `ecto_1_sess` expiry hours–days; region blocked → JSON decode errors (legacy raised `FacebookRegionBlocked`); rate limiting on token flows ("Rate limited (wait 1-3 hours)", `extract_access_token.py`).
- doc_id/session churn (July 2026 schema break; DGW migration); 401/expiry shape for DGW/HTTP **UNVERIFIED** (repo treats non-200 as boolean false in `warmup_conversation`, `raise_for_status` elsewhere).
- Speed 30–40 s/image (browser); `datr` is a Meta security device identifier (linked to trusted-device account recovery, ysamm bounty).
- License: MIT (both mir-ashiq repos). Other implementations: `Strvm/meta-ai-api` (~398★, legacy HTTP GraphQL — likely dead post-July-2026), `OEvortex/Webscout` (`webscout/Provider/meta.py`, same legacy), official `https://api.meta.ai/v1` Model API (paid/private preview).
