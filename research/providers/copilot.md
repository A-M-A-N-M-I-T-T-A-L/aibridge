# GitHub Copilot (api.githubcopilot.com) — wire spec

Verdict first: **no Google login** — Copilot is a GitHub.com product. Auth is
the OAuth **device flow** (no browser cookie capture at all), which maps
perfectly onto aibridge's `anonymous: true` / `captureNoBrowser()` path (login
interacts via the terminal, not the browser). OpenAI-compatible chat endpoint
+ a second "Responses" wire for newer model families.

Primary sources (web-verified 2026-10-29):

- **dsh-plugin-subscriptions/copilot.d.ts** (npm, 2026) — constants, flows, endpoint
  selection, per-event id quirks; `Iv1.b507a08c87ecfe98` client id.
- **openclaw** native provider (issue #65556, closed as implemented) —
  `Copilot-Integration-Id: vscode-chat` + token machinery.
- **JD.SemanticKernel.Connectors.GitHubCopilot** docs — header shapes.
- **tales.fromprod.com** reverse-engineering post — flow history.

## 1. Device flow (the login)

1. `POST https://github.com/login/device/code` with
   `client_id=Iv1.b507a08c87ecfe98` → `device_code`, `user_code`, `verification_uri`
   (`https://github.com/login/device`), interval.
2. User opens the verification URL on ANY browser and types the code.
3. Poll `POST https://github.com/login/oauth/access_token` with client_id +
   device_code (+ `grant_type=urn:ietf:params:oauth:grant-type:device_code`)
   until `access_token` (long-lived GitHub OAuth token) or `slow_down`/`authorization_pending`.
   `Accept: application/json`.

## 2. GitHub token → Copilot API token (short-lived)

`GET https://api.github.com/copilot_internal/v2/token` with:

- `Authorization: Bearer <github oauth token>`
- `Copilot-Integration-Id: vscode-chat` (**required**; omitting yields a
  token that 400s on some models)
- `Editor-Version: vscode/1.107.0` (resolve live from
  `https://update.code.visualstudio.com/api/releases/stable` when possible —
  old versions get `401 IDE token expired`)
- `Editor-Plugin-Version: GithubCopilotChat/0.1` (or similar)
- `User-Agent: GitHubCopilotChat/0.1`

→ JSON: `{ token, expires_at, refresh_in_seconds, endpoints: { api, … },
tracking_id, sku, … }`. The `token` (~30 min TTL) is the Bearer for the API.
401 here ⇒ GitHub login dead / subscription missing — permanent, re-login.

Note: PATs (fine-grained with "Copilot Requests" permission) also work per
aider/openclaw docs, but classic `ghp_` PATs do NOT hit
`copilot_internal` reliably; the OAuth device token is the proven path.

## 3. Chat endpoints

- `POST https://api.githubcopilot.com/chat/completions` — OpenAI-compatible;
  stream-only preference (SSE, `data: {…}` frames + `data: [DONE]`).
- `POST https://api.githubcopilot.com/responses` — for model families whose
  catalog lists ONLY `/responses` (newer GPT families, e.g. gpt-5.6). Bodies
  follow the OpenAI Responses API; usage arrives on `response.completed`.
- `GET https://api.githubcopilot.com/models` — catalog with
  `endpoints: ["/chat/completions"…]`, vision flags, reasoning-effort lists.
  Route per model by the catalog entry.

## 4. Headers on API calls (all of them)

```
Authorization: Bearer <copilot api token>
Copilot-Integration-Id: vscode-chat
Openai-Organization: github-copilot
Openai-Intent: conversation-panel
Editor-Version: vscode/<live version>
Editor-Plugin-Version: copilot-chat/<ver>
User-Agent: GitHubCopilotChat/0.1
Content-Type: application/json
```

Trait quirks verified in the wild:

- Newer models reject legacy `max_tokens` ("Unsupported parameter") — send
  `max_completion_tokens`.
- `/chat/completions` rejects function-tools + `reasoning_effort` combined
  (HTTP 400 invalid_request_body, "use /v1/responses or set effort none") —
  aibridge sends no tools; plain conversation stays on /chat/completions.
- The Responses gateway mints a FRESH `item.id` per event (not stable) —
  correlator for aibridge's simple text streaming: use `output_index`.

## 5. aibridge mapping

- `anonymous: true`, `captureNoBrowser()`: runs the device code exchange,
  prints the user_code + verification URL to the CLI, polls until the token,
  exchanges for the Copilot token, stores BOTH (github token = refresh secret,
  copilot token = fast path) in the session store.
- `validate(auth)`: GET /models with the bearer (+ integration headers) —
  cheap; on 401 re-exchange; if the exchange itself 401s ⇒ AuthExpiredError.
- chat: fold system/history into one prompt (v1); stream /chat/completions;
  `data:` SSE frames → content chunks; usage from the final frame when present.

## 6. Risks

- Token TTL ~30 min ⇒ every call re-exchanges lazily when older than 25 min
  (store `copilotTokenExpiresAt` in session meta at capture; refresh in
  `chat()`/`validate()` on 401 or age).
- The device flow needs the user's terminal attention (code paste) — same UX
  as `gh auth login`, familiar to CLI users.
- No Google SSO involvement: mark this provider `anonymous` and SKIP it from
  the chrome-profile live-test batch.
