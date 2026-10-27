# Xiaomi MiMo free anonymous API — wire protocol (from `XxxXTeam/mimocode2api`)

> **STATUS 2026-10-27:** the protocol documented below (v1 anonymous free-ai) is **DEAD**.
> Xiaomi retired the V2.5 free tier on 2026-10-21 (mimo.mi.com/docs/en-US/updates/deprecate);
> every model id on `https://api.xiaomimimo.com/api/free-ai/openai/chat` now answers 400 "Unsupported model".
> The free quota moved to the **AI Studio web session** (aistudio.xiaomimimo.com) —
> the live protocol is in section 8 below, which `src/providers/mimo.ts` now implements.

Source: github.com/XxxXTeam/mimocode2api @ `main` (commit sha tree `0b3b168`), MIT-analyzed reverse proxy of the official **mimocode CLI**. All facts below are code-verified against `src/mimocode2api/{config,auth,upstream,compat,routes,main}.py`, `tests/test_compat.py`, `.env.example`. Keyed by the Python proxy; nothing HTTP-level is inferred.

## 1. Base URLs / paths

| Purpose | Exact value | Env override |
|---|---|---|
| Base | `https://api.xiaomimimo.com` | `MIMOCODE2API_BASE_URL` |
| Bootstrap (JWT anon auth) | `{base}/api/free-ai/bootstrap` | `MIMOCODE2API_BOOTSTRAP_PATH` |
| Chat | `{base}/api/free-ai/openai/chat` | `MIMOCODE2API_CHAT_PATH` |

No path prefix beyond the above; request timeout 300 s.

## 2. Bootstrap — client id + JWT

`client` id is **not random**: it must equal the official CLI's hardware fingerprint (README reports upstream `403 Illegal access` on mismatch).

```
client = sha256( utf8( "hostname|platform|arch|cpu|username" ) )   # 5 fields, "|" join, lowercase hex digest
```

Exact field derivations (must match Node's `os.*`):

- `hostname` — `platform.node()`
- `platform` — OS mapped: `"win32"` | `"darwin"` | `"linux"` (else `platform.system().lower()`)
- `arch` — `platform.machine().lower()` mapped to Node names: `amd64→x64`, `x86_64→x64`, `aarch64→arm64`, `arm64→arm64`
- `cpu` — replica of Node `os.cpus()[0].model`, per OS:
  - **Windows:** PowerShell `(Get-CimInstance Win32_Processor).Name`; **only line endings stripped (`rstrip("\r\n")`), trailing spaces preserved (Node does too)**; fallback `"unknown-cpu"`
  - Linux: `/proc/cpuinfo` first `model name` line → text after `:`, `.strip("\n\r\t")` (tabs/newlines only)
  - macOS: `sysctl -n machdep.cpu.brand_string`, `rstrip("\r\n")`
  - Other: `"unknown-cpu"`
- `username` — `getpass.getuser()`

No field trimming/normalization; output is persisted to `.client_id` (or `MIMOCODE2API_CLIENT_ID` file) and reused.

**Bootstrap request:**
```
POST /api/free-ai/bootstrap
Content-Type: application/json
User-Agent: mimocode/0.1.0
Accept: */*

{"client": "<sha256 hex>"}
```
**Response:** JSON with a `jwt` string field: `{"jwt": "<3-part JWT>"}` — missing/blank `jwt` is a hard error (`RuntimeError: Bootstrap response missing jwt field`). No other fields consumed.

**JWT caching (auth.py):** `exp` claim parsed without signature verification: take JWT segment 2 (`.split(".")[1]`), pad `=` to multiple of 4, base64url-decode, JSON-parse, `float(payload["exp"])`. Cached JWT is reused while `now < exp - 60` (`jwt_leeway_seconds: 60`). Refreshed **proactively** on that condition and **reactively**: any 401 on chat → explicit force-refresh bootstrap → rebuild headers → **retry the chat POST once**. Pre-warmed at process start.

## 3. Chat request

`POST {base}/api/free-ai/openai/chat` with headers (upstream.py `_chat_headers`, exact):

```
Authorization: Bearer <jwt>
Content-Type: application/json
User-Agent: mimocode/0.1.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14
X-Mimo-Source: mimocode-cli-free
x-session-affinity: ses_<24 lowercase hex>
Accept: */*
```

- UA = `settings.user_agent` (`"mimocode/0.1.0"`) + literal ` ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14` (single space separators; mirrors captured Bun CLI; "SDK detection" comment).
- `x-session-affinity`: generated **once per process** with `f"ses_{secrets.token_hex(12)}"` → `ses_` + 12 random bytes as 24 hex chars (seedable via `MIMOCODE2API_SESSION_AFFINITY`-style `settings.session_affinity`, default `None`).
- **Body:** OpenAI chat-completions JSON. Proxy mutations before send:
  - `stream` **forced to `true`** (upstream always responds as SSE, even for non-streaming clients);
  - `stream_options` setdefault → `{"include_usage": true}`;
  - model defaulted to `"mimo-auto"`, then passed through `model_map` alias map (client alias → sent id);
  - **`MIMOCODE_MAGIC_PREFIX` content gate** (compat.py, exact 82-char prefix, must appear at start of first system message or upstream rejects):
    ```
    # Memory system\n\nYou have a persistent file-based memory system. Four file types
    ```
    If `messages[0].role == "system"` and content doesn't start with it → prefix + `"\n\n"` + existing content; if no system message or messages empty → **new leading system message** with the prefix alone.
  - Dropped upstream-unknown fields: `service_tier`, `metadata`, `modalities`, `audio`, `response_format`.
- No `thinking`, `max_tokens`, or other provider-specific flags handled/parsed — whatever the client sends survives (minus dropped keys). Nothing indicates the upstream needs them.
- No example kicker suffix or `mimo-auto` secondary mapping exists anywhere in the repo — **`"mimo-auto"` is itself the upstream model id**.

### Complete curl (direct against upstream, replicating proxy behavior)

```bash
CLIENT=$(printf 'HOSTNAME|win32|x64|Intel(R) Core(TM) i7-14700K|me' | sha256sum | cut -d" " -f1)
JWT=$(curl -sS https://api.xiaomimimo.com/api/free-ai/bootstrap \
  -H "Content-Type: application/json" -H "User-Agent: mimocode/0.1.0" -H "Accept: */*" \
  -d "{\"client\":\"$CLIENT\"}" | python -c 'import json,sys;print(json.load(sys.stdin)["jwt"])')

curl -sS -N https://api.xiaomimimo.com/api/free-ai/openai/chat \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -H "User-Agent: mimocode/0.1.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14" \
  -H "X-Mimo-Source: mimocode-cli-free" \
  -H "x-session-affinity: ses_0a1b2c3d4e5f60718293a4b5" \
  -H "Accept: */*" \
  -d '{"model":"mimo-auto","stream":true,"stream_options":{"include_usage":true},
       "messages":[{"role":"system","content":"# Memory system\n\nYou have a persistent file-based memory system. Four file types"},
                    {"role":"user","content":"hi"}]}'
```

## 4. SSE response format

Upstream is OpenAI-chat-completions-style SSE (the proxy passes bytes through **verbatim**; `aiter_lines` + `data:` parsing drive non-stream aggregation). Only `data:` lines carry JSON; `: ping`-style comments are ignored by the parser.

```
data: {"id":"chatcmpl-<24hex>","object":"chat.completion.chunk","created":1769456000,"model":"mimo-auto","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"id":"chatcmpl-<24hex>","object":"chat.completion.chunk","created":1769456000,"model":"mimo-auto","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}

data: {"id":"chatcmpl-<24hex>","object":"chat.completion.chunk","created":1769456000,"model":"mimo-auto","choices":[{"index":0,"delta":{"reasoning_content":"thinking…"},"finish_reason":null}]}

data: {"id":"chatcmpl-<24hex>","object":"chat.completion.chunk","created":1769456000,"model":"mimo-auto","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: {"id":"chatcmpl-<24hex>","object":"chat.completion.chunk","created":1769456000,"model":"mimo-auto","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}

data: [DONE]
```

*( reconstruction: exact chunk keying comes from `compat.py` aggregation + `tests/test_compat.py`; the SSE bytes are proxied 1:1, so event framing = `data: {...}` lines separated by `\n\n`; `choices` may be `[]` on the usage frame; `[DONE]` is the terminal marker. To rebuild a single completion: `id`/`created` from any chunk, `message.role` from first delta, `choices[0].delta.content` string-concat, `choices[0].delta.reasoning_content` string-concat into `message.reasoning_content`, `choices[0].delta.tool_calls` merged by `index` (id/type/function.name overwrite, `function.arguments` concatenated), last non-null `finish_reason`, last non-null `usage`. `chatcmpl-<24 lowercase hex token>` id, `object` of completion = `chat.completion`. Streaming response headers: `text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`. )* content lives under `choices[0].delta.content`; reasoning under `choices[0].delta.reasoning_content`; usage under top-level `usage` of the **final** chunk (thanks to `include_usage`).

## 5. Model aliases / quotas / errors

- **Aliases are client-side only**: `MIMOCODE2API_MODEL_MAP` (JSON, e.g. `{"gpt-4o":"mimo-auto"}`) rewrites `body["model"]` before send. Default model when missing: `"mimo-auto"`. The repo hardcodes no upstream model list other than `mimo-auto` (`/v1/models` lists exactly `default_model` + model-map keys/values, `owned_by: "mimo-ai"`).
- **No quota/rate-limit logic** documented or enforced in code; only a single 401-driven refresh+retry. `MIMOCODE2API_REQUEST_TIMEOUT=300` (seconds) is the only limit knob.
- **Error shapes** (as surfaced by the proxy → adopt in TS adapter): bootstrap fails → `Failed to acquire JWT` (HTTP status preserved from upstream); chat non-200 → proxy re-throws upstream status + its **raw body text** (README: `403 Illegal access` when fingerprint/client id mismatches the real machine); empty stream → `502 Upstream returned an empty response`; invalid local JSON → `400 Invalid JSON body`. No structured error JSON known — treat upstream error text as opaque.

## 6. Node/TS port notes

- **sha256 recipe is the #1 pitfall**: use `os.hostname()`, `os.platform()` (`win32`/`darwin`/`linux`), `os.arch()` (`x64`/`arm64`), `os.cpus()[0]?.model ?? "unknown-cpu"`, `os.userInfo().username`; join with `|`, sha256, **no trimming, no trailing newline, emit as lowercase hex**. On Windows replicate `os.cpus()[0].model` precisely — Python proxy shells out to PS `Get-CimInstance Win32_Processor` to match Node's exact (trailing-space-preserving) value; in Node/TS just use `os.cpus()[0].model` directly (same source of truth).
- Keep `x-session-affinity` stable per process (crypto.randomBytes(12).toString("hex") prefixed `ses_`) — regenerating per request is unverified but not what the CLI does.
- Always send the magic system-prompt prefix first (mandatory gate); prepend `\n\n` if user already supplies a system message.
- Cache JWT, refresh at `exp-60s`, one hard retry on 401; keep UA string byte-for-byte (`mimocode/0.1.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14`).
- Always upstream `stream: true` + `include_usage` even for non-streaming clients; aggregate as above.
- MIT repo, 17 stars, tiny (32 KB), Python 3.13 + FastAPI/httpx, `src/mimocode2api/__init__.py` `__version__ = "0.1.0"`; no tests beyond compat aggregation; **no other hidden endpoints** in the tree.

## 8. STATUS 2026-10-27 — v1 dead; free tier moved to the AI Studio web session

### 8.1 What died (live-probed 2026-10-27)

The v1 endpoints are still **up** (bootstrap still answers `200 {jwt}`; the mandatory
memory gate is still enforced — without the gate banner the upstream answers 403
`Illegal access`), but the model whitelist rotated away from every id we could find.
Probe matrix (with a fresh bootstrap jwt + correct gate header):

| probe | result |
|---|---|
| `mimo-auto` (the v1 id) | 400 `Unsupported model mimo-auto` |
| `mimo-v2.6-pro`, `mimo-v2.6-flash`, `MiMo-V2.6-Flash`, `auto`, `mimo-latest` | 400 `Unsupported model <id>` |
| `mimo-dev/mimo-v2.6-flash` (dev-prefixed) | 400 `Unsupported model <id>` |

Both header identities behave identically: `X-Mimo-Source: mimocode-cli-free` + UA
`mimocode/0.1.0 ...` and `X-Mimo-Source: mimocode-cli` + UA `mimocode/0.1.16 ...`.
There is no model-list endpoint: `GET /api/free-ai/{models,openai/models,v1/models,config,status}`
all answer 404 `{"error":{"message":"Invalid request","param":"404 NOT_FOUND"}}`.

Timeline per mimo.mi.com/docs/en-US/updates/deprecate:

- 2026-10-14 18:00 UTC+8 — `mimo-v2.5*` requests auto-forward to the V2.6 series.
- 2026-10-21 10:00 UTC+8 — `mimo-v2.5-pro` / `mimo-v2.5` retired entirely.
  The v1 free tier served V2.5-only ids, hence dead.

### 8.2 Where the ecosystem went (2026-10-26/27 sources)

- **Official CLI open-sourced**: `XiaomiMiMo/MiMo-Code` (`@mimo-ai/cli` v0.1.16, MIT;
  an opencode fork). Contains **no free-ai code at all** — the free tier is not in it.
  Paid provider config: api `https://api.xiaomimimo.com/v1`, request header
  `X-Mimo-Source: mimocode-cli` (packages/cli/src/plugin/mimo.ts). Auth = X25519 OAuth
  on platform.xiaomimimo.com/authorize; the decrypted payload `{sk, uid, url}` selects
  token-plan bases (`token-plan-cn|ams|sgp.xiaomimimo.com/v1`). models.dev lists those
  rosters with cost 0 (subscription-covered): mimo-v2.6-pro, mimo-v2.6-flash (+ V2.5
  legacy + TTS). The `# Memory system` gate banner is now a plain system prompt built
  by packages/cli/src/session/llm.ts (`buildMemoryInstructions`).
- `XxxXTeam/mimocode2api` (updated 2026-10-15) still sends `mimo-auto` → broken since
  the retirement; its v1 protocol documentation in sections 1–7 stays as history.
- **`wtz44/mimo-free-api`** (updated 2026-10-26): dropped its token-plan client
  entirely (internal/mimo/client.go is a stub) and moved to the **AI Studio WEB
  session**. That is the live protocol below, code-verified from
  internal/mimo/web_client.go + internal/handler/chat.go @ master (2026-10-27).
- ⚠️ Do not confuse model ids seen in the wild: `mimo-v2.6-flash-free` (dsh plugins,
  e.g. zhangmaorongXL/dsh-xl-free-model) is an **OpenCode Zen free-lane** id served
  from `opencode.ai` (`/zen/v1` → now `/inference/v1` per Ebony-Vinyl
  dsh-our-free-model docs/free-lane-wire.md) — Xiaomi hosts know nothing about it,
  and that lane is gated by OpenCode v2 client fingerprinting (UA
  `opencode/latest/2.0.x/cli`, minted session-id shape, verbatim read/shell tool
  definitions), a different ecosystem from Xiaomi's web-session quota.

### 8.3 v2 wire — aistudio.xiaomimimo.com (browser cookie session)

#### Auth shape

Cookie session, three pieces. The reference writes the header as
`userId=<bare>; serviceToken=RFC-quoted; xiaomichatbot_ph=RFC-quoted` (Go `%q`
double quotes — keep the quoting):

| cookie | notes |
|---|---|
| `userId` | numeric account id; readable via document.cookie |
| `serviceToken` | long opaque token; **httpOnly** — captured from the browser jar |
| `xiaomichatbot_ph` | anti-tamper token; travels in-cookie AND as a URL query param; may only be issued after the first web chat |

`serviceToken` presence in the jar is the login marker. `ph` is sent twice: cookie +
query `?xiaomichatbot_ph=<urlencoded>`.

#### Endpoints

| purpose | request |
|---|---|
| validate | `GET https://aistudio.xiaomimimo.com/open-apis/user/info` with the cookie header → 200 with the account profile |
| chat (SSE) | `POST /open-apis/bot/chat?xiaomichatbot_ph=<ph>`; same-origin Origin/Referer; `x-timezone: Asia/Shanghai` |
| save conversation | `POST /open-apis/chat/conversation/save?xiaomichatbot_ph=<ph>` body `{conversationId, title: query[0..30], type: "chat", multiMedias: []}` |

Headers (verified reference constants): Chrome/149 UA + matching sec-ch-ua triplet
("Google Chrome";v="149", "Chromium";v="149", "Not)A;Brand";v="24"),
sec-ch-ua-mobile `?0`, sec-ch-ua-platform `"Windows"`.

#### Chat body (verified shape)

```json
{
  "msgId": "<uuid>",
  "conversationId": "<uuid>",
  "query": "<string>",
  "messages": [],
  "parentId": "<previous assistant msg id | \"0\">",
  "save": true,
  "isEditedQuery": false,
  "source": "STATION",
  "scene": "STATION",
  "isLocal": false,
  "modelConfig": {
    "enableThinking": false,
    "webSearchStatus": "disabled",
    "model": "mimo-v2.5",
    "temperature": 0.8,
    "topP": 0.95
  },
  "multiMedias": []
}
```

Models on the web (verified `normalizeModel`): **`mimo-v2.5`** (omni: text/image/
audio/file) and **`mimo-v2.5-pro`** (text+image, reasoning-tuned). Aliases:
`mimo-v2.5-omni`/`mimo-v2-omni` → v2.5; `mimo-v2-pro` → v2.5-pro; `mimo-auto` →
v2.5-pro (legacy alias kept for websession compat). The reference routes text-only
requests to v2.5-pro.

Temperature/topP: 0.8/0.95 defaults; thinking only toggles `enableThinking`.
`webSearchStatus`: `"disabled"` or `"enabled"`.

#### SSE (event-framed)

Standard `id:` / `event:` / `data:` lines, blank-line separated. Events:

| event | data |
|---|---|
| `message` | `{"type":"text","content":"..."}` (one of several message frames). The `id:` of message events is the conversation's last message id — feed it back as `parentId` to continue that conversation |
| `usage` | `{"promptTokens":n,"completionTokens":n,"totalTokens":n,"nativeUsage":{"prompt_tokens":n,"completion_tokens":n,"total_tokens":n,"prompt_tokens_details":{"cached_tokens":n},"completion_tokens_details":{"reasoning_tokens":n}}}` |
| `dialogId` | `{"content":"<server conv id>"}` (informational) |

Quirks:

- reasoning arrives **inline inside content** wrapped in `<think>...</think> blocks (state-machine strip; tags can split across chunks).
- text may contain NUL (`\u0000`) chars — strip them.
- empty-response turns happen; don't update `parentId` without content.

#### Context model (server-side conversations)

Upstream keeps conversation state server-side: same `conversationId` + fresh
`parentId` = continuity; `save:true` + the save call records it in the web UI
history. **websession** instead opens a FRESH uuid conversation per request with
`parentId:"0"` and folds the transcript into `query` (labelled `[User]/[Assistant]`
sections, system prompt first) — same approach as longcat / legacy kimi. `save:true`
+ a best-effort save call keeps the account history consistent.

### 8.4 websession implementation map

- `loginUrl = https://aistudio.xiaomimimo.com/`; login-detect = `serviceToken` present
  in the **browser cookie jar** (not document.cookie — httpOnly).
- `capture` reads what document.cookie exposes; the login-flow jar merge
  (src/core/login.ts, new 2026-10-27) adds remaining same-origin cookies INCLUDING
  httpOnly (`serviceToken`, and `xiaomichatbot_ph` when present).
- If `ph` was not issued yet (no web chat ever sent), chat raises ProviderRequestError
  telling the user to send one message in the web UI and re-run login.
- Old v1 sessions (token=jwt, no cookies) fail validate cleanly with AuthExpiredError →
  relogin required.
