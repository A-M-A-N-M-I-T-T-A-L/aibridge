# Vibes (vibes.ai) — reverse-engineered spec

Sources (verified Oct 2026): `mir-ashiq/VibesAI-api` @ main (PyPI `VibesAI-api` v1.5.0; README calls it "Meta's AI video creation studio"; 14 commits), `research/REVERSING_NOTES.md`, `research/sample_batch_response.json`, full `vibes_api/client.py` (4108 lines). MIT license. Method per REVERSING_NOTES: agent-browser cookie injection + network capture + regex-scan of 33 Next.js JS chunks (~3.8 MB) → 45+ endpoints, then curl probes.

**Site identity:** `https://vibes.ai` — Meta's AI video studio (not "Instagram Vibes"; login "currently requires a Meta/Facebook account"). Auth is vibe-specific **cookie-based auth**, NOT instagram `sessionid`; the OIDC chain uses Meta accounts.

## 1. AUTH

- **Single cookie**: `meta_session` (UUID-ish token, e.g. `e60e910a-242a-...-K54E` per README) + a second flag cookie. Exact session header built by `client.py _set_cookie()`:
```
Cookie: meta_session=<value>;cookie_ack=true
```
- Fixed headers on every request: `User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36`, `Accept: application/json`, `Referer: https://vibes.ai/`, `Origin: https://vibes.ai`. Bearer tokens: none. No extra CSRF header on normal calls (OAuth callback uses only `cookie_ack=true;oauth_csrf_token=<token>`).
- **Login flow OIDC** (`client.py` docstring + `_attempt_oidc_relogin()`): browser → `GET /api/meta-oidc/start` (302, sets `oauth_csrf_token` from Set-Cookie) → Meta OIDC on `auth.meta.com` (carry auth.meta.com cookies if silently re-logging: `"ps_n=1;datr=...;fs=...;locale=en_GB;ps_l=1"`) → code exchange at `auth.meta.ai/ecto` (`Location` contains `code=`) → redirect to vibes.ai callback → `Set-Cookie: meta_session=<value>`.
- **Validation/keep-alive**: web app polls `GET /api/auth/check-token` every 5 s and `GET /api/auth/me` every 30 s. Expiry ~30 min inactivity (~1 h observed active); **no sliding session** — regular responses do NOT rotate the cookie. On 401: web app silently re-runs OIDC.
- **User id** (for personality personalization/publish): no separate token needed; `Profile` id is in `GET /api/auth/me → .user` (`user.id` = `profileId` used by publish). = the `userId` in batch JSON.
- Rotation helper: `update_cookie()`, `Set-Cookie` intercept, optional background `GET /api/auth/me` every 25 min; auto-relogin via CDP browser at `http://localhost:9222` (needs `agent-browser`).

## 2. CORE REQUEST/RESPONSE

Base: `BASE_URL = "https://vibes.ai"`, all endpoints under `/api/`. Final-actions JSON errors surface as `{"error": {"code", "detail"|"title"|"message"}}` (parsed in `_check`); HTTP 400 for bad params; `GENERATION_FAILED` content-item `error` for server-side gen failures.

### Generation flow (two-step; all exact keys from `client.py`)
1. Client generates **UUID v7** (RFC 9562; 48-bit ms timestamp high bits — `_uuid_v7()` hand-rolled) → batch id `batch-<uuid_v7>`.
2. `POST /api/generation-batches` — body (t2v, 4 variations):
```json
{"id":"batch-019f66c6-9721-71a9-870a-76c5a8283505","type":"videos","prompt":"...","timestamp":1784049319000,"isComplete":false,"config":{...},"projectId":"<uuid>","content":[{"id":"<batchid>-content-0","type":"video","isLoading":true}, {"id":"<batchid>-content-1",...}] }   // keep 4 content items; image type = "image"
```
   → `{"batch": null, "id": "<batch_id>"}`. 1-second settle sleep recommended (avoids transient 500s on poll).
3. `POST /api/generate/videos` — body:
```json
{"batchId":"<batch_id>","inputs":[{"type":"prompt","value":P,"original_prompt":P,"config":{...}}],"config":{...}}
```
   → `{"success", "batchId", "videoGenEntIds", "needsPolling", "items":[{"id","imageUrl","isLoading"}]}`.
4. `GET /api/generation-batches/{id}` every 3 s until `batch.isComplete==true` (or `hasError`), 180 s timeout; or `GET /api/generation-batches/{id}/stream` (SSE, `data:` lines; `message` events carry `isComplete`, `items`, `upsell`).
5. `GET /api/download/video?id=<contentItemId>` streams MP4. Content item id regex `batch-{uuid}-content-{n}`.

**`config` keys** (t2v): `videoModel`, `imageModel`, `promptModel`, `resolution`, `aspectRatio`, `batchVariation`, `generationType`, `directGeneration:true`, plus optional `ingredients[]`/`createIngredients[]` (style/character/scene; go through `orefImageHandle`/`srefImageHandle`/`settingImageHandles` per README), `directPromptImageHandle` (i2v start frame; also `lastFrameOilHandle`/`lastFrameImageUrl`/`lastFrameImageEntId` for end frame), `moodboardCode`/`moodboardId`/`moodboard_name`/`moodboard_thumbnail_url`, `extendDirective`/`animateDirective`, `sourceVideoHandle`/`sourceVideoUrl`, `sourceContentItemIds`, `audioSourceEntId`. Images use same set with `generationType:"t2i"` and prompt under `image_prompt`.

**Enums/models** (`models.py`): AspectRatio `1:1` (1280×1280 img) / `9:16` (720×1280 default) / `16:9` (1280×720) — only ones server accepts, others → `GENERATION_FAILED`; Resolution `480p` (default) / `720p`; VideoModel `midjen-short` (t2v/i2v ~5 s clip), `midjen-extend` (extend), `midjen-video-edit` (v2v), `lipsync`, `midjen-lipsync-async/exp/direct`; ImageModel `midjen-base`; PromptModel `gemini-2.5-flash` (prompt enhancer); heygen engine `heygen` w/ `videoModel: "heygen-avatar-iv"`. GenerationType `t2v|t2i|i2v|extend|v2v|lipsync`. Special batch prefixes: `extend-<ms>-<hex8>`, `image2video-<ms>-<hex8>`, `video2video-<ms>-<hex8>`.

### Text chat (the "chat" surface for websession)
`POST /api/timeline/chat/stream` — **SSE**. Body (`timeline_chat` one-shot / `timeline_chat_multi_turn`):
```json
{"input":"add a 5 second sunset clip","instructions":"You are a creative timeline editing assistant for Vibes, a video creation tool...","tools":"[{\"type\":\"function\",\"name\":\"generate_image\",...}]","composition":{...}}
```
- `tools` is a **JSON-encoded string** of OpenAI function-calling style defs; defaults: `generate_image`, `generate_video`, `add_music`, `add_text_overlay` (+ 17 more listed in README: `update_text_overlay`, `resize_clip`, `move_clip`, `extend_timeline_to`, `delete_clip`, `delete_track`, `split_clip`, `duplicate_clip`, `set_fade`, `set_volume`, `set_speed`, `mute_track`, `rename_track`, `reorder_clips`, `generate_lipsync`, `create_ingredient_from_clip`).
- Multi-turn: replace `input` with `"messages":[{role:"user"|"assistant"|"tool", content?, toolCalls?, toolResults?, tool_call_id?, result?, success?}]` and add `"conversationId":"<id>"` (returned in `completed` event). Tool loop: assistant emits `tool_call` → execute → re-post with role `tool` message.
- Parser reads `data: <json>` lines only (`event:` lines ignored for this endpoint) with header `Accept: text/event-stream`. Event `type`s: `message_delta`, `message_done`, `tool_call` (has `call_id`), `tool_response`, `reasoning_delta`, `reasoning_done`, `completed` (carries `conversation_id`), `error`. Exact SSE byte sample not captured in repo (websubmit), contents UNVERIFIED — event names verified from parser/README `\r` mismatch none.

## Capture examples (curl)

```bash
# 1) create the batch shell
curl -X POST 'https://vibes.ai/api/generation-batches' \
  -H 'Cookie: meta_session=e60e910a-242a-4ea3-85c4-9a3f7ac57ff4-K54E;cookie_ack=true' \
  -H 'Accept: application/json' -H 'Origin: https://vibes.ai' -H 'Referer: https://vibes.ai/' \
  -H 'User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36' \
  -H 'Content-Type: application/json' \
  -d '{"id":"batch-019f66c6-9721-71a9-870a-76c5a8283505","type":"videos","prompt":"A serene mountain landscape at sunset","timestamp":1784049319000,"isComplete":false,"config":{"videoModel":"midjen-short","imageModel":"midjen-base","promptModel":"gemini-2.5-flash","resolution":"480p","aspectRatio":"9:16","batchVariation":true,"generationType":"t2v","directGeneration":true},"projectId":"34e00713-ec51-4b84-96dd-3344d965ec8c","content":[{"id":"batch-019f66c6-9721-71a9-870a-76c5a8283505-content-0","type":"video","isLoading":true},{"id":"batch-019f66c6-9721-71a9-870a-76c5a8283505-content-1","type":"video","isLoading":true},{"id":"batch-019f66c6-9721-71a9-870a-76c5a8283505-content-2","type":"video","isLoading":true},{"id":"batch-019f66c6-9721-71a9-870a-76c5a8283505-content-3","type":"video","isLoading":true}]}'
# → {"batch": null, "id": "batch-019f66c6-..."}
```
`POST /api/generate/videos` body (exact keys): `{"batchId":"<batch_id>","inputs":[{"type":"prompt","value":P,"original_prompt":P,"config":{<videoModel,imageModel,promptModel,resolution,aspectRatio,generationType>}}],"config":{<full config>}}`.

Example raw response — real captured batch (`research/sample_batch_response.json`, trimmed to one content item, 4-var t2v 9:16/480p, midjen-short + midjen-base + gemini-2.5-flash):
```json
{"batch":{"id":"batch-019f66c6-9721-71a9-870a-76c5a8283505","userId":"c24db9f3-151f-4247-a8b4-11a031f102c8","projectId":"34e00713-ec51-4b84-96dd-3344d965ec8c","type":"videos","prompt":"A serene mountain landscape at sunset, slow pan across the peaks, golden light","timestamp":"2026-07-15T17:15:19.000Z","isComplete":true,"hasError":false,"error":null,"canRetry":true,"config":{"imageModel":"midjen-base","resolution":"480p","videoModel":"midjen-short","aspectRatio":"9:16","promptModel":"gemini-2.5-flash","batchVariation":true,"generationType":"t2v","directGeneration":true},"systemPrompt":null,"bulkGenId":null,"generationStartTime":"2026-07-15T17:15:19.000Z","generationEndTime":"2026-07-15T17:15:51.000Z","creationContext":"legacy","content":[{"id":"batch-019f66c6-9721-71a9-870a-76c5a8283505-content-0","type":"videos","isLoading":false,"isFavorited":false,"data":"{\"videoGenEntId\":\"1177377092133342\",\"requestId\":\"www-c24db9f3-...-af84beb6-075e-4150-88aa-9ca1310b3362\",\"imageEntId\":\"1177377075466677\"}","imageUrl":"https://scontent-sin6-3.xx.fbcdn.net/o1/v/t6/f2/m421/AQMbD_...jpeg?_nc_cat=104&...&oe=6A7F180C","videoUrl":"https://video-sin6-3.xx.fbcdn.net/o1/v/t2/f2/m412/AQP7uTC7...mp4?_nc_cat=106&...efg=eyJ2ZW5jb2RlX3RhZyI6Inhwdl9wcm9ncmVzc2l2ZS5WSV9VU0VDQVNFX1BST0RVQ1RfVFlQRS4uQzMuNDY0LmRhc2hfaDI2NC1iYXNpYy1nZW4yXzcyMHAi...&oe=6A5D9D2F","videoHandle":null,"mediaEntId":"1177377092133342","prompt":"A serene mountain...","imagePrompt":"...","videoPrompt":"...","structuredOutput":{"metadata":{"dimensions":{"width":720,"height":1280},"aspectRatio":"9:16"}},"srefValues":null,"sourceContentItemIds":null,"hasUploadedAncestor":false,"error":null,"canRetry":false,"orderIndex":0}],"needsPolling":false}}
```
(Media URLs are signed fbcdn, `mediaEntId` numeric ids ~16-17 digits; `data` is a JSON-**string** with `videoGenEntId`/`requestId`/`imageEntId`. Note real `requestId` format `www-<userId>-<uuid>`.)
(Image URL pattern is `scontent-<region>.xx.fbcdn.net/o1/v/t6/...jpeg`; video is `video-<region>.xx.fbcdn.net/o1/v/t2/f2/m412/...mp4`.)

## Other capabilities
Rest (all under `https://vibes.ai/api/`, exact paths from client code): `GET/POST /api/projects` (+ `?limit&offset&sort&search`), `GET/PUT/DELETE /api/projects/{id}` (?deleteAssets=true), `POST /api/projects/{id}/duplicate`; `POST /api/generate/{videos,images,image-edit,prompts}`, `POST /api/animate/generate` (lipsync/heygen; body keys `imagePrompt, audioUrl, audioDurationMs(≥2000), script, engine, projectId`, optional `ingredients, aspectRatio, videoOrientation, musicTrack, customMotionPrompt, voiceId`); `GET/POST /api/studio/ingredients` + `DELETE /api/studio/ingredients/{id}`; `GET /api/studio/voices` (41 voices), `POST /api/studio/playai/tts` `{"text","voice":"play_ai_Marisol","outputFormat":"mp3"}` → `{"audioBase64","contentType"}`; `POST /api/upload-image` `{"image":"<b64>"}` → `{mediaEntId, imageUrl}`; multipart `POST /api/upload-media` (`file`+`filename`), `/api/upload-video-direct` (`video`), `/api/upload-audio-direct` (`audio`); `GET /api/media-library?limit=50&offset=0&type=&sort=&search=`; `GET /api/download/{video|png|type}?id=`; `GET/POST /api/meta-music...` (+ `POST /api/meta-music/oa-check` `{track_ids}`); `GET /api/sync[...]` and `GET /api/sync/stream?entityType=&entityId=` (SSE events `snapshot`,`update`,`bye` via `event:` lines); `POST /api/share-links` `{"entityType":"project","entityId":...}`; timeline MP4 render: `POST /api/projects/{id}/timeline/download` (sync) or `POST /api/projects/{id}/timeline/export-surfguard` → poll `GET .../export/{exportId}/status`; `POST /api/meta-graphql` `{"doc_id":"26515982254723441","variables":{"input":{...}}}` (e.g. UpdateIngredientMutation); upload limits: 12 images ≤10 MB each, prompt ≤10000 chars, music clip ≤60 s, short clip ≤9 s, images dims ≤4096; `parse_midjourney_params` supports `--sref --oref --sw --ow --seed --chaos --stylize --ar --v --niji --loop --raw --tile --turbo --relax --stealth --public --draft --video --fast --style`.

## Gotchas / rate limits / ban risk
1. `meta_session` fixed expiry (~30 min inactivity) → 401; no auto re-rotation (Silent via OIDC); observe "GENERATION_FAILED with quota detail"; 429s observed; client sets 60 s cooldown.
2. `429` rates on generation; successive 429s trigger 60 s cooldown (`_set_rate_limit_cooldown`); single `requests.Session` — parallelism means multiple clients + cookie rotation.
3. Endpoint transient **500**s right after batch create (race) — retry ×3 with linear backoff.
4. TTS `/api/studio/playai/tts` fails `403 Facebook expired access token` until server-side FB token auto-refresh (wait minutes).
5. Aspect ratio / resolution only 3 ways / 2; wrong value → `GENERATION_FAILED`; extend/v2v churn on old videos missing `videoHandle`; `download_video` content id must start `batch-` (server may add a timestamp suffix), idempotent `_uuid_v7` server derives time.
6. No public API, all private, changes at any time. No public evidence found in websearch of ban-on-abuse; **UNVERIFIED**.
- License: MIT. Other implementations: none found beyond `mir-ashiq/VibesAI-api` in search; **UNVERIFIED** whether others exist.

## Note for websession
`timeline_chat` uses `tools` as a JSON string (not an array!) — wraps OpenAI tool defs; best translucent-proxy is straightforward text: serialize one `message_delta` per SSE line to `delta.content` in standard OpenAI format; media gen flows are separate (batch+poll pattern with `data.videoUrl` final). SSE format sample (reconstructed from parser — exact bytes UNVERIFIED):
```
data: {"type":"message_delta","delta":"The sun clips the ridgeline at golden hour..."}
data: {"type":"tool_call","call_id":"call_9f2a8b41","name":"generate_video","args":{"prompt":"slow pan across the peaks; golden light","start_time":0,"end_time":5}}
data: {"type":"tool_response","name":"generate_video","content":{"imageUrl":"https://scontent-sin6-3.xx.fbcdn.net/...jpeg"}}
data: {"type":"completed","conversation_id":"e11130ed-4d32-54b2-9853-f9f04c38d725"}
```
