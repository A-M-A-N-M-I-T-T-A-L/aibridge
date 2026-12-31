# Grok (grok.com web app) — reverse-engineered spec

Primary sources, both **code-verified in this session against current `main`/`master`**:

- **chenyme/grok2api** (Go, pushed 2026-10-22, 7856★) — the industrialized Go backend.
  Files under `backend/internal/infra/provider/web/`: `gateway.go` (mgw WSS client),
  `chat.go` (stream parse), `catalog.go` (models + tiers), `statsig.go` (x-statsig-id
  signer), `headers.go` (header sets), `quota.go` (rate-limits + weekly billing),
  `account_settings.go` (TOS/birth-date/NSFW), `sso_build.go` (SSO→Build OAuth).
- **anojndr/grok.com-to-openai** (Python, pushed 2026-10-01) — `statsig.py`
  (pure-Python x-statsig-id generator, self-described "byte-exact verified against
  grok's JS"), `grok_gateway.py`, `accounts.py`, `session_store.py`, `uploads.py`,
  `tests/test_images.py`.

License note: chenyme is GPL-family (reimplement from facts, no code copy),
anojndr is a small personal repo (same rule: facts only).

Caveat on shape: **Oct-2026 grok.com chat runs over the `mgw` WebSocket gateway**, not
the 2025-era REST SSE stream. The REST endpoint `/rest/app-chat/conversations/new`
still exists and its response shapes are shared with WSS frames (chenyme parses both
with the same `parseUpstreamFrame`), but neither repo drives chat over REST anymore.
This doc leads with the WSS transport.

---

## 1. Identity, login options ("Continue with Google"? YES)

- Web host: `https://grok.com` (Next.js app). Accounts live on `https://accounts.x.ai`.
- The sign-in page (`https://accounts.x.ai/sign-in`) offers: **Continue with Google,
  Continue with X, Apple, GitHub, and email** [verified: sign-in page probe, 2026-10-27].
  ⇒ **Google auto-SSO from the user's Chrome profile is viable**, same pattern as qwen
  (login is a browser gesture, no credentials in code).
- The web session itself is a **SSO cookie**: `sso=<long opaque token>` (+ a companion
  `sso-rw` cookie). Long-lived; no refresh endpoint in the web repos.
- chenyme also implements an SSO→**Grok Build** conversion (`sso_build.go`, client_id
  `b1a00492-073a-47ea-816f-4c329264a828`, device flow at `https://auth.x.ai/oauth2/*`)
  — that is the OAuth/CLI channel, **out of scope for aibridge**; documented because
  the consent step now embeds a one-time `consent_token` ES256 JWT and (observed
  2026-10-20) a Castle browser check, i.e. xAI is actively hardening non-browser auth.
- Legacy anonymous path (no login): mem0ai/grok3-api style cookies `x-anonuserid`,
  `x-challenge`, `x-signature` — **not verified in current repos**, skip for v1.

## 2. Auth data to capture (browser, Playwright)

From the grok.com jar after a logged-in visit:

- `sso` — the token (required). chenyme stores it as `EncryptedAccessToken`, and
  `normalizeSSOToken()` accepts a raw token or a full `sso=...; sso-rw=...` paste.
- `cf_clearance` (and any other Cloudflare cookies) — Cloudflare clearance **bound to
  IP + User-Agent consistency**; chenyme refreshes it with FlareSolverr. For
  aibridge the clearance must be carried from the user's real browser session.
- `x-userid` is **not** a jar cookie in the Oct-2026 flow — chenyme appends it to the
  WSS `Cookie` header and to the WS URL query (`?uid=`). Resolve it once (see §3) and
  store it as identity alongside the token.
- The browser User-Agent used during capture (see §11 risk note).

## 3. Validate probe (NOT the chat endpoint)

`GET https://grok.com/api/auth/session` — NextAuth session endpoint [verified-with-repo:
chenyme `sessionidentity/` + `account_identity.go`; used by both repos], roughly:

```json
{
  "status": "authenticated",
  "session": { "userId": "...", "email": "...", "organizationId": "..." },
  "user":   { "id": "...", "userId": "...", "sub": "...", "email": "...", "teamId": null }
}
```

- `status: "unauthenticated"` → session gone (AuthExpiredError semantics).
- `status: "blocked"` → account-level block (ProviderRequestError, not relogin).
- `user.userId|user.sub` → the `uid` needed to build the WS URL if not captured.
- No `x-statsig-id` needed for this endpoint. Cheap GET; safe to poll.

## 4. Chat transport — mgw WebSocket gateway (primary, Oct 2026)

### 4.1 Endpoint + handshake

```text
wss://grok.com/ws/mgw/?uid=<user-uuid>
```

(`gatewayEndpoint` in `gateway.go`: scheme https→wss, path `/ws/mgw/`, query `uid`;
20 s handshake timeout, 16 MiB read limit, 25 s heartbeat.)

Handshake headers (chenyme `gatewayHeaders`; **no `x-statsig-id` on WSS** — the signer
is only applied to REST requests):

```text
Origin: https://grok.com
User-Agent: <browser UA from capture>
Accept-Language: en-US,en;q=0.9      (chenyme sends zh-CN…; any plausible value)
Cache-Control: no-cache
Pragma: no-cache
Cookie: sso=<token>; <cf_clearance etc>; x-userid=<userID>
```

### 4.2 Protocol sequence (outbound)

1. `session.create`:
   ```json
   {"event":{"type":"session.create","event_id":"evt_init_<uuid>",
     "session":{"model":"fast","x_grok":{...see 4.3...}}}}
   ```
   Multi-turn resume (advanced): add a top-level `"session_id":"<conversation id>"`.
2. Server replies `session.created` (top-level envelope carries `session_id`; echoes
   `event.client_event_id`) **and** `conversation.attached` (`event.conversation.id`).
   chenyme waits for both, matches them against its current session id (mismatch =
   fatal), and only then sends the turn.
3. Turn:
   ```json
   {"session_id":"<sid>","event":{"type":"conversation.item.create",
     "event_id":"evt_msg_<unixmilli>",
     "item":{"type":"message","role":"user",
       "x_grok":{"client_message_id":"<uuid>","input_chunks":
         [{"text":{"text":"<prompt>"}}]}}}}
   {"session_id":"<sid>","event":{"type":"response.create",
     "event_id":"evt_resp_<unixmilli>"}}
   ```
   With history: `event.parent_response_id = <prior response id>`. Attachments: each
   upload produces a `file_id` (see checklist); it must appear as an input chunk
   `{"mention":{"target":{"file_mention":{"file_id":"..."}}}}` **and** be listed in
   `"file_attachment_ids":["<id>"]` on both the item and the event.
4. Heartbeat every 25 s: `{"event":{"type":"ping","event_id":"evt_hb_<unixmilli>"}}`
   (write deadline 15 s; a failed heartbeat closes the socket).
5. Terminate on `response.done` or `error` (§5). A `session.ended` before completion =
   abnormal → error out.

### 4.3 `session.x_grok` blob (as sent by chenyme, `gatewaySession()`)

```json
{
  "protocol_capabilities": ["conversation_attached", "custom_methods_v1"],
  "use_chunk": true,
  "enable_side_by_side": true, "force_side_by_side": false,
  "enable_image_generation": true, "image_generation_count": 2,
  "disable_text_follow_ups": false, "disable_artifact": true, "force_concise": false,
  "keep_context": false, "is_temporary": true, "disable_memory": true
}
```

For a **resume**, `keep_context/is_temporary/disable_memory` are replaced by
`conversation_id: <cid>, load_existing: true, needs_history: false`.

`session.model` values (chenyme `Mode`; tier-gated, §8):
`"fast"` (Basic+), `"auto"` (Super+), `"expert"` (Super+), `"heavy"` (Heavy).

## 5. Gateway events → chunks (inbound)

Every frame is a JSON object; chenyme (`parseGatewayEvent`) keys on `event.type`:

| event.type | payload | adapter mapping |
|---|---|---|
| `response.chunk` | `chunk.text.{text, channel}`; also `chunk.tool_usage_card`, `chunk.tool_result`, `chunk.render_citation` | main text/reasoning stream; channel rules below |
| `response.output_text.delta` | `event.delta` | same as channel `CHANNEL_ASSISTANT_RESPONSE` (it duplicates response.chunk text) |
| `response.output_text.done` | `event.text` | fallback: only use if nothing streamed yet |
| `response.done` | `event.response.{id, status, usage}` | parent_response_id = `response.id`; `status != "completed"` → error; `usage` → token counts |
| `response.search.result` | `event.result.{url, title}` | citations/sources chunk |
| `response.grok.output` | `event.output.{stream_error, card_attachment, tool_usage_card}` | `stream_error` → error; `card_attachment` (with `image_chunk`) → image |
| `error` | `event.error.{code, message}` | see §10 |
| `session.ended` | — | fatal if seen before completion |

Channel classification (`appendGatewayDelta`: uppercase + **substring** match — don't
equality-match, sentinel names vary):

- contains `REASONING` or `ANALYSIS` → reasoning chunk.
- `""` or `CHANNEL_ASSISTANT_RESPONSE` → visible text.
- anything else (`NOTETAKER`, `NOTETAKER_HEADER`, …) → UI chrome, **skip**.

Images (rules shared with REST parsing in `chat.go`):

- `cardAttachment(s)` / `card_attachment` → `{jsonData|image_chunk:{imageUrl, progress, moderated}}`.
  Emit when `progress >= 100` and not `moderated`; resolve relative paths to absolute
  (final CDN URL on `https://assets.grok.com/users/...` [verified-with-repo
  anojndr `tests/test_images.py`]). Mid-progress the value can be a `data:` URI —
  don't emit it.
- `streamingImageGenerationResponse.{imageUrl|url, isFinal|progress, moderated}`.
- Legacy inline markup still occasionally appears inside text tokens:
  `<grok:render card_id="…" card_type="…" type="…">…</grok:render>` — strip it.
  On mgw, search results/citations arrive as dedicated `tool_usage_card` /
  `render_citation` / `tool_result` chunk fields instead of render tokens;
  `render_citation` carries `{url, title}` → emit as `[[N]](url)` citation marker.
- `xai:tool_name` XML inside a `tool_usage_card` `token` is the internal tool
  protocol, **not** model reasoning — don't emit.

## 6. Legacy REST transport (reference)

`POST https://grok.com/rest/app-chat/conversations/new` (per-client body with fields
like `temporary, modelName, fileAttachmentIds, disableSearch, enableImageGeneration,
forceConcise, customInstructions…` — only the `x-statsig-id` + `cf_clearance`
requirement is load-bearing today). Stream = sequence of JSON objects
(`data: {...}` lines), each one of:

- `{"result":{"conversation":{"conversationId":"<cid>"}}}` — attach; then
- `{"result":{"response":{"token":"…","isThinking":bool,
   "messageTag":"final|tool_usage_card|…","userResponse":{"responseId":"…"},
   "modelResponse":{…,"streamErrors":[…]},
   "webSearchResults"|"xSearchResults"|"xposts":[…],
   "streamingImageGenerationResponse":{…}}}}`; or
- `{"error":{code, message}}`.

`isThinking:true` → reasoning; `messageTag:"tool_usage_card"` → internal tool XML.
`modelResponse.message` can arrive as one **cumulative envelope** — chenyme
(`mergeModelResponseText`) appends only the suffix after the accumulated prefix, and
keeps the already-streamed text if the final envelope disagrees (no rollback).
**Neither audited repo uses REST for chat now**; treat as fallback only, and expect to
maintain `x-statsig-id` (§7) if you go there.

## 7. x-statsig-id (REST-only header) — pure-Python algorithm

From anojndr `statsig.py` (docstring claims byte-exact verification vs grok's JS;
chenyme validates the output as `len(base64decoded) == 70` in `statsig.go`):

```text
number = (floor(now_unix) - 1682924400) & 0xffffffff      # STATSIG_EPOCH = 0x644f6370
input  = METHOD + "!" + PATH + "!" + number + "obfiowerehiring" + HEX
sha    = SHA-256(input)                                    # utf-8
tail   = uint32LE(number) ++ sha[0:16] ++ [0x03]           # 21 bytes
out    = 70 bytes:
   out[0]      = key (random byte)
   out[1..48]  = seed[i]   ^ key                        # seed = 48 bytes from base64
   out[49..69] = tail[i]   ^ key
header value = base64 RawStdEncoding(out)                # no '=' padding
```

Inputs that refresh together (pair TTL 1800 s in anojndr; chenyme caches per
`(method, path)` for 1 h):

- `seed` = base64 in `<meta name="grok-site-verification" content="<base64 seed>">` on
  grok.com HTML. **The meta name may use Unicode dashes** (U+2010–U+2015); normalize
  them to `-` before matching (`normalizeStatsigMetaName`). chenyme fetches
  `GET https://grok.com/index` first and falls back to `GET /` only on a meta-less 404
  (branded-404 trick).
- `HEX` = SVG-animation fingerprint of the `"curves":[…]` array embedded (RSC-escaped)
  in the same page: pick `curves[seed[5] % len(curves)]`, rebuild its SVG path
  (`curves_to_path`), select segment `seed[5] % len(segments)`, blend the 6 color-stop
  channels through a cubic bezier at `progress` from seed bytes 22–24, quantize each
  value to 2 decimals in JS-exact hex notation (port `js_num_to_hex`, `js_round`,
  `cubic_bezier_y` from `statsig.py`), strip `[.-]`.
- `PATH` = pathname only (`/rest/rate-limits`); `METHOD` = uppercase verb.

chenyme can delegate signing to `POST https://grok.wodf.de/sign` with
`{"method","path","environment":{"metaContent"}}` → `{"x-statsig-id"}` — a **third-party
signer, don't depend on it**; replicate locally from `statsig.py`.

## 8. Rate limits & tiers

Probe (needs statsig + cf cookies): `POST https://grok.com/rest/rate-limits` body
`{"modelName": "auto"|"fast"|"expert"|"heavy"}` →

```json
{"windowSizeSeconds": 7200, "remainingQueries": 6, "totalQueries": 7}
```

(7200 s is chenyme's fallback if `windowSizeSeconds` is missing; `totalQueries <= 0`
= unusable response.)

Tier fingerprinting from `inferWebTierFromQuota` [verified-with-repo]:

| tier | auto `totalQueries` | fast `totalQueries` |
|---|---|---|
| Basic (free) | 7 **or 20** | 30 |
| Super | 50 | 140 |
| Heavy | 150 | 400 |

Paid accounts additionally share a **weekly pool**: gRPC-web
`POST https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig` (raw body
`00 00 00 00 00`, `content-type: application/grpc-web+proto`, `x-grpc-web: 1`,
`x-user-agent: connect-es/2.1.1`; protobuf response: field 1 = float32 usage-percent,
fields 4/5 = period timestamps, field 7 = per-product breakdown — `quota.go`).
Imagine/media quota: `POST /rest/media/imagine/quota_info` with body `{}` → per-product
`{available, remainingQueries, windowSizeSeconds, nextAvailableAt}` under keys
`image|imagePro|imageEdit|video|video720p`.

Models for the registry (chenyme `catalog.go`; **web-tier** catalog — Build/console
models are a different product): `grok-chat-fast` (Basic), `grok-chat-auto` (Super),
`grok-chat-expert` (Super), `grok-chat-heavy` (Heavy). Imagine image/video models share
the WSS protocol (`grok-imagine*`) — v2 territory.

## 9. Account setup endpoints (fresh accounts / age gate)

`account_settings.go` [verified-with-repo]:

- TOS — both of these, gRPC first:
  `POST https://accounts.x.ai/auth_mgmt.AuthManagement/SetTosAcceptedVersion`
  body `00 00 00 00 00 02 10 01` (grpc-web frame + `0x10 0x01`), headers
  `content-type: application/grpc-web+proto`, `x-grpc-web: 1`,
  `x-user-agent: connect-es/2.1.1`, cookie **without** CF cookies,
  Origin `https://accounts.x.ai`, Referer `https://accounts.x.ai/accept-tos`;
  then REST `POST https://grok.com/rest/auth/set-tos-accepted` `{"tosVersion":N}`
  (statsig + Chromium client hints).
- Birth date: `POST https://grok.com/rest/auth/set-birth-date`
  `{"birthDate":"2026-01-02T16:00:00.000Z"}` (statsig). **429 with body marker
  `[WKE=account:birth-date-change-limit-reached]` = birth date already set** (locked).
  A fresh account that hasn't onboarded in the browser may need this before chat.
- NSFW opt-in (content preference; v2 only): gRPC-web
  `POST https://grok.com/auth_mgmt.AuthManagement/UpdateUserFeatureControls`
  with the raw protobuf
  `00 00 00 00 20 0a 02 10 01 12 1a 0a 18 "always_show_nsfw_content"`.
  gRPC responses are validated by scanning frames for a non-zero `grpc-status`.

## 10. Error & anti-bot matrix

| signal | meaning | handling |
|---|---|---|
| HTTP 403 with error **code 7** (or message contains `anti-bot`) | Cloudflare/anti-bot rejection: statsig or clearance invalid | invalidate signed header + clearance; retry once with fresh pair; keep IP+UA consistent (chenyme `errWebAntiBot`) |
| HTTP 403 without code 7, body matches account-block signature | account banned/flagged | treat as definitive; don't retry (`IsDefinitiveAccountBlockBody` checked **before** the 403 retry path in `chat.go`) |
| stream error message contains `usage limit` / `usage quota` | tier quota exhausted | surfaced as distinct error; check `/rest/rate-limits` |
| `modelResponse.streamErrors[]` strings | mid-stream failures | chenyme treats them as terminal |
| WSS handshake 403 / non-101 | clearance or Cookie rejected | surface status; invalidate clearance; retry |
| `response.done` with `status != "completed"` | generation aborted | error |

chenyme runs egress through `bogdanfinn/fhttp` + `tlsclient` (Chrome impersonation) and
FlareSolverr for clearance — **server-side farmers need this because they sit on
datacenter IPs**. A local user machine reusing the browser's own IP + UA + clearance has
materially better odds (same situation as longcat, which passes with plain fetch).

## 11. TLS / bot-protection risk for a local Node adapter

- grok.com is behind Cloudflare with JS challenge + `cf_clearance`. Plain node fetch
  with the captured cookies works **only while** the clearance matches the current IP
  and (nominally) UA. Capture the UA string together with the cookies.
- WSS handshake goes through the same edge — the captured `cf_clearance` must be sent.
- `x-statsig-id` is only needed for REST endpoints; chat-over-WSS needs it **not**.
- Node side: WSS client required. Recommend adding `ws` (or global `WebSocket` on
  Node ≥ 22; project floor is 20.10 — so prefer the `ws` dep). Send cookies via the
  `headers` option.

## 12. curl examples

Validate probe (no statsig):

```bash
curl -s 'https://grok.com/api/auth/session' \
  -H 'user-agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36' \
  -H 'accept: */*' \
  -b 'sso=<SSO_TOKEN>; cf_clearance=<CLEARANCE>'
```

Rate-limits (curl_cffi/Chrome impersonation strongly recommended; token path
`/rest/rate-limits`):

```bash
curl -s 'https://grok.com/rest/rate-limits' \
  -X POST \
  --compressed \
  -H 'content-type: application/json' \
  -H 'origin: https://grok.com' -H 'referer: https://grok.com/' \
  -H 'priority: u=1, i' -H 'sec-fetch-dest: empty' -H 'sec-fetch-mode: cors' -H 'sec-fetch-site: same-origin' \
  -H 'user-agent: <same UA as capture>' \
  -H "x-statsig-id: <see §7>" \
  -H "x-xai-request-id: <uuid v4>" \
  -b 'sso=<SSO_TOKEN>; cf_clearance=<CLEARANCE>; x-userid=<uid>' \
  --data '{"modelName":"auto"}'
```

(Plain curl will typically 403 on the second one unless coming from the IP that holds a
fresh `cf_clearance`.)

## 13. aibridge adapter strategy

- `isLoggedIn` = `GET /api/auth/session` status check + uid presence.
- `capture` = jar pull (`sso`, cf cookies), UA, uid.
- `validate()` = the same session probe (cheap, not chat).
- `chat()` = WSS client (`ws`) → §4 sequence → chunk pump (§5). Reasoning channels,
  `render_citation` → citations, `response.search.result` → citations too, images v2.
- Free-tier quota feedback: if a chat stream errors with usage-limit, raise the quota
  error; optionally probe `/rest/rate-limits` for `remainingQueries`.
- Multi-turn: treat each gateway session as one turn unless the caller wants history —
  aibridge's pattern (like zai) is one fresh session per logical conversation and the
  full history folded into a single prompt conv is possible via
  `session_id` + `parent_response_id`; v1: fresh session per request (stateless), like
  the deepseek adapter.

## Capture checklist

- [ ] Logged-in grok.com jar: `sso` (required), `sso-rw`, all `cf*` Cloudflare cookies
      (essential: `cf_clearance`).
- [ ] Page UA string at capture time (must match the jar's clearance UA).
- [ ] `uid` (user uuid): from `/api/auth/session` (`user.userId`/`user.sub`) or jar.
- [ ] If seed capture needed for REST: `GET /index` page HTML →
      `grok-site-verification` meta (mind Unicode dashes) + the escaped `"curves":[…]`
      blob from the same page (pair TTL ≈ 30 min).
- [ ] Account state: TOS accepted + birth date set (fresh accounts: §9 or one manual
      browser visit to grok.com).
- [ ] Tier: run `/rest/rate-limits` `{"modelName":"auto"}` → "auto" allowed + total =
      tier class (7|20 Basic, 50 Super, 150 Heavy); Basic accounts: model `fast` only
      really rides its own window.
- [ ] Probe (anonymous-safe): the session GET only. No DB writes; no chat attempts.

## Native multi-turn reuse (live-verified 2026-12-31)

- Turn 1: `session.x_grok` uses `keep_context: true, is_temporary: false, disable_memory: true`; capture `event.conversation.id` from `conversation.attached` and `event.response.id` from `response.done`.
- Turn 2: send top-level `session_id: <convId>` on `session.create` with `x_grok` replacing those three flags with `conversation_id: <convId>, load_existing: true, needs_history: false`; attach `event.parent_response_id: <priorRespId>` on `conversation.item.create` with only the latest user turn.
- **Reconnect replay gotcha:** mgw replays the previous turn's `response.chunk`s and `response.done` (with the old response id) immediately after `conversation.attached` (`mode: "reconnected"`). Adapters must ignore stream/done events until `response.created` arrives with a new response id.
