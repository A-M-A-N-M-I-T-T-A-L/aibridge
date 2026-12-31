# Gemini web (gemini.google.com) — reverse-engineered spec

Primary source (**code-verified in this session against current `master` @ push
2026-10-08**, 3638★, AGPL-3.0 — **reimplement from facts, no code copy**):

- **HanaokaYuzu/Gemini-API** — files cited below: `src/gemini_webapi/constants.py`,
  `client.py` (init/session/RPCs/`_generate`), `utils/parsing.py`
  (`StreamingFrameParser`, `get_delta_by_fp_len`), `utils/get_access_token.py`,
  `utils/rotate_1psidts.py`, `types/availablemodel.py`.

Secondary (not re-verified this session): zexadev/gemini-web2api-go,
ntthanh2603/gemini-web-to-api (both Go, active 2026-10).

Login = the Google account itself — "Continue with Google" is trivially satisfied
(capture cookies from a `https://gemini.google.com` session in the user's browser).

---

## 1. Auth & cookies

- Cookies on `.google.com`: **`__Secure-1PSID`** (required) + **`__Secure-1PSIDTS`**
  (recommended; some accounts tolerate its absence). Guest sessions (no login) get
  neither a PSID nor an access token — treat as guest-only (default model, no history).
- ⚠ **Chromium DBSC (Device Bound Session Credentials)** actively shortens
  `__Secure-1PSID*` lifetime for scripted reuse — the library pins
  `curl_cffi impersonate="chrome145"` for this reason and the README tells users to
  extract cookies from **Firefox**. For aibridge: capture from the Playwright
  profile chrome is fine *while that profile is logged in*, but expect re-login
  gestures sooner than on other providers; treat DBSC as an accepted risk, not a bug.
- Token rotation (§6) keeps a live session alive without re-login, but cannot rescue
  an already-expired PSID.

## 2. Init / bootstrapping (`utils/get_access_token.py`)

`GET https://gemini.google.com/app` with the cookies and browser-like headers
(`Content-Type: application/x-www-form-urlencoded;charset=utf-8`,
`Origin/Referer https://gemini.google.com`, `X-Same-Domain: 1`). Extract from the HTML
(regex over the page's embedded JS):

| key | page constant | meaning |
|---|---|---|
| `SNlM0e` | `"SNlM0e":"…"` | `at` access token (missing for guests) |
| `cfb2h` | `"cfb2h":"…"` | build label → `bl` URL param |
| `FdrFJe` | `"FdrFJe":"…"` | `f.sid` |
| `TuX5cc` | `"TuX5cc":"…"` | language (`hl`) |
| `qKIAYe` | `"qKIAYe":"…"` | push id (default fallback `feeds/mcudyrk2a4khkz`) |

Per-request client state: `_sessionid` = fresh `uuid4().upper()` per client init;
`_reqid` = `randint(10000, 99999)`, incremented by **+100000** per request.

## 3. Chat request — StreamGenerate

### 3.1 URL

```text
POST https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate
     ?hl=<lang>&_reqid=<int>&rt=c&bl=<build_label>&f.sid=<f.sid>
```

### 3.2 Headers

```text
Content-Type: application/x-www-form-urlencoded;charset=utf-8
Origin: https://gemini.google.com
Referer: https://gemini.google.com/
X-Same-Domain: 1
x-goog-ext-73010989-jspb: [0]
x-goog-ext-73010990-jspb: [0,0,0]
x-goog-ext-525001261-jspb: <model header, §3.4>
x-goog-ext-525005358-jspb: ["<slot59-uuid>",1]
```

### 3.3 Body (form)

```
at=<SNlM0e or empty for guests>
f.req=[null,"<JSON-stringified 81-slot array>"]
```

The 81-slot inner array (`client.py _generate`; `[None] * 81`, set slots only —
`INDEX = value`):

```text
[0]  = [prompt, 0, null, file_data, null, null, 0]      # message content; file_data = upload descriptor(s)
[1]  = [language]
[2]  = chat.metadata (multi-turn) or DEFAULT_METADATA
       DEFAULT_METADATA = ["", "", "", null, null, null, null, null, null, ""]   # 10 slots
[3]  = "!<2600-char urlsafe token>"                      # deep research only
[4]  = <uuid hex>                                        # deep research only
[6]  = [1]
[7]  = 1        # STREAMING_FLAG_INDEX — streaming response
[10] = 1
[11] = 0
[17] = [[0]]
[18] = 0
[19] = gem id (Gems / custom system persona)             # GEM_FLAG_INDEX
[27] = 1
[30] = [4]
[41] = [1]
[45] = 1        # temporary chat (no history)            # TEMPORARY_CHAT_FLAG_INDEX
[49..55] = deep-research flags                           # v2
[53] = 0
[59] = <uuid uppercase>                                  # also in x-goog-ext-525005358-jspb
[61] = []
[68] = 1
[79] = model_number (int; from model header tail, default 1)
[80] = 1 (2 = extended thinking)
```

### 3.4 Model headers

`x-goog-ext-525001261-jspb` [verified-with-repo `constants.py build_model_header`]:

```text
[1,null,null,null,"<32-hex model id>",null,null,0,[4,5,6,8],null,null,<capacity_tail>, null,null,<model_number>]
```

At request time the parsed array is extended (client.py `_generate`):
`append(extended_thinking ? 2 : 1)` then `append(self._sessionid)` — i.e. the header
sent is the base array **+ [1|2] + ["<UUID upper>"]**, together with
`x-goog-ext-525005358-jspb: ["<same slot-59 uuid>",1]` and
`x-goog-ext-73010989-jspb: [0]` (+ `[0,0,0]` for 73010990 on StreamGenerate).

⚠ **Models are discovered per-account, not hardcoded.** `GET_USER_STATUS` (§7)
response `[15]` carries the models list with `[16]` tier flags and `[17]` capability
flags → `types/availablemodel.py` builds `AvailableModel`s with their own ids/tails.
The library's hardcoded enum is **deprecated** ("ids go stale"), kept only as fallback:

| deprecated name | 32-hex id | model_number | capacity_tail (basic) |
|---|---|---|---|
| gemini-pro | `9d8ca3786ebdfbea` | 3 | 1 |
| gemini-flash | `fbb127bbb056c959` | 1 | 1 |
| gemini-flash-lite | `cf41b0e0dd7d53e5` | 6 | 1 |
| gemini-*-plus / -advanced | same ids | same n | 4 (PLUS) / 2 (ADVANCED) |

For aibridge v1: run the user-status RPC at login, store discovered models
(`id → {model_number, capacity_tail}`), fall back to no header (= "let Google pick").

### 3.5 Multi-turn context

`chat.metadata` starts as `DEFAULT_METADATA`; after each turn the client saves
`m_data = part_json[1]` (`[cid, rid, …]`) as next turn's slot [2] **and**, when the
final context string arrives at `part_json[25]`, switches metadata to
`[null, null, null, null, null, null, null, null, null, context_str]` (10 slots).
`cid`/`rid`/`rcid` are tracked per candidate. Failed streams are recoverable server-side
(poll `LIST_CONVERSATION_TURNS` / `GET_CONVERSATION_TURN` RPCs — v2).

## 4. Response format (NOT SSE)

`HTTP 200`, `Content-Type: text/plain`-ish body:

1. strip the XSSI prefix `)]}'` (once, at the very start);
2. remainder = repeated **length-prefixed frames**: `<N>\n<payload>` where
   **N counts payload length + 2** — the serializer bills both CRLF units but
   the wire only carries the LF (verified live 2026-10-29: prefixes 9477/57/26
   over 9475/55/24-unit payloads, consuming the body exactly). Length unit =
   UTF-16 code units (surrogate pair = 2, `String.length` semantics). Slice the
   payload at `N-2`; our `parseGeminiFrames`/`GeminiFrameReader` do exactly that;
3. each payload is JSON array(s); with `[1]`-style framing a single frame may carry a
   list of parts — flatten.

Shape of a `StreamGenerate` part (from `client.py`):

```text
part[5][2][0][1][0]            → fatal error code (int), if present — §5
part[5] non-empty list          → queueing/permission indicator; part[5][0] == 7 = permission denied/unauthenticated
part[2] (string)                → inner JSON (the actual generation data) → part_json
part_json[1]                    → [cid, rid, …] = conversation metadata (multi-turn)
part_json[4]                    → candidates[]
  candidate[0]                  → rcid
  candidate[1][0]               → text — **cumulative full rewrite each frame**
  candidate[37][0][0]           → "thoughts" (thinking channel), also cumulative
  candidate[8][0] == 2          → candidate complete indicator
  candidate[12]                 → rich content block; fields read via get_field:
                                    field 1 = web images, 6 = progress, 7 = generated imagery,
                                    43 = citations, 55/56 = research plan, 59 = video,
                                    69 = research plan state, 86 = media.
                                    Sparse high numbered fields may sit in the array's
                                    LAST-slot dict keyed by (field# + 1) — e.g. field 86
                                    at key "87" (`get_sparse_bundle`).
  candidate[22][0]              → rich/alt content used when the text is just a
                                    `https://googleusercontent.com/card_content/<n>` placeholder
part_json[6][1][0] == "data_analysis_tool" → model is "thinking" (no candidates yet)
part_json[25] (string)          → FINAL context string for next-turn metadata
part_json[27][0][0][3]          → [seconds, nanos] timestamp
```

**Adapter note — the z.ai problem all over again**: text arrives as a FULL cumulative
rewrite per frame, plus flicker: non-final frames can end with stray marker escapes
(and a momentary `"\n```"` code-fence tail) that later frames retract. The reference
computes `text_delta = get_delta_by_fp_len(new_raw, last_sent_clean, is_final)`:

1. `get_clean_text`: strip a trailing `"\n```"` and regex `\+[`*_~].*$`
   (temporary escapes of Markdown markers near the end, e.g. a backslash glued onto
   `\`*` / `\`` during a code-block transition);
2. if `new_clean.startswith(last_sent)` → delta = the suffix;
3. else `difflib.SequenceMatcher` over a ≥1000–3000-char tail window of old vs new,
   emit everything after the last matching block.

A TS adapter should implement (1) + (2) and consider a simple common-prefix fallback
for (3); **holdback ~ the tail** is the safe option (compare zai's
`holdbackRunes = 24`).

Placeholders that mean "image/video block instead of text":
`https?://googleusercontent.com/card_content/\d+` (CARD_CONTENT_RE) and multi-segment
`/(\w+/)+\d+` artifact URLs (ARTIFACTS_RE) — remove from text, don't emit raw.
Image URLs are typically signed `googleusercontent.com` links (download directly).

## 5. Error codes (stream) & account status (from `constants.py`)

Stream error codes at `part[5][2][0][1][0]`:

| code | meaning |
|---|---|
| 1013 | temporary error (randomly raised with certain models) — retry |
| 1037 | usage limit exceeded (quota) |
| 1050 | model inconsistent with conversation history |
| 1052 | model header invalid / request structure outdated |
| 1060 | IP temporarily blocked (proxy/geo); NOT auth-expiry |

`GET_USER_STATUS` status code at `part_body[14]` (`AccountStatus`):

| code | state |
|---|---|
| 1000 | OK |
| 1014 | access temporarily unavailable |
| **1016** | **UNAUTHENTICATED** (expired cookies → AuthExpiredError path) |
| 1021 | account rejected |
| 1033 | account untrusted |
| 1040 / 1042 | TOS pending / out of date |
| 1054 / 1057 | guardian blocks |
| 1060 | location rejected (region-gated) |

HTTP-level: non-200 on StreamGenerate → fail (APIError); **429 on the init GET = IP
flagged** (TemporarilyBlockedError in the library's terms — proxy needed).

## 6. Cookie rotation (`__Secure-1PSIDTS`)

`utils/rotate_1psidts.py`: `POST https://accounts.google.com/RotateCookies`

```text
Content-Type: application/json
Origin: https://accounts.google.com
body: [000,"-0000000000000000000"]
```

response Set-Cookie carries the fresh `__Secure-1PSIDTS`. Rules learned the hard way:
the jar must contain **only** `__Secure-1PSID` + `__Secure-1PSIDTS` (other cookies →
401); call it with the browser-CFF impersonation; 401 → session effectively dead.
Library cadence: auto-refresh every 600 s (± jitter), and it **caches rotated cookies**
in ``.cached_cookies_<sha256(1PSID)[:32]>.json`` under `$GEMINI_COOKIE_PATH` / tmp/
gemini_webapi (`COOKIE_CACHE_PREFIX` in constants.py). For aibridge, rotating within
the process is fine; persist the latest 1PSIDTS back into the session store.

## 7. batchexecute RPCs (`Endpoint.BATCH_EXEC`, `GRPC` enum)

`POST https://gemini.google.com/_/BardChatUi/data/batchexecute`
`?rpcids=<id>&hl=<lang>&_reqid=<int>&rt=c&source-path=/app[&bl=…][&f.sid=…]`,
same form body (`at` + `f.req` = JSON of `[["<rpcid>","<payload-json-string>",null,
"generic"]]` per RPC via `RPCData.serialize`; `client.py` builds
`f.req = [[payload.serialize() for payload in payloads]]`, with the batch-exec model
header extended by `append(self._sessionid)`).

Response = same XSSI+frames format; parts whose `[1] == <rpcid>` carry the payload
string at `[2]`; reject code at `[5][0] == 7` = permission denied / unauthenticated.

Useful ids [verified-with-repo `constants.py GRPC`]:

```text
GET_USER_STATUS = otAQ7b      CHECK_GEMINI_QUOTA = qpEbW   CHECK_QUOTA = aPya6c
GET_USAGE_INFO  = jSf9Qc      GET_ABUSE_STATUS = GPRiHf    READ_USER_PREFERENCES = ESY5D
LIST_CONVERSATIONS = MaZiqc   LIST_CONVERSATION_TURNS = hNvQHb   GET_CONVERSATION_TURN = EqPOKe
DELETE_CONVERSATION = GzXR5e  GENERATE_HEADLINE = ukz1Fe   LIST_BOTS = CNgdBe (Gems)
DOWNLOAD_GENERATED_IMAGE = c8o8Fe
```

- `GET_USER_STATUS` payload `"[]"` → **live 2026-10-29**: status code at `[0]`
  (`1` = signed in; classic recordings carried it at `[14]`); model catalog now
  sits at `[14]` (`[["cf41b0e0dd7d53e5","Auto","Gemini 3 models",[…code-list…]]]`).
  The adapter reads `[0]` when numeric and falls back to a numeric `[14]`
  (older captures). `GET /app` without `SNlM0e` ⇒ guest ⇒ AuthExpiredError —
  same probe boundaries as status codes 1014/1016.
- Quota payloads (verified strings): flash-family
  `[[[1,11],[2,11],[6,11]]]`; pro/extended
  `[[[1,4],[6,6],[1,15]]]` (qpEbW buckets: `action_id 11 = Flash, 4 = Pro,
  15 = Flash-thinking`; response fields `[2]` usage %, `[3][0]` reset ts, `[4]` total,
  `[5]` remaining).
- `GET_USAGE_INFO` (`source-path=/usage`): tier id `[0]` (1 FREE / 2 PRO / 3 ULTRA /
  4 PLUS / 6 ULTRA), windows `[1][]` — type **1 = 5-hour**, **2 = weekly**, **3 = AI
  credits**; each has `{[0]=remaining credits, [1]=usage level (0..1), [2]=type,
  [3][0][0]=reset (seconds)}`; overage pref `[2]`.
- `GET_ABUSE_STATUS`: `[1]` present = flagged (`status_code = [1] // 1_000_000`,
  signal at `[3][1]`).

## 8. Upload (text+files)

`POST https://content-push.googleapis.com/upload` with `X-Tenant-Id: bard-storage`
(headers in `constants.py`); the returned descriptor(s) go into slot [0] `file_data`.
Multi-file = `[[file_id, filename], ...]`-style per `utils/upload_file.py` — verify
against that file when implementing v2.

## 9. TLS / risk notes for a local Node adapter

- gemini.google.com is Google-owned (no third-party bot wall on the in-app RPCs), but
  expect **TLS/browser scrutiny at the edge**: try plain undici with the captured UA
  from the user's machine first — none of the audited repos needed curl_cffi-grade
  impersonation from a residential IP.
- DBSC (§1) is the primary expiry risk, not Cloudflare.
- No PoW, no statsig analog, no Sign-in captcha observed in any audited repo.
- Rate limiting: quota buckets per model (1037) rather than IP bans; 1060 IP block is
  rare and transient.

## 10. curl (validate probe = user status)

Login capture → cookies first (browser). Then an authenticated GET that doubles as
bootstrapping:

```bash
# (1) bootstrap + harvest at/bl/f.sid:
curl -s 'https://gemini.google.com/app' \
  -H 'content-type: application/x-www-form-urlencoded;charset=utf-8' \
  -H 'origin: https://gemini.google.com' \
  -H 'referer: https://gemini.google.com/' \
  -H 'x-same-domain: 1' \
  -b '__Secure-1PSID=<...>; __Secure-1PSIDTS=<...>' \
  | grep -o '"SNlM0e":"[^"]*"'

# (2) account status via batchexecute (models list + tier):
curl -s 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=otAQ7b&hl=en&_reqid=100001&rt=c&source-path=/app&bl=<bl>&f.sid=<f.sid>' \
  -X POST \
  -H 'content-type: application/x-www-form-urlencoded;charset=utf-8' \
  -H 'origin: https://gemini.google.com' -H 'referer: https://gemini.google.com/' \
  -H 'x-same-domain: 1' \
  -b '__Secure-1PSID=<...>; __Secure-1PSIDTS=<...>' \
  --data-urlencode 'at=<SNlM0e>' \
  --data-urlencode 'f.req=[[["otAQ7b","[\"[]\"]",null,"generic"]]]'
```

Chat (StreamGenerate) body template:

```bash
curl -s '<GENERATE URL as §3.1>' \
  -X POST \
  -H 'content-type: application/x-www-form-urlencoded;charset=utf-8' \
  -H 'origin: https://gemini.google.com' -H 'referer: https://gemini.google.com/' \
  -H 'x-same-domain: 1' \
  -H 'x-goog-ext-525001261-jspb: [1,null,null,null,"9d8ca3786ebdfbea",null,null,0,[4,5,6,8],null,null,1,null,null,3,1,"<SESSION_UUID>"]' \
  -H 'x-goog-ext-73010989-jspb: [0]' \
  -H 'x-goog-ext-73010990-jspb: [0,0,0]' \
  -H 'x-goog-ext-525005358-jspb: ["<SLOT59_UUID>",1]' \
  -b '__Secure-1PSID=<...>; __Secure-1PSIDTS=<...>' \
  --data-urlencode 'at=<SNlM0e>' \
  --data-urlencode 'f.req=[null,"[null,null,<…81 slots as §3.3…>]"]'
```

## 11. aibridge adapter strategy + feasibility

- **Login**: browser → gemini.google.com with the Google account. Google auto-SSO is
  the natural path (login IS a Google session).
- **isLoggedIn**: user-status RPC (1000 == ok) — cheap, not the chat endpoint.
- **capture**: cookies `__Secure-1PSID`, `__Secure-1PSIDTS` + init GET to obtain
  `SNlM0e` / `bl` / `f.sid` / `hl` / push id; store discovered model registry.
- **validate()**: `ROTATE_COOKIES` preflight or direct user-status RPC (401/1016 →
  AuthExpiredError; 1060 → location → clear error).
- **chat()**: StreamGenerate per §3, parse per §4, emit deltas per §4's diff
  algorithm (§4, step list), metadata roll per §3.5. Per-turn request like deepseek/zai (metadata persisted in
  the adapter's conversation state) — task-scoped conversations ("temporary chat")
  map to slot [45]=1.
- **Feasibility: moderate.** Protocol is heavy but fully specified; text needs the
  cumulative-delta machinery (holdback); cookies drift under DBSC. No streaming SSE
  — one big chunked HTTP body.

## Capture checklist

- [ ] Cookies `__Secure-1PSID` + `__Secure-1PSIDTS` (from `.google.com`, capture while
      logged in; a Chrome profile that is not DBSC-protected is better if available
      — Firefox jar otherwise).
- [ ] `SNlM0e` access token (from initial `/app` page; refetch on next boot).
- [ ] `bl` (cfb2h build label), `f.sid` (FdrFJe), `hl` (TuX5cc), push id (qKIAYe).
- [ ] UA of the capture browser.
- [ ] Models discovered via `otAQ7b` (don't ship hardcoded ids without fallback).
- [ ] `__Secure-1PSIDTS` rotation kept in-band (store latest value back).
- [ ] Probe (anonymous-safe): `GET /app` alone doesn't prove auth — use the
      `batchexecute` GET_USER_STATUS probe instead (status 1000 = live).

## 12. Live `otAQ7b` model catalog (2026-12-31, `boq_gemini-web-uiserver_20261218.13_p0`)

Captured read-only via `batchexecute` `otAQ7b` on the signed-in Brave session (`payload[0] = 1`, `payload[15]` = model list, `payload[24]` = `neon_launch_pro_frontend_helium_policy`):

| name | 32-hex id | `model_number` (`[17]`) | `capacity_tail` (`[4]`) | thinking levels (`arr[80]` / header `[15]`) |
|---|---|---|---|---|
| `gemini-auto` (Auto — Adapts to your needs) | `8c46e95b1a07cecc` | `6` | `2` | none |
| `gemini-helium` (Helium / `Helium4p0` — Everyday help) | `56fdd199312815e2` | `1` | `2` | `1` (Low), `4` (Medium), `2` (High) |
| `gemini-neon` (Neon — Deeper analysis) | `e6fa609c3fa255c0` | `3` | `2` | `1` (Low), `4` (Medium), `2` (High) |
| Carbon (Code & complex work) | *(locked on account; not returned by `otAQ7b`)* | — | — | — |
