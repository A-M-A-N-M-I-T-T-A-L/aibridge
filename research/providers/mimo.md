# Xiaomi MiMo free anonymous API — wire protocol (from `XxxXTeam/mimocode2api`)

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
