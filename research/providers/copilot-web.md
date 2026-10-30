# Microsoft Copilot (consumer, copilot.com web/desktop) — wire spec

> Status: **research recorded 2026-10-30, code-verified against a reverse-engineering
> repo; live capture still pending.** The `copilot` provider id is already taken by the
> GitHub-Copilot device-flow adapter (see `copilot.md`, implemented + 15/15 tests).
> This file is the spec for a SECOND provider — consumer Copilot — suggested id
> `copilotweb`, host `copilot.microsoft.com` (the `wchromium`/`channel=windows`
> variant the desktop client uses) and/or `copilot.cloud.microsoft` (the signed-in
> web app that copilot.com's Sign-in hands off to).

## 0. Provenance

- **Code-verified 2026-10-30** against `DestroyerDarkNess/CopilotFreeApi` (C# + .NET 8,
  "Copilot Local API Proxy"): reverse-engineers the official Microsoft Copilot
  *Windows Desktop Client*. All endpoint/header/protocol facts below are from its
  `CopilotApp/Program.cs` + `Services/TLSClient.cs`. It works in **anonymous mode**
  with no login (an anon session cookie), and can carry a user session via the
  cookie jar.
- Topology facts from `https://copilot.microsoft.com/` (unauth HTML, fetched
  2026-10-30): sign-in at `copilot.com/login?...` → MSA (login.microsoftonline.com);
  the signed-in chat surface is `copilot.cloud.microsoft` (page build env "Cosmic",
  `domainOrigin: "CopilotCom"`).
- Everything marked **[LIVE]** still needs a real signed-in capture (see §7).

## 1. Transport map

| layer | endpoint |
|---|---|
| base app | `https://copilot.microsoft.com` (desktop/`wchromium` variant) |
| warm-up | `GET /?wchromium=1&ring=Production` → sets CF/Microsoft edge cookies |
| config | `GET /c/api/config?api-version=2&features=anonymous-block-page,wchromium-edge-composer&setflight=anonymous-block-page,wchromium-edge-composer&chromium=1&channel=windows` → anon token cookie `__Host-copilot-anon` |
| session | `POST /c/api/start?<API_QUERY>` → initial session/config |
| user | `GET /c/api/user?api-version=4` · `GET /c/api/user/settings?api-version=2` · `PUT /c/api/user/devices/windows/{id}` |
| conversations | `POST /c/api/conversations` · `GET /c/api/conversations?types=chat,character,xbox,group` · `GET /c/api/conversations/{id}/history?api-version=2` |
| **chat** | **WebSocket** `wss://copilot.microsoft.com/c/api/chat?api-version=2&clientSessionId=<uuid>&ring=Production&appVersion=<ver>&osVersion=<ver>&features=anonymous-block-page,wchromium-edge-composer&setflight=anonymous-block-page,wchromium-edge-composer&chromium=1&channel=windows` |
| misc | `GET /c/api/activation/homepage?supportedWidgets=conversation-starter` · `GET /c/api/library/recent?limit=5` · `GET /c/api/pages|tasks|projects|connections|connectors` |

`API_QUERY` shorthand used below:
`?features=anonymous-block-page,wchromium-edge-composer&setflight=anonymous-block-page,wchromium-edge-composer&chromium=1&channel=windows`
(url-encoded commas `%2C` on the wire).

## 2. Auth

- **Anonymous**: `GET /c/api/config` mints the `__Host-copilot-anon` cookie; combined with
  `Sec-MS-GEC` (§4) the chat socket opens with no account. **[LIVE]** confirm how many
  messages anon allows before a login wall.
- **Signed-in (what we want)**: MSA sign-in through `copilot.com/login`; the resulting
  copilot domain cookie jar (likely a `__Host-copilot-auth`-ish cookie plus MSA
  `ESTSAUTH*`/`MSPAuth`-family cookies **[LIVE]** — capture the exact names from the
  DevTools export). The repo also accepts an explicit bearer via
  `&accessToken=<tok>` on the WS URL for clients that mint one.
- Cloudflare fronts the origin: `cf_clearance` (short TTL, minutes) is a known weak
  point — the repo refuses `challenge method=cloudflare` with a "must renew from the
  official client" error. Same TTL caveat as chatgpt.

## 3. WebSocket protocol (chat)

- Transport: WS text frames; **multiple JSON objects per frame separated by `\u001e`
  (ASCII RS)**. Parse by splitting on RS, not line-based.
- On open the client sends nothing; Copilot pushes `conversationCreated`
  (`{event:"conversationCreated", conversationId:"…"}`) — remember the id.
- User message shape (verified in repo's local→remote mapper):
  ```json
  {"event":"send","conversationId":"<id>","mode":"smart","context":{},
   "content":[{"type":"text","text":"<prompt>"}]}
  ```
- Response events stream `event:"…"` objects **[LIVE]**: the repo relays them
  untouched — the exact delta event names for assistant text/reasoning/messages are
  NOT code-verified; confirm from a capture (candidates seen in the wild:
  `message`/`messageTextDelta`-style events with `message.{content,author}` and
  `throttling`/`completed` markers).
- The connection closes normal on `bye`/`done`.

## 4. Headers + Sec-MS-GEC (computed, 30-min windows)

Base headers (desktop variant; adapt UA family when riding the web variant):

```
User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0
x-copilot-ring: Production
x-search-uilang: en-us
x-copilot-app-version: 150.0.4078.65        # keep in sync with the UA Edge build
x-copilot-os-version: Windows 11 10.0.26100.2033
Sec-MS-GEC-Version: 2-150.0.4078.65         # "2-" + app version
Origin: https://copilot.microsoft.com
Referer: https://copilot.microsoft.com/
Content-Type: application/json (REST)
```

`Sec-MS-GEC` (renewed every 30 min — same scheme family as Bing's GEC):

```
TICKS_PER_SEC = 10_000_000; WIN_EPOCH_SEC = 11_644_473_600
window = floor((unixNow + 11_644_473_600) / 1800) * 1800        # seconds
windowTicks = window * 10_000_000
hex = windowTicks.ToString("X")  (upper-case hex)
gec = hex + "-" + hex( SHA256( ASCII(hex) ) )
```

i.e. `Sec-MS-GEC = <hex-of-window-ticks>-<sha256-hex-of-that-ascii-string>`. Compute
per request; a stale window ⇒ rejection (match z.ai's freshness approach).

## 5. Anti-bot challenges (both solvable in Node!)

WS `challenge` events: `{"event":"challenge","id":<id>,"method":<method|null>,"parameter":<param|null>}`.
Answer with `{"event":"challengeResponse","token":<token>,"method":<method>,"id":<id>}`,
and **re-send the held `send` frame afterwards** (the official client retries it —
without the retry the socket idles).

1. `method:"hashcash"`, `parameter:"<seed>:<difficulty>"` (leading-zero-bits over
   SHA-256 of `seed+nonce`, decimal nonce, `nonce` starts at 0):
   ```
   bits = difficulty;  fullBytes = bits/8;  mask = 0xFF << (8 - bits%8) when remainder
   accept first nonce where SHA256(seed + nonce-ascii) has the required leading 0 bits
   ```
2. `method:"copilot"`, `parameter` = decimal number `x`:
   ```
   token = floor( ((x^3 / 100) + x*25) mod 22 + 0.5 )    # double math, .NET rounding
   ```
   (test-value check: e.g. x=1000 → floor( (100000 + 25000) mod 22 + .5 ) = floor(20000 mod 22 + .5) = floor(4.5) = 4 — verify against a live `x` before trusting the constant.)
3. `method:"cloudflare"` (or null with cloudflare intent) ⇒ Turnstile; cannot be solved
   headless — surface a clear "renew cf_clearance from your browser" error (like our
   chatgpt/cf_clearance caveat).

## 6. Repo operational lessons worth copying

- Cookie jar persistence to disk (they dump `copilot_cookies.json` after every call and
  re-inject on boot) — mirrors our sessions.json; note that `Set-Cookie` refresh from
  responses must be persisted or the anon/token cookies go stale.
- Their TLS layer exists because .NET's fingerprint got blocked; **our fetch may or may
  not pass** — **[LIVE]** first probe should be exactly their `GET /c/api/config` flow
  with our headers and see if it 200s (a 403/`Sec-MS-GEC`-style rejection ⇒ we need
  their UA/header set verbatim; a Cloudflare 503 ⇒ cf_clearance needed).
- WS subprotocol: none; plain text; they send Origin + UA on the handshake
  (Node's global `WebSocket` — undici's — can't set headers **until Node's
  `WebSocket` handshake supports options**… actually Node 22+ `WebSocket` has no header
  option; the repo used `ClientWebSocket` with `SetRequestHeader`. For Node we will
  need the `ws` package (already a dep? check package.json) or raw `http` upgrade —
  see `research/AGENTS` notes; grok adapter already solved this with an injectable
  fake socket.

## 7. Live capture plan (this machine)

1. User signs into **copilot.com** in their own Chrome (MSA — the "personal Microsoft
   account" chooser; work accounts land on a different surface).
2. DevTools → Network → first document request → copy the full `Cookie:` header from
   the **chat host actually used** (`copilot.cloud.microsoft` or
   `copilot.microsoft.com`; record which).
3. Also record from the same session (paste or screenshot): the chat WS URL
   (query params), 2–3 sample WS frames (challenge + send + one assistant delta), and
   the model list the UI offers (Settings/Model picker).
4. Save via `aibridge login copilotweb --cookie "<header>"` (generic cookie path —
   same as gemini/grok) and validate with `GET /c/api/user?api-version=4`
   (cheap, no chat call).
5. Then `aibridge call copilotweb -p "hi"` and fix what the capture teaches.

## 8. Adapter blueprint (TODO, not built)

- `src/providers/copilotweb.ts`: `anonymous: true` bootstrap first (config → anon
  cookie), `validate` = `GET /c/api/user`, `chat` = WS with the send frame + PoW
  challenge solver + `\u001e` framing + delta diffing (thinking channel if the wire has
  one). Registry id `copilotweb`, models from the live capture (§7.3) — do NOT guess
  the catalog.
- Tests: reuse grok's injectable-fake-socket pattern (`tests/grok.test.ts`): fake WS
  `open`/`message`/`close`, replay a captured challenge+delta exchange, assert PoW
  tokens and retry-after-challenge behavior.
- Danger: `x-copilot-app-version`/UA/`Sec-MS-GEC-Version` all pin to an Edge build;
  treat as constants with one place to bump (like kimi's two-auth-shape detection).
