# Meta AI (www.meta.ai) — reverse-engineered spec

> **Implementation status (2026-12-27): live-verified, browser-driven.**
> `src/providers/meta.ts` is no longer a stub: it drives the real www.meta.ai web
> app in a lazily-launched headless Chromium context with the captured `.meta.ai`
> cookies injected (Playwright is loaded dynamically; the binary comes from the
> same `findChromiumExecutable()` helper as `src/core/browser-http.ts`). This is
> necessary because chat runs over the DGW WebSocket with server-validated frames
> and the old HTTP GraphQL chat path is gone. Live checks on 2026-12-27 passed
> for default Thinking (`call meta` returned `pong`, and a Thinking prompt
> streamed reasoning + answer), explicit Instant (`thinking: false` returned
> `pong` with no reasoning), temporary-conversation cleanup, and account-mode
> restore. Covered by 19 offline tests in `tests/meta.test.ts`. See §0 below for
> the live automation findings; the older research sections are kept as history.

Sources (verified Oct 2026): `mir-ashiq/metaai-api` @ main (code `__version__ = "5.3.0"`, PyPI `metaai-sdk` 5.3.0, README v3.0.0 heading, CHANGELOG dated 2026-07-12), MIT license. Corroborated by `Strvm/meta-ai-api` (legacy HTTP flow), `OEvortex/Webscout` `webscout/Provider/meta.py` (same legacy flow), and https://j4eva.io/blog/meta-ai-idor (Mar 2026 bug-bounty writeup). Lines not checkable from these are marked **UNVERIFIED**.

## 0. Live browser-automation notes (2026-12-27)

All facts below were observed against a signed-in Brave session captured with
`aibridge login meta --from-chrome 9222`; no cookie or token values are recorded
here.

### 0.1 Auth / capture

- Cookie jar is scoped to `.meta.ai`. Observed names: `ecto_1_sess`
  (httpOnly session credential), `datr` (httpOnly device cookie — both are
  required by `metaHasSession`), `rd_challenge` (httpOnly), `wd`, `dpr`, and
  optionally `abra_sess`. `--from-chrome 9222` captured 5 cookies and validated
  cleanly.
- `isLoggedIn(page)` requires a `meta.ai` URL plus the signed-in composer
  `[contenteditable="true"][role="textbox"]`. `capture(page)` reads the browser
  context jar for `https://www.meta.ai/` (httpOnly included) merged with
  `document.cookie`. `validate(auth)` injects the saved jar into headless
  Chromium and waits for the composer; a signed-out landing page ("Log in")
  raises `AuthExpiredError`.
- `metaCookieParams()` maps the saved jar to `.meta.ai` Playwright cookies with
  `httpOnly` flags for `ecto_1_sess`, `datr`, `rd_challenge` and `abra_sess`.

### 0.2 Composer, modes and streaming DOM

- Home URL: `https://www.meta.ai/`; editor:
  `[contenteditable="true"][role="textbox"]`; send button:
  `button[aria-label="Send"]`. After send, the app navigates to
  `https://www.meta.ai/prompt/<uuid>`.
- Account mode button matches `button` text `Thinking` or `Instant` (account
  default observed: **Thinking**). Menu options:
  `[data-testid="composer-mode-option-think_hard"]` (Thinking) and
  `[data-testid="composer-mode-option-think_fast"]` (Instant), each exposing
  `aria-checked="true|false"`.
- **Mode persistence is page-scoped:**
  - On the home composer, switching mode POSTs `/api/graphql`
    `doc_id: "98081c3f48eddb05c71cb79d46fc337b"` with
    `{"input":{"mode":"think_hard"|"think_fast"}}` — this persists the account
    preference (and fires on the next home load, e.g. `agentType` in the chat
    bootstrap request).
  - On a `/prompt/<uuid>` page, the same menu POSTs
    `doc_id: "c32bbe999c48e64e855dc63177d5153f"` with
    `{"input":{"conversationId":"<uuid>","mode":"..."}}` — conversation-scoped
    only. Restoring the account default therefore must navigate back to `/` and
    use the home composer menu (and wait for the account-level response).
- Assistant turn: article `[data-message-item="true"][data-message-role="assistant"]`;
  inside it `[data-testid="assistant-message"]` carries
  `data-streaming-state` (`INIT` → `STREAMING` → `DONE`) and
  `data-streaming-complete="true"` when finished.
- Answer text = `.prose` innerText of non-empty prose blocks joined by `\n\n`
  (monotonic as the answer streams). Meta pre-mounts an empty, hidden `.prose`
  placeholder for the next paragraph while streaming; it must be filtered out,
  otherwise the joined snapshot carries stray `\n\n` separators and the
  overlap-aware delta logic duplicates the already-streamed prefix. Live
  Thinking text = `p.text-text-secondary.text-footnote` **outside** `.prose`
  (visible while reasoning streams; it collapses under "Show thinking" once the
  answer begins). Live reasoning blocks can be rewritten between phases, so the
  adapter folds snapshots with overlap-aware append-only deltas
  (`appendMetaDelta` / `metaSnapshotChunks`). A computed reasoning line arrives
  as normal content.
- Observed timing: `thinking: false` (Instant) returned `pong` in ~8 s with 1
  content chunk and 0 reasoning chunks. Explicit Thinking on an explanation
  prompt streamed 24 reasoning chunks (~725 chars) and 9 content chunks
  (~1,214 chars) over ~30 s; a later run on the same explanation prompt
  streamed ~1,105 reasoning chars and a clean 321-char two-paragraph answer.
  Default unset mode leaves the site's current mode untouched.
- `ChatOptions.thinking`: `false` selects Instant, `true` selects Thinking,
  `undefined` leaves the account's current mode as-is. The website does not
  expose a model picker in this automation; registry ids `llama-4`,
  `llama-4-maverick`, `llama-4-scout` are accepted as gateway aliases while the
  site chooses the underlying model.

### 0.3 Conversation cleanup and mode restore

- Sidebar entry: `li[data-testid="conversation-item"]` containing
  `a[href="/prompt/<uuid>"]`. Flow: hover the item → click
  `button[aria-label="More options"]` → click `[role="menuitem"]` with text
  `Delete` → confirm `[role="dialog"] button` with text `Delete`.
- Confirm POSTs `/api/graphql` `doc_id: "ad35bda8475e29ba4264ef0d6cc0958a"`
  with `{"input":{"id":"<uuid>"}}` (HTTP 200). The sidebar link disappears
  optimistically on confirm; **closing the browser before the response arrives
  cancels the delete** (observed leak). The adapter waits for the GraphQL
  response before closing. The server-side history list can still show the
  deleted entry for a few seconds; a fresh context after ~6 s showed it gone.
- Cleanup is best-effort in `finally`: delete the temporary conversation first,
  then if the adapter switched modes, navigate to `/`, wait for the composer and
  restore the original account mode (waiting for the persisted mutation).
  Manual fallback if cleanup is ever interrupted: delete the `...` → Delete entry
  in meta.ai history and pick Thinking back in the composer menu.
- Because each call launches headless Chromium and drives the UI, expect
  roughly 8–35 s per call (far slower than HTTP adapters) and treat selectors as
  UI-change-sensitive. Tests inject a fake transport through
  `setMetaBrowserTransport()` so the suite stays offline.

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
