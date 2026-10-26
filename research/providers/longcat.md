# LongCat chat wire protocol (research)

Sources (code-verified from repo source + **live probe on 2026-10-26**):
- `kylinpoet/longcat2api` (Python, master): `longcat2api.py`, `README.md` — no-auth oversea path
- `JessonChan/longcat-web-api` (Go, master): `api/service.go`, `client` section of `api/openai.go`, `main.go`, `config/config.go`, `.env.example` — CN logged-in path

Everything below marked ✅ was confirmed against the live endpoint `POST https://longcat.chat/api/v1/chat-completion-oversea-V2`.

---

## 1. Request — oversea no-auth path (longcat2api)

**URL**: `POST https://longcat.chat/api/v1/chat-completion-oversea-V2` (no query params, no auth header). CN sibling: `POST /api/v1/chat-completion-V2` (needs SSO Cookie). Session client for CN: `POST /api/v1/session-create`.

**Headers** (repo `OVERSEA_HEADERS`, sent verbatim):
```http
Content-Type: application/json
X-Requested-With: XMLHttpRequest
X-Client-Language: zh
Accept: text/event-stream,application/json
User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36
Origin: https://longcat.chat
Referer: https://longcat.chat/t
```
- ✅ Works with NO Cookie, NO mtgsig/H5guard signature, NO session-create (explicit in py header comment "无需Cookie、无需mtgsig、无需session-create" + live probe succeeded with plain headers).
- `X-Client-Language` value is not load-bearing: Go repo uses `en`, Python uses `zh`.
- Unknown whether UA/X-Requested-With are strictly required server-side (never tested stripped). Send them anyway to be safe.

**Body** (exact repo shape that returned a live 200 SSE ✅):
```json
{
  "content": "hi",
  "agentId": "1",
  "messages": [
    {"role": "user", "events": [{"type": "userMsg", "content": "hi", "status": "FINISHED"}], "chatStatus": "FINISHED", "messageId": 1, "idType": "custom"},
    {"role": "assistant", "events": [], "chatStatus": "LOADING", "messageId": 2, "idType": "custom"}
  ],
  "reasonEnabled": 0,
  "searchEnabled": 0,
  "regenerate": 0
}
```
Key semantics:
- `content` (string): the prompt the model actually reads (the whole flattened conversation, see §4). ✅
- `messages`: **display scaffold only** — 2 entries, fixed shape: a `user` msg whose `events[0]` mirrors `content` (`type:"userMsg"`, `status:"FINISHED"`), then an `assistant` msg with `events:[]`, `chatStatus:"LOADING"` (placeholder while streaming). `messageId` 1/2, `idType:"custom"`. ✅ required: `{content:"hi"}` alone → HTTP 200 but `eventError` "服务出错啦，请稍后再试试。" `sensitive:true` `lastOne:true`. ✅ `agentId` is **optional** ("no-agentId" probe streamed fine; repo always sends `"1"`; agent "1" = default chat agent; reason/search toggles are body flags, not different agentIds).
- `reasonEnabled` / `searchEnabled` / `regenerate`: int 0/1 (boolean flags; reason = thinking stream). Always sent.

**Minimal verified body** (worked live, identical output for "apple" test):
```json
{"content":"say the word apple","messages":[{"role":"user","events":[{"type":"userMsg","content":"say the word apple","status":"FINISHED"}],"chatStatus":"FINISHED","messageId":1,"idType":"custom"},{"role":"assistant","events":[],"chatStatus":"LOADING","messageId":2,"idType":"custom"}],"reasonEnabled":0,"searchEnabled":0,"regenerate":0}
```

**curl example** ✅:
```bash
curl -N -X POST 'https://longcat.chat/api/v1/chat-completion-oversea-V2' \
  -H 'Content-Type: application/json' \
  -H 'X-Requested-With: XMLHttpRequest' \
  -H 'X-Client-Language: zh' \
  -H 'Accept: text/event-stream,application/json' \
  -H 'User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' \
  -H 'Origin: https://longcat.chat' \
  -H 'Referer: https://longcat.chat/t' \
  --data '{"content":"hi","agentId":"1","messages":[{"role":"user","events":[{"type":"userMsg","content":"hi","status":"FINISHED"}],"chatStatus":"FINISHED","messageId":1,"idType":"custom"},{"role":"assistant","events":[],"chatStatus":"LOADING","messageId":2,"idType":"custom"}],"reasonEnabled":0,"searchEnabled":0,"regenerate":0}'
```

## 2. SSE — oversea format (verified live ✅, parser in `parse_oversea_content_line`)

`data:`-only lines — **NO `event:` prefix lines, NO `data: ` space**, frames separated by `\n\n`:
```
data:{"id":null,"chunkIdx":null,"conversationId":"<uuid>","messageId":1,"parentId":0,"object":"chat.completion.chunk","created":0,"model":"LongCat-2.5-Preview-Agent","choices":null,"content":null,"reasonContent":null,"searchEnabled":false,"reasonEnabled":false,"title":null,"reasonStatus":null,"searchStatus":null,"contentStatus":null,"searchResults":null,"tokenInfo":null,"collectLocation":null,"clarify":null,"taskId":null,"loadingStatus":false,"event":{...},"events":null,"chatType":"chat","querySensitive":false,"delta":null,"toolName":null,"toolCallId":null,"lastOne":false,"sensitive":false}
```
The type discriminating payload is nested: `event:{eventId, type, ...}`. Types: `create`, `content`, `reason` (oversea thinking; CN uses `think` + `summary`), `common_search`/`general_search`/`local_life_search` (search; `content` = str or list of {title, snippet/content}), `finish`, `eventError`.

Event field shapes:
- `create`: `{"eventId","type":"create","responseId":"resp_<hex>","timestamp":<micros>}` — no text. ✅ live.
- `content` (assistant text Δ lives HERE): `{"eventId","type":"content","content":"<Δ text>","status":"PROCESSING"|"FINISHED","timestamp"}`. Live example ("apple" reply): two content events — first `"content":"apple"` status PROCESSING, then `"content":""` status FINISHED (terminator). Top-level `content`/`delta`/`choices` stay `null` — do **not** read top-level `content` on oversea stream; Δ = `event.content`, append-only (in reasoning mode multiple assistant `content` runs occur; repo treats all-but-last as preamble unless `finalContentX` from `finish` is used). ✅ live.
- `reason`: same Δ shape (`event.content`), → `reasoning_content`.
- `finish` (terminal): `{"eventId","type":"finish","finishType":"system"|"sensitive","usage":{"inputTokens":450,"outputTokens":2,"totalTokens":452},"finalContentX":"<full final text>","timestamp"}` + top-level `lastOne":true`. `finishType:"sensitive"` ⇒ content filter (blocked). `finalContentX` is the authoritative full answer; `usage` gives token counts (fallback `tokenInfo:{promptTokens,completionTokens,totalTokens}`). ✅ live.
- `eventError`: `{"eventId","type":"eventError","messageId":1,"subType":0,"content":"服务出错啦，请稍后再试试。","timestamp"}` (+ mirror in top-level `content`, `sensitive":true`, `lastOne":true`). ✅ live (sent when body was malformed/minimal-missing-messages).
- Heartbeats: none observed in any probe; parser ignores SSE comment lines (`:`-prefixed) defensively. No keepalive frame needed.
- Not present in these two repos: `systemError` event, in-stream code 401/456 bodies (those figures belong to other forks; 401 here is only an HTTP status = expired CN cookie in the Python caller). Generic error shapes are (a) `eventError` SSE event and (b) plain JSON `{"code":N,"message":"..","data":null}` with HTTP 200.
- Raw SSE block (✅ live capture, terminal frame):
```
data:{...,"conversationId":"5786469f-fc7f-4152-a305-2791d2108573","messageId":1,"object":"chat.completion.chunk","model":"LongCat-2.5-Preview-Agent",...,"event":{"eventId":"e4f51d43...","type":"content","content":"apple","status":"PROCESSING","timestamp":1793025479481000},...,"lastOne":false,"sensitive":false}

data:{...,"event":{"eventId":"05420ec5...","usage":{"inputTokens":450,"outputTokens":2,"totalTokens":452},"finalContentX":"apple","type":"finish","finishType":"system","timestamp":1793025479513000},...,"lastOne":true,"sensitive":false}

```

### CN SSE format (JessonChan, chat-completion-V2) — different schema
`data:`-prefixed JSON, sentinel `data: [DONE]` (with space) ends; NO event nesting; content is **cumulative** (full text so far, Go computes deltas itself):
```json
{"id":"","conversationId":"","messageId":1,"parentId":0,"object":"","created":0,"model":"","choices":[{"delta":{"role":"","content":"","reasoningContent":null,"functionCall":null},"index":0,"finishReason":""}],"content":"<cumulative>","reasonContent":"","searchEnabled":false,"reasonEnabled":false,"title":null,"reasonStatus":"","searchStatus":null,"contentStatus":"PROCESSING"|"FINISHED","searchResults":null,"tokenInfo":{"promptTokens":0,"completionTokens":0,"totalTokens":0,"hasTokens":true},"pluginInfo":null,"loadingStatus":false,"sensitive":false,"lastOne":false}
```
End signal: `lastOne:true` or `contentStatus=="FINISHED"` or `finishReason`.

## 3. Response codes / error handling

- ✅ Rate limit is **IP-level on oversea, very aggressive**: triggered after ~4 rapid calls; window >50s (a 50s-back probe was still limited; a ~95s-back probe passed). Shape (HTTP **200**, `content-type: application/json`): `{"code":429,"message":"操作太快啦，请稍后再试～","data":null}` — so even a "success" HTTP 200 must be body-checked for `code!=0`; Python retries on body-code 429 with 30s·2ⁿ backoff, and treats HTTP 429/401 statuses too (401 = CN cookie expired). Multi-turn hammering will 429 — must serialize/space calls.
- `{"code":501,"message":...}` (the observed generic-failure): same JSON family — any `code != 0` ⇒ error; wrong/undersized body also produced `eventError` "服务出错啦，请稍后再试试。" with `sensitive:true` (HTTP 200). Correct body ⇒ 200 `text/event-stream`.
- Success content-type: `text/event-stream`.
- No mtgsig/H5guard on chat calls (✅ plain headers passed); UA/Origin were sent but never tested absent.

## 4. Multi-turn / session

- **Oversea = stateless.** No session-create (✅ none used in live probes), response `conversationId` is fresh per call and is **not echoed back** in any form; there is no cookie/turn-id linkage.
- History mechanism (repo): flatten all OpenAI messages into ONE string put in `content`:
  `[System]\n...\n\n[User]\n...\n\n[Assistant]\n...\n\n[Tool Result: name]\n...`, joined by `\n\n`; assistant/tool turns are included in the flattening. `messages` stays the 2-entry scaffold each time. So "requires for history" = nothing special — just stuff the transcript into `content`.
- **CN = server-side session.** Wrapper must call `POST /api/v1/session-create` (`{"model":"","agentId":""}` → `code:0`, `data.conversationId`) before first chat of a conversation (Python variant sends `{"agentId":"1"}`), then per turn send only the **last** user message as `content` + the session's `conversationId`; system messages are dropped; wrapper fingerprints history to map reuse.

**CN request body** (JessonChan): `{"content","reasonEnabled","searchEnabled","regenerate","conversationId"}` (omit when empty); Python CN variant: `{"conversationId","agentId","content","reasonEnabled","searchEnabled","parentMessageId":0}`.

## 5. Tool calls (inline XML, both paths, from `detect_tool_calls`)

Model emits inside the normal text stream:
```xml
<tool_calls>
  <invoke name="get_weather">
    <parameter name="city">"Tokyo"</parameter>
    <parameter name="units">"c"</parameter>
  </invoke>
</tool_calls>
```
Regexes: `<tool_calls>\s*(.*?)\s*</tool_calls>` (DOTALL) → per block `<invoke\s+name\s*=\s*"([^"]+)"\s*>(.*?)</invoke>` → params `<parameter\s+name\s*=\s*"([^"]+)"\s*>(.*?)</parameter>`; param value JSON-parsed if valid else raw string; strip the XML from visible content, map to OpenAI `finish_reason:"tool_calls"`.

## 6. Rate limits / bans / IP sensitivity

- oversea endpoint: IP-level 429 (live ✅, aggressive at ~4 rapid calls, window between 50–95 s). Python persists body-code-429 retries at 30/60/120 s. README: "IP级限流（频繁请求会触发429）… 多IP轮转可提高吞吐". No observed hard bans. CN (cookie) mode "可能限流更宽松".
- Content policy: `finishType:"sensitive"` / CN `sensitive:true` flags censored turns (finish with no/empty text ⇒ content filter).
- Empty/garbled replies: upstream can return HTTP 200 with junk — Python retries empty output up to 2× (non-stream v3 logic), recommending serialization back-to-back.

## 7. JessonChan/longcat-web-api vs longcat2api (deltas)

| | longcat2api (oversea) | JessonChan (CN) |
|---|---|---|
| URL | `/api/v1/chat-completion-oversea-V2` | `/api/v1/chat-completion` + `/session-create` (env-override) |
| Auth | none | Cookie header `_lxsdk_cuid=…; passport_token_key=…; _lxsdk_s=…` (passport_token_key REQUIRED) |
| Session | none ✅ | session-create mandatory |
| History | flatten into `content` | server-side; send only last user msg + conversationId |
| Extra headers | — | `m-appkey: fe_com.sankuai.friday.fe.longcat`, `m-traceid: <unixnano>`, `accept-language: en,zh-Hans-CN;q=0.9,…`, full sec-ch-ua set (Chrome/133 Edg/133 macOS), `referrer-policy: strict-origin-when-cross-origin`, `Connection: keep-alive` |
| Stream frames | `data:{...}` nested `event{...}` Δ | `data: {...}` flat, cumulative `content`, `data: [DONE]` |
| End | `event.type=="finish"` + `lastOne` | `lastOne`/`contentStatus`/`finishReason` |
| reason | `event.type=="reason"` | `delta.reasoningContent` / `reasonContent` |
| 401 | generic | cookie expired |
| UA | Chrome/131 macOS | Chrome/133 Edg/133 macOS |
