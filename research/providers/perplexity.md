# Perplexity web (www.perplexity.ai) — reverse-engineered spec

> **Implementation status (2026-12-26):** adapter built in
> `src/providers/perplexity.ts` from this spec with 26 offline tests
> (`tests/perplexity.test.ts`), including answer-source pinning, JSON-Patch
> workflow diffs, citations and Cloudflare browser-context fallback. Live
> verification is pending: the test Brave profile is signed out of
> perplexity.ai (`/api/auth/session` returns `{}`). Sign in, then
> `aibridge login perplexity --from-chrome 9222`.

Primary sources (**all code-verified in this session, 2026-10-30**):

- **pingo-industries/perplexity-web-api** — Rust, commit `d0011a6c` (2026-03-15,
  newest of the two Rust crates). Files: `crates/perplexity-web-client/src/`
  `client.rs` (ask + upload), `request.rs` (AskPayload/AskParams — the canonical
  field list), `model.rs` (model catalogue), `session.rs` (cookie jar + warmup),
  `sse.rs` (framing), `parse.rs` (event parsing), `config.rs` (endpoints),
  `auth.rs` (cookie names).
- **jamie950315/pplx-proxy** — Python/FastAPI, commit `5e40b654` (2026-09-09).
  `server.py` lines 338–845 = the reference implementation of the ask call and
  the SSE block consumer. Its `AGENTS.md` carries the hard-won field semantics
  (`search_focus`, model substitution, session continuity).
- **henrique-coder/perplexity-webui-scraper** — Python library, `_static/models.json`
  = 99-entry live model catalogue. Files: `_internal/constants.py` (every URL,
  header, cookie name), `core/payload.py` (**`read_write_token`** lives here),
  `core/parser.py` (schematized `workflow_block`/`diff_block`/JSON-Patch format),
  `core/conversation.py` (thread state), `core/account.py` (tier model),
  `http/client.py` (TLS + `/search/new` warmup), `tests/` (SSE fixtures).

Secondary: **mishamyrt/perplexity-web-api-mcp** (Rust, `upload.rs` = the only
source of the `x-perplexity-*` header block; its `auth.rs` carries a **known
bug** — it uses `next-auth.session-token`, see §1.1) and
**tkgo11/LLMCookieBridge** (`providers/perplexity.py` — the thinnest working
adapter).

**One-sentence verdict.** This is the *cleanest* OpenAI-compatible surface in the
project: one JSON POST to `/rest/sse/perplexity_ask`, a well-defined SSE schema,
session-cookie auth that needs no PoW and no WebSocket — the only real obstacle
is a **Cloudflare TLS-fingerprint wall** (curl_cffi `impersonate` or an
equivalent is mandatory) plus **two Cloudflare-gated endpoints** (quota and
document-attachment processing) that no HTTP client can pass without a real
browser. Feasibility: **easy** for text chat, **hard** only for documents/quota.

---

## 1. Auth & cookies

### 1.1 Cookie names

| name | status |
|---|---|
| `__Secure-next-auth.session-token` | **REQUIRED** — the session token |
| `next-auth.csrf-token` | sent by both Rust repos alongside the session token |
| `__cf_bm` / `cf_clearance` | **not handled by any repo for chat** — see §10 |

The name is consistent across the scraper's `SESSION_COOKIE_NAME`,
pplx-proxy's `load_cookies()`, and both Rust `auth.rs`.

⚠ **pplx-proxy is explicit that the cookie name is a functional, not cosmetic,
matter** — its AGENTS.md "How to Verify" step 0: *"Check cookie name is
`__Secure-next-auth.session-token` (NOT `next-auth.session-token`). Wrong name =
free-tier turbo for ALL models."* A missing/renamed cookie does not fail: it
silently degrades every request to the free `turbo` model.

### 1.2 How the cookie is acquired

Three source-verified paths:

1. **Browser export** (the websession path). The primary repo's README: export
   cookies from `perplexity.com` (cookie-export extension) and copy
   `__Secure-next-auth.session-token` + `next-auth.csrf-token`. pplx-proxy's
   README says the same via F12 → Application → Cookies.
2. **Config injection**: pplx-proxy's `_configured_cookies()` accepts either a
   bare token string (`{"__Secure-next-auth.session-token": PPLX_COOKIE}`) or a
   JSON dict of the full jar.
3. **Email OTP flow** (scraper `cli/commands/get_session_token.py`) — the only
   programmatic login in any repo:

   ```text
   GET  https://www.perplexity.ai/                                  # bootstrap cookies
   GET  https://www.perplexity.ai/api/auth/csrf                    # → {"csrfToken": "<...>"}
   POST https://www.perplexity.ai/api/auth/signin/email
        ?version=2.18&source=default
        {"email": "...", "csrfToken": "<csrf>", "useNumericOtp": "true",
         "json": "true", "callbackUrl": "https://www.perplexity.ai/?login-source=floatingSignup"}
   POST https://www.perplexity.ai/api/auth/otp-redirect-link
        {"email": "...", "otp": "<code>", "redirectUrl": "...?login-source=floatingSignup",
         "emailLoginMethod": "web-otp"}
   # → redirect URL; following it sets __Secure-next-auth.session-token
   POST https://www.perplexity.ai/api/auth/totp/challenge-verify     # 2FA accounts only
   ```

   Cookie flags used when injecting: `secure=True`; the FlareSolverr quota call
   adds `httpOnly: true`, `domain: .perplexity.ai`, `path: /`.

### 1.3 Google login — **NOT FOUND in any reference repo**

No repo references `/api/auth/callback/google` or any OIDC callback. The scraper
implements email-OTP as *the* programmatic login, and the other three assume a
browser-captured cookie. [UNVERIFIED] that a Google exchange endpoint exists on
perplexity.ai; do not design the adapter around it — use a Playwright login on
`perplexity.ai` (which will happily use Google) and capture the resulting cookie
jar, exactly as the browser-export path above.

### 1.4 Tokenless / anonymous mode — **does not exist**

Every reference repo requires the session cookie:

- scraper `Perplexity.__init__` raises `ValueError("session_token cannot be empty")`
  when the token is blank.
- pplx-proxy `PerplexityClient.init()` treats a `/api/auth/session` response
  without a truthy `user` as fatal: `"Perplexity session is not authenticated"`.
- Both Rust repos only *warm up* the session; the MCP crate's
  `FileUploadRequiresAuth` is the one capability gated on cookies, but the
  documented behavior without cookies is a free-tier answer, not an anonymous
  session.

⇒ **`anonymous: true` is wrong for this provider.** Treat perplexity as
login-gated.

The nearest thing to "unauthenticated" is *free-tier*: a valid free account
(`subscription_tier = "free"`) gets only `turbo`/`auto`, no file attachments
(`ensure_file_access` raises `FileAccessError` for `free` + files), and in-stream
`FREE_TIER_RATE_LIMITED` on heavy use.

---

## 2. User id discovery

`GET https://www.perplexity.ai/api/auth/session` — with the session cookie and
the default header set (§3.2). This is *also* the universal validate/probe
endpoint in every repo.

Response shape [verified-with-repo `core/account.py` `AccountSession` /
`AccountUser`; both `extra="allow"` so unlisted fields survive]:

```json
{
  "user": {
    "id": "d3b0a1c2-...",
    "email": "user@example.com",
    "name": "...",
    "image": "https://...",
    "username": "...",
    "org_role": "...",
    "org_uuid": "...",
    "payment_tier": "...",
    "subscription_source": "...",
    "subscription_status": "...",
    "subscription_tier": "..."
  },
  "expires": "2026-...",
  "preventUsernameRedirect": false
}
```

- **The `user.id` is the user id.** No repo derives a separate id; pplx's ask
  payload sends a *fresh* `user_nextauth_id: str(uuid4())` per request
  (pplx-proxy line 623) — i.e. the server-assigned user id is **not** echoed on
  chat. Use `user.id` for session identity/dedup in `sessions.json`.
- `user == null` (or absent) ⇒ anonymous/expired cookie.

### 2.1 Tier normalization (`normalize_account_tier`)

| tier → result |
|---|
| `subscription_tier == "max"` or `payment_tier == "max"` | `max` |
| `subscription_tier == "pro"` | `pro` |
| `subscription_status ∈ {active, trialing}` **and** `payment_tier` non-empty and not starting `free` | `pro` |
| `subscription_tier == "free"`, or `payment_tier` starts with `free`, or status/source `"none"` | `free` |
| otherwise | `unknown` |

Tier drives which models are legal (§4). Reimplement verbatim — it's the only
entitlement gate that runs locally.

### 2.2 `/rest/user/settings` (fallback + counters)

`GET /rest/user/settings` [verified-with-repo `AccountSettings`]:

```json
{
  "subscription_tier": "...", "subscription_status": "...", "subscription_source": "...",
  "stripe_status": "...", "revenuecat_status": "...", "revenuecat_source": "...",
  "default_model": "...",
  "query_count": 0, "query_count_copilot": 0, "query_count_mobile": 0,
  "is_verified": false
}
```

The scraper only calls it when `/api/auth/session` yields `account_tier ==
"unknown"`. pplx-proxy does not use it.

---

## 3. The ask endpoint

### 3.1 URL, method, framing

```text
POST https://www.perplexity.ai/rest/sse/perplexity_ask
Content-Type: application/json
```

**No query string** on the ask. (Contrast the upload endpoint, which does take
`?version=2.18&source=default`.) Response is `text/event-stream`.

### 3.2 Headers

The scraper's `DEFAULT_HEADERS` (`_internal/constants.py`) is the authoritative
set — it is applied to every authenticated request:

```text
Accept: text/event-stream, application/json
Accept-Language: en-US,en;q=0.9
Cache-Control: no-cache
Content-Type: application/json
Pragma: no-cache
Referer: https://www.perplexity.ai/
Origin: https://www.perplexity.ai
```

Plus the TLS-impersonated transport (§8) and the cookie jar (§1).

⚠ **`x-perplexity-request-reason` and `x-request-id` are NOT sent on the ask by
any repo.** The only `x-perplexity-*` block in the whole corpus is in the MCP
crate's `upload.rs`, and it belongs to
`/rest/sse/attachment_processing/subscribe`:

```text
Accept: text/event-stream
Origin: https://www.perplexity.ai
Referer: https://www.perplexity.ai/
sec-fetch-dest: empty
sec-fetch-mode: cors
sec-fetch-site: same-origin
x-perplexity-request-endpoint: https://www.perplexity.ai/rest/sse/attachment_processing/subscribe
x-perplexity-request-reason: ask-input-inner-home
x-perplexity-request-try-number: 1
x-app-apiclient: default
x-app-apiversion: 2.18
```

`x-request-id` appears **nowhere** in any of the five repos (the only hit is
`LLMCookieBridge/providers/chatglm.py` — a different provider). Both headers on
the ask are **[UNVERIFIED]**; replicate them only if the ask starts 403ing.
Likewise `pplx.visitor-id` is **not a cookie** in any repo — the closest thing is
the request *param* `visitor_id` (a fresh uuid4 per ask), §3.3.

### 3.3 Full request body

Shape [verified-with-repo `request.rs` `AskPayload` + `server.py` 606-640 +
`payload.py`]:

```jsonc
{
  "query_str": "<single text blob — see §3.4>",
  "params": {
    "attachments": [],                       // S3 object URLs (§5) as plain strings
    "frontend_context_uuid": "<uuid v4>",    // FIRST TURN ONLY; omitted once backend_uuid is set
    "frontend_uuid": "<uuid v4>",            // fresh per turn, always
    "is_incognito": false,
    "language": "en-US",
    "last_backend_uuid": "<prev backend_uuid>",   // ONLY on follow-up turns
    "mode": "copilot",                       // "concise" | "copilot" | "research"
    "model_preference": "pplx_pro",          // internal id, §4
    "source": "default",
    "sources": ["web"],                      // subset of {web, scholar, social}
    "search_focus": "internet",              // ⚠ CRITICAL — see §3.5
    "search_recency_filter": null,           // null | "" | "DAY" | "WEEK" | "MONTH" | "YEAR"
    "timezone": "Asia/Taipei",
    "client_coordinates": null,              // or {"location_lat":..,"location_lng":..,"name":""}
    "version": "2.18",
    "visitor_id": "<uuid v4>",               // pplx-proxy only
    "user_nextauth_id": "<uuid v4>",         // pplx-proxy only
    "prompt_source": "user",
    "query_source": "home",                  // "home" | "followup" | "collection"
    "browser_history_summary": [],
    "is_related_query": false,
    "is_sponsored": false,
    "is_nav_suggestions_disabled": false,
    "use_schematized_api": true,             // ALWAYS true — enables blocks format (§6)
    "send_back_text_in_streaming_api": false,
    "supported_block_use_cases": [
      "answer_modes", "media_items", "knowledge_cards",
      "inline_entity_cards", "place_widgets", "finance_widgets",
      "sports_widgets", "shopping_widgets", "search_result_widgets"
    ]
  }
}
```

Conditional fields [verified-with-repo `payload.py`]:

| field | when |
|---|---|
| `frontend_context_uuid` | only when `backend_uuid is None` (first turn) |
| `last_backend_uuid` | only when continuing a thread |
| `read_write_token` | only on follow-up **and** the token is non-empty |
| `query_source: "followup"` + `followup_source: "link"` | on follow-up |
| `skip_search_enabled` | `true` when the *client-side* search focus is `"writing"` (see §3.5) |
| `local_search_enabled` | `true` when `client_coordinates` is set |
| `target_collection_uuid` + `target_thread_access_level: 1` | Spaces; also forces `query_source: "collection"` and `is_incognito: false` |

### 3.4 `query_str` — Perplexity does NOT take a message array

The single hardest adapter decision, documented identically by pplx-proxy and the
scraper: **there is no multi-turn message list.** `query_str` is one plain-text
blob. pplx-proxy assembles it as a JSON string carrying the whole conversation:

```json
{"instructions": ["<system prompt lines>"], "history": [["user","..."],["assistant","..."]], "query": "<current user message>"}
```

For websession that means: flatten the OpenAI `messages[]` into this JSON blob
and pass the whole thing every turn (`save_to_library: false` / incognito keeps it
ephemeral). Alternative = the follow-up path (§7) which sends only the raw query
and lets the server hold the context — cheaper but 1-hour memory.

### 3.5 `search_focus: "internet"` — the single most critical param

pplx-proxy's AGENTS.md is emphatic: without `search_focus: "internet"` the server
defaults to `"writing"` mode — the search engine still runs (you see
`Searching:`/`Found:` in the reasoning stream) but the model is *instructed to
ignore* the results and will answer "I cannot access real-time data". Set it
unconditionally.

Exact semantics (resolved from the scraper's `core/payload.py` +
`types.py SearchFocus`): the **wire value is the literal string `"internet"`
always**. The client-side enum is `Literal["web", "writing"]`, and `"writing"` is
expressed by a *different* field — `skip_search_enabled: true` — not by changing
`sources`:

```python
"search_focus": "internet",                       # constant
"skip_search_enabled": config.search_focus == "writing",
"local_search_enabled": config.coordinates is not None,
```

Other client→wire mappings from the same file:

| client value | wire value |
|---|---|
| `source_focus: web / academic / social / finance / all` | `sources: ["web"\|"scholar"\|"social"]` — `academic`→`scholar`, `finance`→`edgar`, `all`→`["web","scholar"]` |
| `time_range: all / day / week / month / year` | `search_recency_filter: null\|""\|"DAY"\|"WEEK"\|"MONTH"\|"YEAR"` |
| `save_to_library: false` (default) | `is_incognito: true` |
| `space_uuid` set | `target_collection_uuid`, `target_thread_access_level: 1`, `query_source: "collection"` |

---

## 4. Models (`model_preference`)

**Perplexity has no public model names on the wire.** `model_preference` carries
internal identifiers that drift constantly — the primary repo pins
`API_VERSION = "2.18"` and a hardcoded enum with no discovery endpoint, while the
scraper ships 99 entries in `_static/models.json` (last_tested_at 2026-10-05) and
documents the live discovery call:

```text
GET https://www.perplexity.ai/rest/models/config/v2
```

(the scraper's AGENTS.md: *"Do not use the retired `/rest/models/config`
endpoint or invent a catalog snapshot when v2 is unavailable."* pplx-proxy instead
runs a 24h background prober that version-increments ids like `gpt54` → `gpt55`.)

Representative, source-verified `model_preference` values:

| public name | `model_preference` | tier | notes |
|---|---|---|---|
| best / auto | `turbo` (free) · `pplx_pro` · `pplx_pro_upgraded` | free+ | tier-selected |
| deep research | `pplx_alpha` | pro | `mode: "research"` |
| sonar 2 | `experimental` | pro | — |
| sonar-reasoning | `pplx_reasoning` | pro | — |
| GPT-5.6 Terra | `gpt56_terra` (+ `_thinking`) | pro | — |
| GPT-5.6 Sol | `gpt56_sol` (+ `_thinking`) | max | — |
| GPT-5.4 / 5.2 | `gpt54`(+`_thinking`) / `gpt52`(+`_thinking`) | pro | — |
| GPT-5 Mini / Nano | `gpt5_mini` / `gpt5_nano` | pro | substitute target |
| Claude Sonnet 5 | `claude50sonnet` (+`claude50sonnetthinking`) | pro | — |
| Claude Sonnet 4.6 | `claude46sonnet` (+`claude46sonnetthinking`) | pro | — |
| Claude Opus 4.8 | `claude48opus` (+`claude48opusthinking`) | max | — |
| Claude Opus 5.5 | `claude55opus` (+`claude55opusthinking`) | max | — |
| Gemini 3.1 Pro | `gemini31pro_high` / `gemini31pro_low` | pro | — |
| Gemini 3.8 Flash | `gemini38flash` (+`gemini38flashthinking`) | pro | — |
| Gemini 4 Argon | `gemini4argon` (+`gemini4argonthinking`) | max | — |
| Grok 4.6 | `grok46low` (thinking: `grok46medium`) | pro | — |
| Grok 4.5 | `grok45low` (thinking: `grok45medium`) | pro | — |
| Grok 4.20 | `grok420reasoning` / `grok420nonreasoning` | pro | — |
| Nemotron 3 Ultra/Super | `nv_nemotron_3_ultra` / `nv_nemotron_3_super` | pro | — |
| GLM-5.2 / 5.3 | `glm_5_2` / `glm_5_3_thinking` | pro | — |
| Kimi K2.6 | `kimik26instant` / `kimik26thinking` | pro | — |
| Kimi K3 | `kimik3` / `kimik3thinking` | pro | — |

`mode` is almost always `"copilot"`; only `pplx_alpha` uses `"research"`, and
`concise` is the free/auto path. "Thinking" variants are *separate preference
ids* (suffix `thinking`), not a flag — pplx-proxy derives them by string surgery
on the base id (`_thinking_model_entry`).

**Model substitution**: the server may silently swap the model. The answer is
still returned; the real model appears in the SSE field `display_model` (pplx-proxy
compares against `_MODEL_DISPLAY_ALIASES` and appends
`[Substituted by Perplexity with X]`). **Adapter must surface the actual model**,
exactly like zai/gemini's model-header drift.

---

## 5. Attachments (upload)

```text
POST https://www.perplexity.ai/rest/uploads/batch_create_upload_urls?version=2.18&source=default
```

JSON body `{"files": {"<client-uuid>": {"filename", "content_type", "source": "default",
"file_size", "force_image": false, "skip_parsing": false, "persistent_upload": false}}}`.
Response `{"results": {"<same-uuid>": {"s3_object_url" | "s3_bucket_url",
"file_uuid", "fields": {...presigned form fields...}, "error", "rate_limited"}}}` —
the two Rust repos disagree on the URL/fields serialization (`s3_object_url` +
`s3_bucket_url`/`fields` in one, plain in the other); verify live.

Upload the bytes to the returned S3 URL as multipart with the presigned `fields`,
then the resulting URL string goes into `params.attachments` (and is re-sent on
every follow-up turn — the MCP crate extends the list from `follow_up.attachments`).

**Document processing is Cloudflare-blocked** (pplx-proxy, verified): after upload
you must subscribe to

```text
POST https://www.perplexity.ai/rest/sse/attachment_processing/subscribe
{"file_uuids": ["<file_uuid>", ...]}
```

and wait for completion. Cloudflare currently returns **403** on it — documents
fail with an explicit 502 in production. Images (already-uploaded URLs) work.
⇒ **Implement image-by-URL attachment only for v1.**

---

## 6. SSE schema

### 6.1 Framing

Two accepted framings; be liberal [all verified-with-repo `sse.rs` /
`parser.py parse_sse_line` / `server.py _iter_sse_events`]:

```text
event: message\r\n
data: {"blocks":[...],"text_completed":false}\r\n
\r\n
event: end_of_stream\r\n
```

- Event names: **`message`** (payload), **`end_of_stream`** (terminate), **`error`**.
- A `data: [DONE]` sentinel can also appear — `parse_sse_line` returns `None`
  for it, so it is harmless.
- The Rust parser is strict about `\r\n\r\n`; the Python ones split on bare `\n`.
  Write the TS parser to accept both (same approach as `sseEvents()` in ours).

### 6.2 Top-level event fields

| field | meaning |
|---|---|
| `status` | string; `"failed"` ⇒ raise (case-insensitive compare) |
| `error_code` | e.g. `FREE_TIER_RATE_LIMITED`, with `experience: "upgrade"` |
| `text` | **legacy**: a JSON-*string* holding a steps array (§6.4) |
| `blocks` | **schematized** (`use_schematized_api: true`) — the live format (§6.3) |
| `final` / `final_sse_message` / `text_completed` | completion flags; any one ends the turn |
| `backend_uuid` | conversation id — **collect for follow-ups** |
| `read_write_token` | continuity token — **collect for follow-ups** |
| `display_model`, `user_selected_model` | actual vs requested model (§4) |
| `web_results` | top-level citation list |
| `answer`, `chunks`, `attachments` | legacy accumulation fields |
| `classifier_results.image_generation` | bool |
| `media_items` / `blocks[].assets` | generated-image carriers |

### 6.3 Schematized `blocks[]` (the live format)

Each block has an `intended_usage` discriminator:

| `intended_usage` | payload key | shape |
|---|---|---|
| `workflow_root` | `workflow_block` | `{"status": "WORKFLOW_EXECUTING_STEPS\|WORKFLOW_COMPLETED", "steps": [...]}` |
| *(unused)* | `diff_block` | `{"field": "workflow_block", "patches": [<RFC-6902 ops>]}` — patches apply **in place** to the live `workflow_block` |
| `ask_text` / `ask_text_0_markdown` | `markdown_block` | `{"progress": "IN_PROGRESS\|DONE", "chunks": [".."], "chunk_starting_offset": 0, "answer": "full text"}` |
| `pro_search_steps` | `plan_block` | `{"steps":[{"step_type":"SEARCH_WEB\|READ_RESULTS", "search_web_content":{"queries":[{"query":...}]}, "read_results_content":{"urls":[...]}}]}` — the reasoning channel |
| `plan` | `plan_block` | `{"goals":[{"description": "..."}]}` |
| `web_results` | `web_result_block` | `{"progress": ..., "web_results":[{"name","url","snippet"}]}` |
| `answer_tabs_block` | — | `{"modes":[{"answer_mode_type":"ANSWER"}]}` — control block, no text |
| `finance_widget`, `sources_answer_mode`, `place_widgets`, `knowledge_cards`, `inline_entity_cards`, `media_items` | various | ignored for text; images per §5/`parse.rs` |

Answer text lives at **`workflow_block.steps[].items[].payload.text_payload =
{text, chunks}`** (`_extract_workflow_text`).

Text-authority rules (all three matter — mirror them or stream wrong text):

1. `_prefer_longer_text`: prefer accumulated `chunks` over a lagging `text`
   field.
2. `chunk_starting_offset` indexes chunk writes; offset `0` **resets** the chunk
   list, later offsets are sparse-indexed writes — so chunks can arrive
   out-of-order and be rewritten. Accumulate by index, don't append blindly.
3. `progress: "DONE"` + `answer` means the snapshot is final; intermediate chunks
   may be shorter than the final text. pplx-proxy asserts the DONE snapshot
   `startswith` everything already emitted and raises
   `"Perplexity rewrote text already sent in the stream"` otherwise — i.e.
   **upstream is append-only per block, but the block can be replaced**.

⚠ **The dual `ask_text` / `ask_text_0_markdown` mirror trap.** pplx-proxy: *"Perplexity
can mirror the same answer through both ask_text and ask_text_0_markdown. Select
one stream so chunks are not duplicated."* It pins the first seen
`intended_usage` and only reads that block afterwards. **Our adapter must do the
same** — otherwise every answer is emitted twice.

### 6.4 Legacy `text` steps array

```json
{
  "text": "[{\"step_type\":\"FINAL\",\"content\":{\"answer\":\"{\\\"answer\\\":\\\"Pong! …\\\",\\\"web_results\\\":[{\\\"name\\\":\\\"Example\\\",\\\"url\\\":\\\"https://example.com\\\",\\\"snippet\\\":\\\"Source\\\"}]}\"}}]",
  "final": true
}
```

- `text` is a **JSON string** containing a list of steps; `step_type` ∈
  `SEARCH`, `FINAL`, `RESEARCH_CLARIFYING_QUESTIONS`.
- `FINAL.content.answer` is *itself* a JSON string carrying
  `{answer, web_results[], chunks[]}`.
- `RESEARCH_CLARIFYING_QUESTIONS` (deep research only) — `content` may be
  `{"questions": [...]}`, `{"clarifying_questions": [...]}`, a plain list, a
  plain string, or any dict value containing `"?"`. The scraper retries
  autonomously with a canned "continue the research" prompt; pplx-proxy surfaces
  it. Map to a `reasoning` chunk or a clarifying-questions error.

### 6.5 Realistic raw stream (composited from the fixtures in `tests/test_parser.py`,
`tests/test_deep_research.py`, `pplx-proxy/test_models.py`)

```text
event: message
data: {"backend_uuid":"6b1c6d2e-...","read_write_token":"c2VjcmV0LXRva2Vu","blocks":[{"intended_usage":"workflow_root","workflow_block":{"status":"WORKFLOW_EXECUTING_STEPS","steps":[{"items":[{"payload":{"text_payload":{"text":"","chunks":["Pong! How can I help you to"]}}}]}]}}],"text_completed":false,"final_sse_message":false}

event: message
data: {"blocks":[{"intended_usage":"pro_search_steps","plan_block":{"steps":[{"step_type":"SEARCH_WEB","search_web_content":{"queries":[{"query":"Berlin Wall fall 1989"}]}}]}}]}

event: message
data: {"blocks":[{"intended_usage":"web_results","web_result_block":{"progress":"IN_PROGRESS","web_results":[{"name":"Fall of the Berlin Wall - Wikipedia","url":"https://en.wikipedia.org/wiki/Fall_of_the_Berlin_Wall","snippet":"The Berlin Wall fell on 9 November 1989…"}]}}]}

event: message
data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"IN_PROGRESS","chunks":[" The Berlin Wall fell in 1989."],"chunk_starting_offset":1}}],"text_completed":false}

event: message
data: {"blocks":[{"intended_usage":"ask_text","markdown_block":{"progress":"DONE","chunks":[" The Berlin Wall fell in 1989."],"chunk_starting_offset":0,"answer":" The Berlin Wall fell in 1989."}}],"display_model":"pplx_pro","text_completed":true,"final":true}

event: message
data: {"final":true,"text_completed":true}

event: end_of_stream
data: [DONE]
```

### 6.6 Citations

Answer text embeds `[1][2]`-style numeric markers matching the `web_results`
index (1-based). Both pplx-proxy (`_clean_response`) and the scraper
(`format_citations`, `CITATION_PATTERN = \[(\d{1,2})\]`) strip them or rewrite
them to markdown links. For ours: **strip by default**, emit citations as the
provider's `citations` chunk.

---

## 7. Thread continuity & follow-ups

There is **one** mechanism, and it's the same endpoint (§3) with different params:

```text
backend_uuid      → params.last_backend_uuid
read_write_token  → params.read_write_token       (only if non-empty)
plus: query_source = "followup", followup_source = "link",
      and frontend_context_uuid is OMITTED (only first turn sends it).
```

Both values are read from every SSE event top-level key during the stream
(`conversation.py _apply_sse_data`: `if "backend_uuid" in data: …` /
`if "read_write_token" in data: …`). Attachments must be re-sent on each
follow-up.

Server-side memory lasts **~1 hour** (pplx-proxy AGENTS.md: *"Sessions expire
after 1 hour"*), after which a follow-up silently loses context — the safe
pattern is to keep the full conversation in `query_str` (§3.4) and treat
`backend_uuid` purely as an optimization.

### Thread/query list endpoints — **none in any repo**

No repo hits a threads/collections/history endpoint. `previous_query_id` does
not exist anywhere in the corpus [UNVERIFIED] — do not implement it. pplx-proxy
keeps an **in-process** dict `{backend_uuid, timestamp} -> backend_uuid` keyed by
a sha256 of the message history, capped at 200 entries, and falls back to
rebuilding the full payload on a cache miss. That is the whole "conversation
store": client-side only.

Spaces exist as a write target only:
`target_collection_uuid` + `target_thread_access_level: 1`.

---

## 8. Errors

| where | code / shape | meaning |
|---|---|---|
| stream event | `event: error` + data | stream failure |
| stream payload | `{"error": "<msg>"}` | chunk-level failure |
| stream payload | `{"error_code": "FREE_TIER_RATE_LIMITED", "experience": "upgrade", "status": "failed", "final_sse_message": true}` | free-tier quota → `RateLimitError` (429) |
| stream payload | `{"status": "failed", "text": "Error in processing query."}` | generic failure |
| HTTP | 403 | session token invalid/expired → `AuthenticationError` |
| HTTP | 429 | rate limit → `RateLimitError` |
| HTTP | other non-200 | generic `HTTPError` (body captured, first 500 chars) |
| EOF | no `event: end_of_stream` | `"Perplexity stream ended before end_of_stream"` — treat as a truncated stream, retryable |
| empty | no answer text | `"Perplexity returned an empty answer"` |
| attachment | `/rest/sse/attachment_processing/subscribe` → 403 | Cloudflare wall; documents unsupported |

Retry policy in the scraper: exponential backoff, default 3 retries, 1 s base /
60 s cap / 0.5 jitter, **recreating the curl-cffi session (same fingerprint) on
each retry**, retryable = `{RateLimitError, ConnectionError, TimeoutError}`.

---

## 9. Usage / quota

```text
GET https://www.perplexity.ai/rest/rate-limit/all
→ {"remaining_pro": 155, "remaining_research": 5}
```

Only source-verified quota endpoint. ⚠ **Cloudflare-challenge gated — no HTTP
client can read it.** pplx-proxy fetches it through **FlareSolverr**
(`POST http://flaresolverr:8191/v1`, `cmd: request.get`, injecting the
`__Secure-next-auth.session-token` cookie, `maxTimeout: 20000`); the response
body is HTML-wrapped and must be extracted from `<pre>…</pre>` before JSON
parsing. Its `AGENTS.md`: *"The Perplexity REST endpoints
(`/rest/rate-limit/all`) are behind Cloudflare challenge — curl_cffi cannot
bypass it, only FlareSolverr (headless browser) works."*

Soft/local alternatives (no CF wall): `/rest/user/settings` counters
(`query_count`, `query_count_copilot`, `query_count_mobile`) and pplx-proxy's
client-side decrement + 1-hour FlareSolverr re-sync.

**Adapter plan:** no live quota for v1. `usage` in the OpenAI response is
synthesized (pplx-proxy reports zero and builds `total = prompt + completion`).
Optionally surface `remaining_pro` when a user-supplied FlareSolverr is
configured.

---

## 10. Anti-bot / TLS

- **TLS impersonation is mandatory.** Every repo uses curl_cffi-style
  browser impersonation:
  - pplx-proxy: `impersonate="chrome"` (env `PPLX_IMPERSONATE`, default `chrome`)
  - perplexity-web-api: `Emulation::Chrome131`
  - perplexity-web-api-mcp: `Emulation::Chrome136`
  - scraper: `impersonate="chrome"`, recreating the session per retry
  pplx-proxy's AGENTS.md: *"Uses `curl_cffi` with Chrome TLS fingerprinting to
  bypass Cloudflare"*. **Plain Node/undici will very likely be blocked by
  Cloudflare on the ask.** Budget for a curl-impersonate native shim (the same
  call we already face for chatgpt, though there the sentinel stack is far
  worse).
- **No mandatory request header beyond §3.2.** No `cf_clearance`, no `__cf_bm`,
  no PoW, no signature header, no Sec-MS-GEC, no statsig analog, no WebSocket.
  The ask works from the session cookie alone.
- Cloudflare **does** protect `/rest/rate-limit/all` (403) and
  `/rest/sse/attachment_processing/subscribe` (403) — both need a real browser.
- Warmup: the scraper GETs `https://www.perplexity.ai/search/new?q=<query>`
  (truncated to 2000 chars by default, to avoid HTTP 414) **before every ask**,
  in addition to `/api/auth/session`. The others only do `/api/auth/session`.
  Doing both is the safe recipe.

---

## 11. Minimal working curl

Replace the cookie placeholders. Note the ask itself needs only the session
cookie; the CSRF cookie is sent by the Rust repos but is not proven load-bearing
for `/rest/sse/*`.

```bash
# (1) validate / discover user id + tier
curl -s 'https://www.perplexity.ai/api/auth/session' \
  -H 'Accept: application/json' \
  -H 'Accept-Language: en-US,en;q=0.9' \
  -H 'Cache-Control: no-cache' \
  -H 'Origin: https://www.perplexity.ai' \
  -H 'Referer: https://www.perplexity.ai/' \
  -b '__Secure-next-auth.session-token=<TOKEN>; next-auth.csrf-token=<CSRF>' \
  --compressed \
  -A 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
# → {"user":{"id":"…","subscription_tier":"pro", …},"expires":"…"}

# (2) search-session warmup (scraper pattern, do this before each ask)
curl -s 'https://www.perplexity.ai/search/new?q=What%20year%20did%20the%20Berlin%20Wall%20fall' \
  -H 'Accept-Language: en-US,en;q=0.9' \
  -H 'Origin: https://www.perplexity.ai' \
  -H 'Referer: https://www.perplexity.ai/' \
  -b '__Secure-next-auth.session-token=<TOKEN>; next-auth.csrf-token=<CSRF>' \
  -A 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

# (3) the streaming ask
curl -N -X POST 'https://www.perplexity.ai/rest/sse/perplexity_ask' \
  -H 'Accept: text/event-stream, application/json' \
  -H 'Accept-Language: en-US,en;q=0.9' \
  -H 'Cache-Control: no-cache' \
  -H 'Content-Type: application/json' \
  -H 'Pragma: no-cache' \
  -H 'Origin: https://www.perplexity.ai' \
  -H 'Referer: https://www.perplexity.ai/' \
  -A 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' \
  -b '__Secure-next-auth.session-token=<TOKEN>; next-auth.csrf-token=<CSRF>' \
  --data '{
    "query_str": "{\"instructions\":[],\"history\":[],\"query\":\"What year did the Berlin Wall fall?\"}",
    "params": {
      "attachments": [],
      "frontend_context_uuid": "11111111-2222-3333-4444-555555555555",
      "frontend_uuid": "99999999-8888-7777-6666-555555555555",
      "is_incognito": false,
      "language": "en-US",
      "mode": "copilot",
      "model_preference": "pplx_pro",
      "source": "default",
      "sources": ["web"],
      "search_focus": "internet",
      "search_recency_filter": null,
      "timezone": "Asia/Taipei",
      "client_coordinates": null,
      "prompt_source": "user",
      "query_source": "home",
      "browser_history_summary": [],
      "is_related_query": false,
      "is_sponsored": false,
      "is_nav_suggestions_disabled": false,
      "use_schematized_api": true,
      "send_back_text_in_streaming_api": false,
      "supported_block_use_cases": ["answer_modes","media_items","knowledge_cards",
        "inline_entity_cards","place_widgets","finance_widgets","sports_widgets",
        "shopping_widgets","search_result_widgets"],
      "version": "2.18"
    }
  }'
# ← text/event-stream; frames per §6.3/§6.5, ends with event: end_of_stream
```

Follow-up turn: resend the same body with `last_backend_uuid` = the previous
`backend_uuid`, `read_write_token` = the previous token, `query_source:
"followup"`, `followup_source: "link"`, and **drop** `frontend_context_uuid`.
Simplest test payload: `"query_str": "Tell me more"`.

---

## 12. Websession adapter strategy + feasibility

- **Login**: Playwright → `https://www.perplexity.ai` (Google login button is
  the normal user path), then export the whole `www.perplexity.ai` cookie jar.
  Capture while logged in and after sending at least one message, mirroring the
  reference repos' "ask a question to generate a conversation" step.
- **isLoggedIn**: `GET /api/auth/session` returns `user` non-null. Cheap, not
  the chat endpoint. Also record `user.id` + normalized tier.
- **capture**: full cookie jar — `__Secure-next-auth.session-token` (mandatory),
  `next-auth.csrf-token`, plus every `__cf_bm`/`cf_*` cookie the browser happens
  to hold (needed only for the CF-gated endpoints, but free to store). The Rust
  repos' minimal set is the two next-auth cookies.
- **validate()**: `GET /api/auth/session`; 403 or missing `user` →
  `AuthExpiredError`. Never probe with the chat endpoint.
- **chat()**: warm up (`/search/new?q=…` with the prompt truncated to 2000
  chars), then one POST per §3. Build `query_str` from the OpenAI `messages[]`
  (§3.4). Send the tier-allowed `model_preference` for the requested model.
  Parse per §6: pins one answer block (`ask_text` **or** `ask_text_0_markdown`),
  accumulates chunks by `chunk_starting_offset`, applies `diff_block` JSON-Patches
  to the live `workflow_block`, maps `pro_search_steps`/`plan`/`web_results` to
  `reasoning` chunks, and emits citations stripped or as a `citations` chunk.
  Track `backend_uuid` + `read_write_token` for the follow-up fast path.
- **models**: expose the public aliases (§4) tier-filtered by
  `normalize_account_tier` from `/api/auth/session`; never promise a model the
  tier can't use, and surface `display_model` when the server substitutes.
- **Feasibility: easy-moderate.** The protocol is small and fully specified; no
  PoW, no WS, no sentinel. The single blocker is TLS impersonation for Node —
  needs the same curl-impersonate shim as chatgpt (but without the sentinel
  gauntlet). Documents and live quota are gated behind Cloudflare and should be
  declared unsupported rather than half-implemented.

## Capture checklist

- [ ] `__Secure-next-auth.session-token` cookie (not `next-auth.session-token` —
      the wrong name silently degrades to free `turbo`)
- [ ] `next-auth.csrf-token` cookie (Rust repos send it alongside)
- [ ] full `www.perplexity.ai` jar incl. any `__cf_bm` / `cf_clearance`
- [ ] `user.id` + normalized account tier from `/api/auth/session`
- [ ] the capture browser's User-Agent (pinned, reused on every request)
- [ ] capture **after** the account has sent ≥1 web message (reference repos'
      documented precondition)
- [ ] tier-filtered model list (§4); attempt `/rest/models/config/v2` at capture
      time, fall back to a bundled list, and re-probe periodically like
      pplx-proxy
- [ ] `backend_uuid` + `read_write_token` per conversation, stored back into
      session state (§7)
- [ ] NO live authenticated ask without user clearance (AGENTS.md rule)

## Open questions

- [ ] `/rest/models/config/v2` — response shape never captured live; the
      scraper treats it as authoritative but ships a static snapshot. Probe at
      login time.
- [ ] `x-perplexity-request-reason` / `x-request-id` on the ask — documented
      nowhere; replicate only on demand.
- [ ] Google OAuth callback — no evidence any exists; use browser login.
- [ ] `pplx.visitor-id` — no repo uses it as a cookie; `visitor_id` is a
      per-request UUID param.
- [ ] `previous_query_id` — not present in any repo; the continuity chain is
      `last_backend_uuid` + `read_write_token`, nothing else.
- [ ] The upload response serialization differs between the two Rust repos
      (`s3_object_url` vs `s3_bucket_url` + `fields`); only needed for v2
      attachments.
- [ ] Whether `next-auth.csrf-token` is actually required, or merely sent out of
      caution by the Rust repos (no repo omits it, so it can't be tested from
      source).

## Reference repos

| repo | commit / date | license | what it gave us |
|---|---|---|---|
| pingo-industries/perplexity-web-api | `d0011a6c` 2026-03-15 | — | canonical `AskPayload` field list, endpoints, models, SSE framing, image extraction |
| jamie950315/pplx-proxy | `5e40b654` 2026-09-09 | — | reference ask call + full SSE block consumer, `search_focus` criticality, model substitution, session continuity, rate-limit/FlareSolverr |
| henrique-coder/perplexity-webui-scraper | current | — | 99-entry model catalogue, `read_write_token`, schematized `workflow_block`/`diff_block`/JSON-Patch parser, tier model, `/search/new` warmup, email-OTP login, error taxonomy |
| mishamyrt/perplexity-web-api-mcp | current | — | `x-perplexity-*` header block (attachment endpoint); a **wrong** session cookie name to avoid |
| tkgo11/LLMCookieBridge | current | — | thinnest working adapter — payload skeleton + `/api/auth/session` priming + delta computation |

⚠ **Security note.** All five repos were scanned for `postinstall`/`preinstall`
scripts, `eval`/`exec`, `__import__`, `os.system`, base64-decoded remote fetches
and unexpected outbound `urlopen`/`requests.get`. **No repo is suspicious** — the
only network calls in scripts are PyPI artifact verification and ntfy.sh
notification (both clearly labeled), and every dependency list is a plain
requirements/Cargo.toml with no install hooks. Both Rust repos' pytest-free
workspaces are safe to read from.
