# Tencent AI Studio / Hunyuan web (aistudio.tencent.ai) — live-verified wire spec

Verified live **2026-12-26** from a signed-in Brave profile (`--from-chrome 9222`):
model catalog, getuserinfo probe, create/chat/delete conversation flow, and a
streamed completion (`call tencent -p "Reply with exactly one word: pong"` →
`pong`).

## 1. Hosts & auth

- Web UI origin: `https://aistudio.tencent.ai` (cookie jar domain `.tencent.ai` /
  `.hy.tencent.ai`).
- API host: **`https://api.hy.tencent.ai`** — requests sent to
  `aistudio.tencent.ai/api/...` are answered by nginx 404/405. The SPA calls the
  `api.hy.tencent.ai` origin directly with credentials.

Cookies captured from the browser jar (merged by `--from-chrome`, including
httpOnly):

| Cookie | Notes |
|---|---|
| `hunyuan_token` | httpOnly session credential |
| `hunyuan_user` | user metadata |
| `hunyuan_source` | portal/source marker |

Common API headers:
```
accept: application/json, text/plain, */*
accept-language: en-US,en;q=0.9
origin: https://aistudio.tencent.ai
referer: https://aistudio.tencent.ai/
x-requested-with: XMLHttpRequest
x-source: web
```

Validate / session probe:
```
GET https://api.hy.tencent.ai/api/new-portal/getuserinfo
```
→ JSON with non-empty `userId`. 401/403 or `{error:{message}}` means the
session expired. This is also the browser-side `isLoggedIn` fetch.

## 2. Model catalog

The web app fetches its runtime catalog from the portal
(`/api/vision_platform/public/auditOpenAPI/model/modelTabInfo`). Live entries
exposed by the adapter:

```
hy4-flash-g (default), hy4-g, hunyuan-translation-pro-chat-g,
hunyuan-mt-7b-chat-g, hunyuan-mt-1.8b-chat-g
```

The chat body always sends the legacy `model: "gpt_175B_0404"`; the real model
selection travels in **`chatModelId`** and the agent is fixed to
`agentId: "HunyuanDefault"`.

## 3. Chat flow

1. **Allocate conversation id**
   ```
   POST https://api.hy.tencent.ai/api/new-portal/generate/id
   content-type: application/json
   {}
   ```
   → `{ "id": "<conversationId>" }`.

2. **Send message** (`POST /api/new-portal/chat/{conversationId}`, SSE):
   ```json
   {
     "model": "gpt_175B_0404",
     "prompt": "[System]\n...\n\n[User]\n...",
     "plugin": "Adaptive",
     "displayPrompt": "<last user prompt>",
     "displayPromptType": 1,
     "options": { "imageIntention": { "needIntentionModel": true, "backendUpdateFlag": 2 } },
     "targetLang": null,
     "targetLangLabel": null,
     "sourceLang": null,
     "sourceLangLabel": null,
     "translateModelList": [],
     "podcast": { "voices": [] },
     "effort": "no_think",
     "displayImageIntentionLabels": [],
     "multimedia": [],
     "agentId": "HunyuanDefault",
     "customParams": {
       "temperature": 0.9,
       "top_p": 1,
       "repetition_penalty": 1,
       "max_output_tokens": 65536
     },
     "supportHint": 1,
     "version": "v2",
     "chatModelId": "hy4-flash-g"
   }
   ```
   `effort` is `"high"` when `opts.thinking === true` (thought channel streams)
   and `"no_think"` otherwise. Below the default `temperature` is 0.9 unless
   the request overrides it.

   SSE frames:
   - `data: {"type":"thought","msg":"..."}` → reasoning delta
   - `data: {"type":"text","msg":"..."}` → content delta
   - `data: {"type":"meta", ...}` / `traceId` / `finish` → ignored
   - `data: {"type":"error", ...}` or `event: error` → ProviderRequestError
   - `data: [DONE]` terminates; `event: speech_type` lines are plain markers
     (`thought` / `text`) and are ignored.
   - Some errors arrive as JSON (HTTP 200 + `content-type: application/json`);
     `{error:{code:"401"|"999"}}` means auth expired.

3. **Cleanup** (best-effort, always runs after the stream):
   ```
   POST https://api.hy.tencent.ai/api/new-portal/chat/conversation/delete
   { "conversationId": "<conversationId>" }
   ```
   Keeps temporary chats out of the account's visible history.

## 4. Live verification

```powershell
node dist/cli.js login tencent --from-chrome 9222
node dist/cli.js call tencent -p "Reply with exactly one word: pong"   # → pong
```

Offline contract tests: `tests/tencent.test.ts` (msw fixtures replaying these
frames).

**Native multi-turn reuse (live-verified 2026-12-31):** skipping `generate/id`
and posting only the latest turn to `/api/new-portal/chat/{conversationId}`
retained Turn 1 context cleanly (`meta` returned a new `chatRecordId` under the
same `conversationId`; delete returned `200 {"code":200,"msg":"success"}`).
