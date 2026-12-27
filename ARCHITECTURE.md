# aibridge: Architecture

> **Implementation note (2026-12-27).** Shipped as **`aibridge`** (`https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge`, default branch `master`). Wire-extension keys use `x_aibridge`, the control token header is `x-aibridge-token`, environment variables are `AIBRIDGE_HOME`, `AIBRIDGE_KEY`, and `AIBRIDGE_BROWSER_EXECUTABLE`, and CLI/config defaults standardize on port **8787** (`serve`, `start`, `open`, `config.yaml`). `--no-ui` hides `/ui` while keeping the REST/WS control plane.
>
> An open-source npm package that exposes AI chat websites (Qwen, DeepSeek, Z.ai, and others) as a local **OpenAI-compatible API**, with session handling, tool-call emulation, attachments, streaming, multi-account rate limiting, and an optional task orchestrator. Includes a TUI and a web dashboard.

---

## Table of contents

1. [Goals and non-goals](#1-goals-and-non-goals)
2. [System overview](#2-system-overview)
3. [Repository and package layout](#3-repository-and-package-layout)
4. [Provider adapter contract](#4-provider-adapter-contract)
5. [Request lifecycle](#5-request-lifecycle)
6. [Tool-call emulation](#6-tool-call-emulation)
7. [Session management, edit and revert](#7-session-management-edit-and-revert)
8. [Attachments: images and files in, files out](#8-attachments-images-and-files-in-files-out)
9. [Streaming](#9-streaming)
10. [Thinking / reasoning](#10-thinking--reasoning)
11. [Authentication and re-authentication](#11-authentication-and-re-authentication)
12. [Rate limits, health, and account pools](#12-rate-limits-health-and-account-pools)
13. [Task orchestrator (split and distribute)](#13-task-orchestrator-split-and-distribute)
14. [Control plane: TUI and web dashboard](#14-control-plane-tui-and-web-dashboard)
15. [Configuration](#15-configuration)
16. [Security](#16-security)
17. [Observability and error model](#17-observability-and-error-model)
18. [Testing and the conformance suite](#18-testing-and-the-conformance-suite)
19. [Roadmap](#19-roadmap)
20. [Risks and legal notes](#20-risks-and-legal-notes)

---

## 1. Goals and non-goals

### Goals

- Drop-in `/v1/chat/completions` (and `/v1/models`, optionally `/v1/responses`) that works with agent harnesses such as opencode, Cline, Aider, Continue, and the OpenAI SDKs.
- **Emulated tool calling** so a text-only web chat behaves like a function-calling model.
- Faithful **streaming**, **reasoning/thinking** output, **image and file inputs**, and **generated-file outputs**.
- **Stateful sessions** behind a stateless API, with support for edit, retry, and revert.
- **Painless auth**: browser-based login capture, automatic refresh, one-click re-auth.
- **Multi-account, multi-provider routing** with rate-limit awareness and failover.
- Optional **orchestrator** that splits large tasks across providers.
- First-class UX: a TUI and a web dashboard sharing one backend.

### Non-goals

- Bypassing paywalls or evading bans. The tool automates a user's own logged-in session; it should not ship anti-detection or captcha-solving features.
- Guaranteeing parity with paid APIs. Web UIs are undocumented and change; the design assumes breakage and makes it cheap to fix.
- Hosting as a public multi-tenant service. The default is single-user, localhost-only.

---

## 2. System overview

```mermaid
flowchart LR
    subgraph Clients["Clients"]
        H1["Agent harness<br/>opencode / Cline / Aider"]
        H2["OpenAI SDK scripts"]
        TUI["TUI<br/>Ink"]
        WEB["Web dashboard<br/>SPA"]
    end

    subgraph Daemon["aibridge daemon (Node.js)"]
        direction TB
        API["OpenAI-compatible HTTP layer<br/>/v1/chat/completions, /v1/models"]
        CTRL["Control API<br/>REST + WebSocket"]
        CORE["Core pipeline"]
        subgraph Core["Core services"]
            direction TB
            NORM["Request normalizer"]
            TOOLS["Tool-call emulation layer"]
            SESS["Session manager"]
            ATT["Attachment service"]
            ORCH["Orchestrator"]
            ROUTE["Router + rate limiter"]
            STREAM["Stream translator"]
        end
        VAULT[("Credential vault<br/>encrypted")]
        STORE[("State store<br/>SQLite")]
        AUTH["Auth manager"]
    end

    subgraph Providers["Provider adapters"]
        P1["Qwen"]
        P2["DeepSeek"]
        P3["Z.ai / GLM"]
        P4["Meta AI"]
        PN["..."]
    end

    subgraph Login["Login capture"]
        EXT["Browser extension"]
        PW["Playwright / CDP window"]
        MAN["Manual paste"]
    end

    SITES[("Provider websites")]

    H1 & H2 --> API
    TUI & WEB --> CTRL
    API --> CORE
    CORE --> NORM --> TOOLS --> SESS --> ORCH --> ROUTE
    ATT --- SESS
    ROUTE --> P1 & P2 & P3 & P4 & PN
    P1 & P2 & P3 & P4 & PN --> SITES
    P1 & P2 & P3 & P4 & PN -. raw events .-> STREAM
    STREAM -. OpenAI chunks .-> API
    AUTH <--> VAULT
    AUTH <--> Login
    Login -. cookies, tokens .-> AUTH
    ROUTE <--> AUTH
    SESS <--> STORE
    CTRL <--> AUTH
    CTRL <--> STORE
    CTRL <--> ROUTE
```

**Design principles**

1. **Provider-agnostic core, provider-specific adapters.** The adapter is the only code that knows about a website's endpoints. Everything else (tools, sessions, streaming, routing) is shared.
2. **Normalize in, normalize out.** Every request becomes an internal `ChatRequest`, every provider stream becomes an internal `ProviderEvent` stream, then the OpenAI layer serializes.
3. **Fail loudly and recoverably.** Every failure maps to a typed error with a recovery action (re-auth, retry, fail over).
4. **Local-first.** One daemon, one SQLite file, one encrypted vault, everything bound to `127.0.0.1`.

---

## 3. Repository and package layout

A monorepo (pnpm workspaces) published as several packages plus one umbrella CLI.

```
aibridge/
├─ packages/
│  ├─ core/               # types, pipeline, tool emulation, sessions, router
│  ├─ server/             # OpenAI-compatible HTTP layer + control API (Fastify/Hono)
│  ├─ providers/
│  │  ├─ qwen/
│  │  ├─ deepseek/
│  │  ├─ zai/
│  │  ├─ meta/
│  │  └─ _template/       # scaffold for new providers
│  ├─ auth/               # login capture, vault, refresh, re-auth state machine
│  ├─ orchestrator/       # planner, DAG executor, merge strategies
│  ├─ tui/                # Ink-based terminal UI
│  ├─ web/                # dashboard SPA (React/Svelte), served by the daemon
│  ├─ extension/          # optional browser extension for cookie/token capture
│  ├─ conformance/        # provider test harness + scripted agent loops
│  └─ cli/                # `aibridge` binary, wires everything together
├─ docs/
└─ package.json
```

Provider adapters are **separate packages** so that (a) users can install only what they use, (b) a broken adapter can be patched and released without touching the core, and (c) the community can publish third-party adapters (`aibridge-provider-*`) discovered via a naming convention.

---

## 4. Provider adapter contract

Every provider implements one interface. Capabilities are declared so the core knows what to emulate and what to delegate.

```ts
export interface ProviderAdapter {
  readonly id: string;                       // "qwen"
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;

  // --- auth ---
  auth: {
    loginSpec: LoginSpec;                    // URLs, cookie names, success predicate
    validate(cred: Credential): Promise<AuthStatus>;   // cheap probe call
    refresh?(cred: Credential): Promise<Credential>;   // if provider supports it
  };

  // --- models ---
  listModels(cred: Credential): Promise<ModelInfo[]>;

  // --- conversations ---
  createConversation(cred: Credential, opts: ConvOpts): Promise<ConversationHandle>;
  deleteConversation(cred: Credential, h: ConversationHandle): Promise<void>;

  // --- messaging ---
  sendMessage(
    cred: Credential,
    h: ConversationHandle,
    msg: OutboundMessage,                    // text + attachments + flags (think, search)
    signal: AbortSignal
  ): AsyncIterable<ProviderEvent>;

  // --- uploads / downloads ---
  uploadFile?(cred: Credential, file: FileInput): Promise<UploadedRef>;
  fetchGeneratedFile?(cred: Credential, ref: GeneratedFileRef): Promise<ReadableStream>;

  // --- rate limit hints ---
  parseRateLimit?(err: unknown): RateLimitInfo | null;
}

export interface ProviderCapabilities {
  nativeTools: boolean;                      // almost always false for web UIs
  images: boolean;
  files: boolean;
  maxFileBytes?: number;
  reasoning: "none" | "inline" | "separate-channel";
  messageTree: boolean;                      // supports parent_id / branching
  webSearchToggle: boolean;
  deepThinkToggle: boolean;
  contextTokens: number;                     // approximate usable window
  maxPromptChars?: number;
  conversationDeletion: boolean;
  concurrentChatsPerAccount: number;
}

export type ProviderEvent =
  | { type: "text-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "file"; ref: GeneratedFileRef }
  | { type: "search-result"; items: SearchHit[] }       // optional, for UI display
  | { type: "message-id"; id: string }                  // for message-tree providers
  | { type: "usage"; promptTokens?: number; completionTokens?: number }
  | { type: "done"; reason: "stop" | "length" | "filtered" }
  | { type: "error"; error: BridgeError };
```

**Why this shape works**

- `sendMessage` returns an `AsyncIterable`, so back-pressure and cancellation (`AbortSignal`) work naturally.
- `ProviderEvent` is a closed union. Websites differ wildly (SSE, WebSocket, chunked JSON, custom framing), but the adapter's only job is to translate them into this union.
- `capabilities` drives the core's decisions: no `reasoning` channel means thinking tags must be parsed from text; no `messageTree` means edit/revert uses replay, and so on.

---

## 5. Request lifecycle

End-to-end flow for a single `POST /v1/chat/completions` with tools and streaming.

```mermaid
sequenceDiagram
    autonumber
    participant H as Harness (opencode)
    participant A as API layer
    participant N as Normalizer
    participant T as Tool emulator
    participant S as Session manager
    participant R as Router
    participant P as Provider adapter
    participant W as Provider website

    H->>A: POST /v1/chat/completions (messages, tools, stream=true)
    A->>N: parse + validate
    N->>T: ChatRequest
    T->>T: render tool schemas into prompt<br/>convert role "tool" messages to text
    T->>S: PreparedRequest
    S->>S: prefix-hash lookup
    alt prefix matches an existing session
        S->>S: send only the delta messages
    else no match or diverged
        S->>S: create/fork conversation, replay or compact history
    end
    S->>R: need a provider + account
    R->>R: pick account (health, quota, affinity)
    R->>P: sendMessage(cred, handle, msg)
    P->>W: provider-specific HTTP/WS call
    W-->>P: raw stream
    P-->>T: ProviderEvent stream
    T->>T: incremental parser<br/>(text / tool-call / reasoning)
    T-->>A: normalized deltas
    A-->>H: SSE chunks (delta.content, delta.tool_calls, ...)
    T->>S: record assistant turn, update hashes
    A-->>H: final chunk (finish_reason) + [DONE]
```

**Pipeline stages (in order)**

| # | Stage | Responsibility |
|---|-------|----------------|
| 1 | Normalizer | Validate schema, coerce legacy formats (`functions`, `function_call`), resolve model alias to `provider/model`. |
| 2 | Attachment service | Extract `image_url` and file parts, upload if needed, replace with provider refs. |
| 3 | Tool emulator | Inject tool schemas and protocol prompt, rewrite tool results to text. |
| 4 | Session manager | Map the stateless request to a stateful conversation. |
| 5 | Orchestrator (optional) | Decide whether to fan out. |
| 6 | Router | Pick provider and account; enforce rate limits. |
| 7 | Adapter | Talk to the website. |
| 8 | Stream translator | Provider events to OpenAI chunks. |
| 9 | Recorder | Persist turn, usage estimate, metrics. |

---

## 6. Tool-call emulation

This is the heart of the project. A web chat only exchanges text, so we teach the model a **text protocol** for calling tools and translate it to and from OpenAI's structured format.

### 6.1 Protocol

Prompt injection (rendered per request, placed in the first user message or a leading "system" block, depending on provider behavior):

```
You can call tools. To call one or more tools, reply with ONLY blocks in this exact format
and nothing after them:

<tool_call>
{"name": "<tool_name>", "arguments": { ... valid JSON ... }}
</tool_call>

Rules:
- Arguments must be valid JSON matching the schema.
- Do not wrap blocks in markdown code fences.
- After emitting tool calls, stop and wait for results.
- If no tool is needed, answer normally.

Available tools:
<tool name="read_file">{ "description": "...", "parameters": { ...JSON Schema... } }</tool>
...
```

Tool results from the harness (`role: "tool"`) are rewritten as:

```
<tool_result id="call_abc123" name="read_file">
...content...
</tool_result>
```

> **Per-provider tuning.** Format choice (XML-tagged JSON vs. fenced JSON vs. a compact DSL) lives in a **profile** per provider/model, discovered by the conformance suite (see section 18). Some models obey XML tags better than JSON fences; profiles let you pin the best one.

### 6.2 Conversion flow

```mermaid
flowchart TD
    A["Incoming OpenAI request<br/>tools[], tool_choice, messages[]"] --> B{"tools present?"}
    B -- no --> Z["Pass through as plain chat"]
    B -- yes --> C["Select protocol profile<br/>for provider + model"]
    C --> D["Render tool schemas<br/>(trim descriptions if prompt too large)"]
    D --> E["Rewrite history:<br/>assistant tool_calls to tool_call blocks<br/>role tool to tool_result blocks"]
    E --> F["Apply tool_choice<br/>(none / auto / required / named)"]
    F --> G["Send to provider"]
    G --> H["Incremental stream parser"]
    H --> I{"tool_call block<br/>completed?"}
    I -- no --> J["Emit delta.content"]
    I -- yes --> K["Validate JSON against schema"]
    K -- valid --> L["Emit delta.tool_calls<br/>finish_reason = tool_calls"]
    K -- invalid --> M["Repair attempt"]
    M -- fixed --> L
    M -- failed --> N["Auto-retry with corrective prompt<br/>(max N)"]
    N -- still failing --> O["Return text + warning header<br/>or typed error"]
```

### 6.3 Streaming parser (state machine)

Tool calls arrive token by token, so the parser must never leak half a tag as user-visible text and never hold back normal text longer than necessary.

```mermaid
stateDiagram-v2
    [*] --> TEXT
    TEXT --> MAYBE_OPEN: sees "<" that could start a tag
    MAYBE_OPEN --> TEXT: prefix cannot match "<tool_call>"<br/>(flush held chars as text)
    MAYBE_OPEN --> IN_CALL: full "<tool_call>" matched
    IN_CALL --> MAYBE_CLOSE: sees "<"
    MAYBE_CLOSE --> IN_CALL: not "</tool_call>"
    MAYBE_CLOSE --> CALL_DONE: "</tool_call>" matched
    CALL_DONE --> TEXT: more text follows (rare)
    CALL_DONE --> EMIT: end of stream
    EMIT --> [*]
```

Implementation notes:

- **Hold-back buffer.** Keep at most `len("<tool_call>") - 1` characters pending while in `MAYBE_OPEN`. Everything before is flushed immediately.
- **Streaming arguments.** For good UX, stream `tool_calls[i].function.arguments` incrementally while inside `IN_CALL`. Because the name must come first, parse `"name"` as soon as it is complete, emit the `tool_calls[i]` header chunk, then forward argument characters. If this proves flaky for a provider, fall back to buffer-then-emit (set `streamToolArgs: false` in the profile).
- **Multiple calls.** Support several `<tool_call>` blocks per turn (`parallel_tool_calls`). Index them 0..n.
- **Fence tolerance.** Models often wrap output in ```` ```json ````. The parser strips fences inside call blocks and also accepts a bare JSON object whose `name` matches a known tool as a last-resort heuristic (profile-gated, since it risks false positives).
- **Idempotent IDs.** Generate `call_<nanoid>` IDs and remember them so subsequent `role: "tool"` messages map back.

### 6.4 Validation and repair

1. JSON parse. If it fails, try cheap repairs (trailing commas, single quotes, unescaped newlines in strings, truncated closing braces).
2. Validate against the tool's JSON Schema (Ajv). Coerce obvious type mismatches (`"5"` to `5`) when the schema says number.
3. Unknown tool name: fuzzy match (case, underscores vs. hyphens). If still unknown, treat as a model error and trigger a **corrective turn**: send a hidden message such as "You called `x`, which does not exist. Available: ... Retry." The retry is invisible to the harness.
4. Cap retries (default 2) and surface a clean error if exhausted.

### 6.5 Oversized tool sets

Harnesses may send 20-40 tools with long descriptions, which can blow past a website's input limit.

- **Tiered rendering:** full schema for the N most relevant tools, name plus one-line description for the rest, with a built-in `describe_tool(name)` meta-tool the model can call to expand one. The bridge resolves `describe_tool` itself and never exposes it to the harness.
- **Prompt caching by reference:** since the tool block is identical across turns, keep it in the conversation's first message and don't resend it when continuing an existing session (see section 7).

### 6.6 `tool_choice` handling

| `tool_choice` | Emulation |
|---|---|
| `"none"` | Don't inject the protocol; strip tool history to plain text. |
| `"auto"` | Default protocol prompt. |
| `"required"` | Add "You MUST call at least one tool." If the reply has none, auto-retry once. |
| `{function: {name}}` | Add "You MUST call `name`." and validate. |

---

## 7. Session management, edit and revert

OpenAI-style requests are **stateless**: every call includes the full history. Websites are **stateful**: a conversation lives server-side. The session manager bridges the two.

### 7.1 Data model

```mermaid
erDiagram
    SESSION ||--o{ TURN : contains
    SESSION }o--|| ACCOUNT : "owned by"
    SESSION {
        string id
        string provider
        string account_id
        string remote_conversation_id
        string last_remote_message_id
        string prefix_hash
        int    token_estimate
        datetime last_used
        string status
    }
    TURN {
        int    idx
        string role
        string content_hash
        string remote_message_id
        string cumulative_hash
    }
    ACCOUNT {
        string id
        string provider
        string label
        string auth_status
    }
```

`cumulative_hash[i] = H(cumulative_hash[i-1] || canonical(message[i]))`. This lets us find the longest common prefix between an incoming request and any stored session in O(n).

**Canonicalization matters.** Before hashing, normalize whitespace, strip harness-injected volatile content (timestamps, "current directory" banners) according to a configurable ignore list, and hash tool results by content. Otherwise cosmetic drift causes constant cache misses.

### 7.2 Matching algorithm

```mermaid
flowchart TD
    A["Incoming messages M[0..n]"] --> B["Compute cumulative hashes"]
    B --> C["Query sessions where the stored prefix_hash<br/>is a prefix of the incoming hash chain"]
    C --> D{"Match found?"}
    D -- "exact (all stored turns match, new turns appended)" --> E["CONTINUE<br/>send only new messages"]
    D -- "partial (diverges at turn k)" --> F{"Provider supports<br/>message tree?"}
    D -- none --> G["NEW<br/>create conversation, replay history"]
    F -- yes --> H["FORK<br/>branch from remote message at turn k-1"]
    F -- no --> I{"k small vs. n?"}
    I -- "diverged early" --> G
    I -- "diverged late" --> J["REPLAY-TAIL<br/>new conversation seeded with a<br/>compacted summary + last turns"]
    E --> K["Update session, append turns"]
    H --> K
    G --> K
    J --> K
```

### 7.3 Behaviors the harness will trigger

| Harness action | What arrives | Bridge behavior |
|---|---|---|
| Normal next turn | Prior history + 1 new user message | `CONTINUE`: send only the delta. |
| Tool-result turn | Prior history + assistant tool_calls + tool results | `CONTINUE`: send tool results as one `tool_result` message. |
| **Retry / regenerate** | Same history minus the last assistant reply | Divergence at the last turn. With a message tree: fork from the previous user message. Without: new conversation, replay. |
| **Edit an earlier message** | Divergence at turn k | `FORK` or `REPLAY-TAIL` as above. |
| **Revert / undo** | History truncated | Same as edit: longest-prefix match, then fork from that point. |
| **Context compaction** (harness summarizes old turns) | Completely different early history | No prefix match. Replay compacted history into a new conversation; keep the old session around briefly in case the harness rolls back. |
| Parallel subagents in one harness | Several concurrent histories | Independent sessions; the router enforces per-account concurrency (see section 12). |

### 7.4 Session lifecycle and cleanup

- **TTL and LRU.** Sessions idle beyond a TTL (default 2h) are closed; at most N sessions stay open per account.
- **Remote deletion.** If `conversationDeletion` is supported, delete the remote chat on close to avoid cluttering the user's history. This is configurable (`keepRemoteHistory: true/false`) because some users want the chats visible on the site.
- **Naming.** Tag remote conversations (`[aibridge] <harness> <short-id>`) so users can recognize and bulk-clean them from the dashboard.
- **Size guard.** If `token_estimate` approaches the provider window, trigger **compaction**: ask the model (or a cheaper provider) to summarize the oldest N turns, then start a fresh conversation seeded with the summary. This is bridge-level compaction and is distinct from the harness's own.

### 7.5 Fork strategy for providers without message trees

```mermaid
flowchart LR
    subgraph old["Old session"]
        o1["T1"] --> o2["T2"] --> o3["T3"] --> o4["T4 (discarded)"]
    end
    subgraph new["New session"]
        n1["Seed: T1..T3 rendered as a<br/>transcript in one message"] --> n2["T3'"]
    end
    o3 -. "diverge after T3" .-> n1
```

The seed message is a single, clearly delimited transcript (`<conversation_so_far>…</conversation_so_far>`) followed by an instruction to continue. One big message is far faster than replaying N turns sequentially.

---

## 8. Attachments: images and files in, files out

### 8.1 Inbound

OpenAI messages may contain:

- `{"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}` or an `http(s)` URL
- file parts (Responses API `input_file`, or harness-specific conventions)
- large text blobs that exceed the provider's prompt limit

```mermaid
flowchart TD
    A["Message content parts"] --> B{"Part type"}
    B -- text --> T["Keep as text"]
    B -- image_url --> C{"Provider supports images?"}
    B -- file --> D{"Provider supports files?"}
    B -- "oversize text" --> O["Treat as virtual file"]
    C -- yes --> E["Decode data URI or fetch URL<br/>validate type + size<br/>downscale/recompress if needed"]
    C -- no --> F{"Fallback policy"}
    F -- "route to vision-capable provider" --> G["Reroute (or call a helper model<br/>for a text description)"]
    F -- reject --> H["400 unsupported_modality"]
    D -- yes --> E2["Validate type + size"]
    D -- no --> I["Inline as text if text-like<br/>else reject or reroute"]
    O --> D
    E --> U["adapter.uploadFile()"]
    E2 --> U
    U --> V["Upload ref (cached by SHA-256)"]
    V --> W["Attach ref to outbound message"]
    G --> W
    I --> W
```

Details:

- **Content-addressed upload cache** keyed by SHA-256 plus account. A harness resends the same image each turn; upload once, reuse the remote file ID for the lifetime of the session.
- **Provider-specific upload flows** are hidden in `uploadFile`. Many sites use a multi-step flow (request a signed URL, `PUT` to object storage, then confirm or reference the ID in the message). The adapter hides this.
- **Limits.** Enforce `maxFileBytes`, MIME allowlists, and image dimension limits from capabilities. Downscale oversized images with `sharp` before upload.
- **Vision fallback.** If the target model can't see images but the task needs it, the router can reroute that single turn to a vision-capable provider, or (opt-in) caption the image with one and pass the caption on as text.
- **Large pasted text.** Harnesses may inline entire files (hundreds of KB) in prompts. If over `maxPromptChars`, convert to a virtual `.txt` upload and replace the inline text with a reference, if the provider's file reader is trustworthy; otherwise chunk and summarize.
- **Temp storage.** Binary payloads live in a size-capped temp directory (LRU eviction), never in SQLite.

### 8.2 Outbound (generated files and images)

Providers may return images (generated), documents (PDF/DOCX/PPTX), or "artifacts" and code blocks. OpenAI chat completions has no standard slot for these, so the bridge needs a convention.

```mermaid
flowchart LR
    A["Provider event: file"] --> B["Download via adapter.fetchGeneratedFile()"]
    B --> C["Store in local blob store<br/>(content-addressed)"]
    C --> D{"Response mode"}
    D -- "images, inline" --> E["Markdown image with data URI<br/>or http://127.0.0.1:PORT/files/ID"]
    D -- "documents" --> F["Link in text +<br/>x_aibridge.files[] metadata"]
    D -- "harness has file-write tools" --> G["Optional: return as a tool_call<br/>(write_file) using content"]
    C --> H["Dashboard Files tab<br/>(preview, download, open folder)"]
```

Conventions:

- `choices[0].message.content` gets a Markdown link or image to a local file URL (works in most harness renderers).
- A non-standard `x_aibridge` extension field carries structured metadata (`files: [{id, name, mime, size, url}]`). Standard clients ignore it; clients that care can read it.
- A **file-serving route** (`/files/:id`) on the local daemon with unguessable IDs, restricted to localhost.
- **Expiring remote URLs.** Download immediately; provider URLs are often short-lived and tied to the session cookie.
- **Code artifacts.** If the site returns code in a side panel ("artifact"), the adapter normalizes it into a fenced block in `text-delta` so harnesses that apply diffs from the response still work.

---

## 9. Streaming

Providers use different transports. The adapter hides this; the core only sees `ProviderEvent`.

```mermaid
flowchart LR
    subgraph prov["Provider transports"]
        s1["SSE"]
        s2["WebSocket"]
        s3["Chunked JSON / NDJSON"]
        s4["Polling<br/>(rare)"]
    end
    s1 & s2 & s3 & s4 --> AD["Adapter decoders"]
    AD --> EV["ProviderEvent stream"]
    EV --> RP["Reasoning/tool parser"]
    RP --> CH["OpenAI chunk builder"]
    CH --> SSE["SSE writer<br/>data: {...}\n\n"]
    SSE --> CL["Client"]
    CL -. "disconnect" .-> AB["AbortController"]
    AB -. cancels .-> AD
```

**Key behaviors**

- **Cumulative vs. delta payloads.** Many sites send the *entire text so far* in each event, not just the delta. Adapters must diff against the previous snapshot and emit true deltas.
- **Chunk shape.** First chunk carries `role: "assistant"`. Then `delta.content`, `delta.reasoning_content` (see section 10), `delta.tool_calls`. Final chunk has `finish_reason` and (if `stream_options.include_usage`) a `usage` chunk, then `data: [DONE]`.
- **Non-streaming requests.** Run the same pipeline, accumulate, and return one JSON body. Always stream from the provider internally; it simplifies timeouts and cancellation.
- **Keep-alive.** Send SSE comment lines (`: ping`) every 10-15 s during long "thinking" phases so proxies and clients don't time out.
- **Cancellation.** Client disconnect aborts the upstream request, and if the provider supports a "stop generating" endpoint, the adapter calls it, so the account is not left busy.
- **Stall detection.** If no upstream bytes arrive for `stallTimeoutMs`, abort and apply the retry policy (section 12). Only auto-retry if no content has been sent to the client yet, or if the retry can resume cleanly. Never silently splice two different generations.
- **Backpressure.** Respect `res.write()` return values; pause the upstream reader when the client is slow.
- **Finish reasons.** Map provider stop signals to `stop`, `length`, `tool_calls`, `content_filter`. If the site cuts off mid-answer due to length, emit `length` so the harness can ask for continuation.
- **Usage estimation.** Count tokens locally with a tokenizer (`tiktoken`-compatible, or provider-specific if available) and mark usage as estimated (`x_aibridge.usage_estimated: true`).

---

## 10. Thinking / reasoning

Reasoning-capable web models expose thinking in three ways. The adapter normalizes all three into `reasoning-delta` events.

| Provider behavior | Adapter strategy |
|---|---|
| Separate channel or field in the stream | Map directly to `reasoning-delta`. |
| Inline tags in text (`<think>...</think>`) | The stream parser (same family as the tool parser) splits tags out of text. |
| Collapsed summary only | Emit as a single `reasoning-delta` at the end, or drop; expose a config flag. |

**Output to the client**

- Default: `delta.reasoning_content` (the de facto convention used by DeepSeek-style APIs and understood by many harnesses).
- Option `reasoning: "inline"`: wrap in `<think>` tags inside `content` for clients that only render content.
- Option `reasoning: "hidden"`: drop it entirely.
- Never let reasoning text leak into the tool-call parser. Parse reasoning first, then tool calls on the remaining text. If a model "thinks out loud" about tool calls inside `<think>`, ignore those.

**Controlling thinking**

- Map OpenAI's `reasoning_effort` (and model aliases like `qwen-max:thinking`) to the site's "deep thinking" toggle and, where available, a thinking-budget parameter.
- **Auto mode:** enable thinking for planner-style turns (first turn of a task, after errors) and disable it for simple tool-result follow-ups to save time and quota. This is a policy hook, configurable per model alias.

**History hygiene.** When replaying history to a provider, strip prior reasoning blocks. They waste tokens and some sites reject or get confused by them.

---

## 11. Authentication and re-authentication

Auth is the biggest source of user friction and breakage, so it gets its own subsystem and its own UX.

### 11.1 Credential types

```ts
type Credential = {
  providerId: string;
  accountId: string;
  kind: "cookies" | "bearer" | "mixed";
  cookies?: Cookie[];                 // incl. HttpOnly ones (captured via CDP/extension)
  headers?: Record<string,string>;    // e.g. Authorization, x-* tokens, device IDs
  localStorage?: Record<string,string>;// some sites keep tokens here
  fingerprint?: { userAgent: string; acceptLanguage: string; ... };
  capturedAt: number;
  expiresAt?: number;                 // best effort
  meta?: Record<string,unknown>;
};
```

Pinning the **User-Agent and a consistent set of headers** captured at login matters: some sites bind tokens to the browser fingerprint.

### 11.2 Capture methods

```mermaid
flowchart TD
    A["User picks 'Add account: Qwen'"] --> B{"Capture method"}
    B -- "1. Managed browser window (default)" --> C["Daemon launches Chromium via Playwright<br/>with a dedicated profile dir"]
    B -- "2. Browser extension" --> D["User logs in with their normal browser;<br/>extension sends cookies/tokens to localhost"]
    B -- "3. Manual paste (fallback)" --> E["User pastes cookie header / token<br/>from DevTools; guided with screenshots"]
    C --> F["Watch for login-success predicate<br/>(URL pattern, cookie present, API probe 200)"]
    D --> F
    E --> F
    F --> G["Validate with adapter.auth.validate()"]
    G -- ok --> H["Encrypt + store in vault"]
    G -- fail --> I["Show reason, offer retry or switch method"]
```

**Method 1: managed browser (recommended default)**

- Auto-detected installed Chromium-family browser (Chrome, Brave, Edge, Chromium, Vivaldi, or `AIBRIDGE_BROWSER_EXECUTABLE`) driven via Playwright or raw CDP opens the provider's login URL in a **persistent profile** stored under `~/.aibridge/profiles/<provider>/<account>` — no separate Playwright browser download is required.
- The user logs in normally (password, Google/Apple SSO, 2FA, captcha). The bridge never sees the password; it only observes cookies and request headers via CDP.
- Success is detected by a per-provider **login spec**:

```ts
loginSpec: {
  startUrl: "https://chat.example.com/auth",
  successWhen: [
    { cookiePresent: "token" },
    { urlMatches: /\/chat/ },
    { probe: { url: "/api/me", expectStatus: 200 } }
  ],
  captureHeadersFrom: /\/api\/chat\/completions/,   // sniff a real request for header shapes
  captureLocalStorageKeys: ["token", "device_id"]
}
```

- **Redirect/callback handling.** For SSO flows that redirect through third parties (Google, GitHub, Apple), the managed window simply follows the browser flow; the spec's success predicate only watches for arrival on the provider's authenticated domain. No custom OAuth client is needed. If a provider offers a true OAuth redirect to `http://127.0.0.1:PORT/callback`, the daemon exposes that route and the adapter exchanges the code.
- Because the profile is persistent, the browser itself keeps the user logged in. Re-auth is often just "reopen the window and re-capture."

**Method 2: browser extension**

- Small MV3 extension, **only active on allowlisted provider domains**, which captures cookies (`chrome.cookies`) and relevant headers (`webRequest`) and posts them to `http://127.0.0.1:PORT/capture` with a one-time pairing token shown in the TUI or dashboard.
- Best for users who dislike a second browser window or whose login needs their real browser profile (corporate SSO, passkeys).
- Also enables **passive refresh**: while the user browses the site normally, the extension can push rotated cookies to the daemon so sessions never expire from the daemon's perspective.

**Method 3: manual paste**

- Guided form: "Open DevTools, go to Application, Cookies, copy these N values." The adapter's `loginSpec` lists exactly what to ask for. Lowest tech, highest reliability.

### 11.3 Auth state machine

```mermaid
stateDiagram-v2
    [*] --> UNCONFIGURED
    UNCONFIGURED --> CAPTURING: user starts login
    CAPTURING --> ACTIVE: validate ok
    CAPTURING --> UNCONFIGURED: cancelled / failed
    ACTIVE --> REFRESHING: expiry near or 401 soft-fail
    REFRESHING --> ACTIVE: refresh ok
    REFRESHING --> EXPIRED: refresh failed
    ACTIVE --> EXPIRED: 401/403 on live request
    ACTIVE --> CHALLENGED: captcha / bot check / PoW required
    CHALLENGED --> ACTIVE: solved in managed browser
    CHALLENGED --> EXPIRED: unresolved
    EXPIRED --> RECAPTURING: user clicks Re-auth (or auto-prompt)
    RECAPTURING --> ACTIVE: validate ok
    RECAPTURING --> EXPIRED: failed
    ACTIVE --> DISABLED: user disables / repeated bans
    DISABLED --> ACTIVE: user enables
```

### 11.4 Making re-auth effortless

```mermaid
sequenceDiagram
    autonumber
    participant H as Harness
    participant R as Router
    participant A as Auth manager
    participant UI as TUI / Web dashboard
    participant U as User
    participant B as Managed browser

    H->>R: request
    R->>R: provider returns 401 / login redirect
    R->>A: markExpired(account)
    A->>A: try silent refresh (refresh token, cookie rotation, keepalive ping)
    alt silent refresh works
        A-->>R: new credential
        R->>R: retry request transparently
    else needs the user
        A->>R: fail over to another healthy account/provider if configured
        R-->>H: continues on fallback (or 503 with Retry-After)
        A-->>UI: event: auth.expired {provider, account}
        UI-->>U: toast + "Re-authenticate" button<br/>OS notification (optional)
        U->>UI: click
        UI->>A: startRecapture(account)
        A->>B: open profile (already logged in often)
        B-->>A: cookies/headers
        A->>A: validate, store, mark ACTIVE
        A-->>UI: auth.active
    end
```

**Resilience features**

- **Proactive keepalive.** For providers with idle expiry, a lightweight authenticated ping (for example, a profile fetch) runs on a schedule with jitter.
- **Health probe on startup and on a timer** (`validate()` is cheap and read-only). Dashboard shows green/amber/red per account.
- **Cookie rotation capture.** Persist `Set-Cookie` updates from every response back into the vault.
- **Drift detection.** If a previously working endpoint starts returning unexpected shapes (schema check on the first event), mark the provider `DEGRADED` with a "provider may have changed; update adapter" message and link to the issue tracker, rather than returning garbage to the harness.
- **Challenge handling.** If the site presents a captcha or bot check, the adapter raises `CHALLENGE_REQUIRED`. The daemon opens the managed browser to the relevant page so the *user* completes it, then resumes. No automated solving.
- **Proof-of-work challenges.** Some sites (DeepSeek's web client uses one, as noted earlier) require computing a challenge before each request. Treat these as adapter-internal: implement the algorithm in the adapter (WASM or Node worker), which is a legitimate protocol step rather than evasion. Keep it in a worker thread so it never blocks the event loop.
- **Auth-change hooks.** If the user logs out elsewhere or changes their password, the next `validate()` fails and the flow above runs. Nothing special is needed beyond clear status in the UI.

---

## 12. Rate limits, health, and account pools

### 12.1 Concepts

- **Account**: one logged-in identity on one provider.
- **Pool**: all accounts for a provider (and optionally a *group* spanning providers with equivalent capabilities, for example "strong-coder": Qwen max, DeepSeek, GLM).
- **Limits**: per-account concurrency, requests per minute, daily message quotas, and context/length limits. Website limits are usually undocumented and sometimes dynamic, so the system **learns** them.

### 12.2 Limiter design

```mermaid
flowchart TD
    A["Request needs a slot"] --> B["Candidate accounts<br/>(filter: capability, auth ACTIVE, model access)"]
    B --> C["Score each:<br/>• remaining quota estimate<br/>• current in-flight vs. concurrency cap<br/>• recent error rate / latency EWMA<br/>• session affinity bonus<br/>• user priority weights"]
    C --> D{"Any account under limits?"}
    D -- yes --> E["Acquire token bucket + concurrency semaphore"]
    E --> F["Dispatch"]
    D -- no --> G{"Queue policy"}
    G -- "wait (default, bounded)" --> H["Priority queue<br/>interactive > background<br/>emit SSE keep-alive while waiting"]
    G -- failover --> I["Try equivalent model on another provider"]
    G -- fail-fast --> J["429 + Retry-After"]
    H --> C
    F --> K{"Result"}
    K -- success --> L["Update latency EWMA, quota estimate"]
    K -- "rate-limited (429 / site message)" --> M["Parse reset hint via adapter.parseRateLimit()<br/>cool the account down<br/>shrink learned limit (AIMD)"]
    K -- "5xx / timeout" --> N["Circuit breaker: count failures"]
    M --> C
    N --> C
```

**Mechanisms**

- **Token bucket per account** (RPM) and **semaphore** (concurrency), configured per adapter with sane defaults and overridable by the user.
- **AIMD tuning.** On a rate-limit signal, halve the account's effective rate; on sustained success, increase additively. This finds the real limit without manual tuning.
- **Daily-quota tracking.** Count messages per account per rolling window; detect site messages like "you've reached the limit" (adapter-specific regex) and mark `QUOTA_EXHAUSTED until <reset>`.
- **Circuit breaker.** After K consecutive failures, open the circuit for the account and probe with `validate()` before closing.
- **Session affinity.** Keep a session on its account (the remote conversation lives there). Only break affinity when the account is down; then replay history on another account (section 7.5 seed strategy).
- **Fairness and priority.** Interactive harness requests take priority over orchestrator background tasks.
- **Human-like pacing (optional, default on).** Small jitter on request starts and a cap on parallelism per account. This is mostly to avoid triggering abuse heuristics and being unfair to the provider, so use conservative defaults and let the user raise them knowingly.

### 12.3 Failover rules

| Failure | Action |
|---|---|
| Auth expired | Silent refresh, else fail over if a fallback group exists, else prompt re-auth. |
| Rate limited | Cool down the account; reroute to another account on the same provider; then to the fallback model group. |
| Provider outage / drift | Mark `DEGRADED`; route around; notify in UI. |
| Content filter refusal | No failover by default (it's not an availability issue); optionally allow "retry on another provider" per alias. |
| Context too long | Compact and retry, or route to a provider with a larger window. |

Failover across *models* changes the output style and tool-calling reliability mid-conversation, so it is **opt-in per alias** and is always logged visibly.

### 12.4 Model aliases and groups

```yaml
models:
  coder:                       # what the harness requests as "model": "coder"
    strategy: fastest-available
    candidates:
      - qwen/qwen3-coder
      - deepseek/deepseek-chat
      - zai/glm-4.6
    requires: [tools]
  deep:
    strategy: pinned
    candidates: [deepseek/deepseek-reasoner]
    thinking: on
```

---

## 13. Task orchestrator (split and distribute)

Goal: make big jobs faster and spread load so no single account hits its limit. **This is the riskiest feature**, so it is **opt-in**, disabled by default, and exposed as special model names (for example `swarm/auto`) rather than altering normal requests.

### 13.1 Three levels, from safest to riskiest

| Level | What it does | Risk |
|---|---|---|
| **L1: Request-level load balancing** | Spread *different sessions/requests* across accounts and providers. | Low. Already covered by the router (section 12). |
| **L2: Hedged and speculative requests** | Send the same prompt to 2 providers; use the first valid answer, cancel the other. Useful for latency-sensitive, tool-light turns. | Medium. Doubles quota usage; use sparingly. |
| **L3: Task decomposition** | A planner splits one job into subtasks, workers run in parallel, a synthesizer merges. | High. See caveats below. |

### 13.2 Architecture for L3

```mermaid
flowchart TD
    IN["Harness request<br/>model = swarm/auto"] --> G{"Orchestration<br/>worth it?"}
    G -- "no (short, tightly coupled)" --> SINGLE["Normal single-provider path"]
    G -- yes --> PLAN["Planner<br/>(strong model)<br/>produces DAG of subtasks"]
    PLAN --> DAG["Task graph<br/>nodes: prompt, inputs, deps,<br/>capability needs, est. size"]
    DAG --> SCH["Scheduler"]
    SCH --> Q["Ready queue"]
    Q --> RT["Router<br/>(capability + limits aware)"]
    RT --> W1["Worker A<br/>provider 1"]
    RT --> W2["Worker B<br/>provider 2"]
    RT --> W3["Worker C<br/>provider 3"]
    W1 & W2 & W3 --> RES["Results store"]
    RES --> SCH
    SCH --> |"all deps done"| SYN["Synthesizer<br/>(single provider)<br/>merges + resolves conflicts"]
    SYN --> OUT["Single coherent response<br/>(possibly with tool_calls)"]
    OUT --> HAR["Back to harness"]
```

### 13.3 The tool-call constraint (important)

The harness, not the bridge, executes tools. That shapes what workers can do:

- **Only the lead (synthesizer) emits `tool_calls` to the harness.** Workers never talk to the harness.
- Workers are **pure-reasoning** units: summarize a file already provided, draft a function from a spec, review a diff, generate tests from given code, answer a research sub-question, translate, extract.
- If a worker needs file contents, the **planner must request them first** via normal tool calls to the harness (a "gather" phase), and the results are passed to workers as input.
- Optionally, a **read-only tool sandbox** executed by the bridge (for example `read_file` against a user-approved root) allows workers to gather context themselves. This needs explicit user consent and strict path scoping; it is not enabled by default.

Resulting flow in harness terms:

```mermaid
sequenceDiagram
    autonumber
    participant H as Harness
    participant L as Lead (planner/synthesizer)
    participant W as Workers (parallel)

    H->>L: task + tools
    L-->>H: tool_calls: read several files (gather)
    H->>L: tool results
    L->>W: fan out subtasks with file contents attached
    W-->>L: partial results
    L->>L: merge, resolve conflicts, check consistency
    L-->>H: tool_calls: edit_file / write_file / run tests
    H->>L: tool results
    Note over L,W: repeat; fan out again only when a new parallelizable chunk appears
```

### 13.4 When decomposition helps and when it doesn't

**Good fits** (independent, easy to merge): reading/summarizing many files, per-file docstrings or tests, per-module refactors with a clear interface contract, translating multiple files, research across several questions, code review by multiple "reviewers", generating alternatives and picking the best.

**Bad fits:** tightly coupled edits across shared state, debugging, anything where later steps depend on subtle earlier decisions, short tasks (the planning and merge overhead exceeds the gain), and anything needing a coherent global style.

A heuristic **gate** decides: estimated size (tokens, number of files), number of independent units found by the planner, and a minimum predicted speedup. If the plan has fewer than 2 truly independent nodes, fall back to the single path.

### 13.5 Merge and quality controls

- **Interface contracts.** The planner must define function signatures, file ownership (each file edited by exactly one worker), and shared constants up front, and pass them to every worker. This prevents conflicting edits.
- **Ownership map.** No two workers may emit changes to the same file; the scheduler enforces this at plan validation.
- **Synthesizer review pass.** The lead reads all outputs, checks them against contracts, and fixes mismatches (or re-dispatches a failed node).
- **Verification step.** Where tools allow, the lead emits test or lint commands as tool calls to the harness and iterates on failures.
- **Heterogeneous quality.** Different providers have different strengths; the planner assigns by capability tags (`code`, `long-context`, `vision`, `fast`) from model metadata rather than randomly.
- **Budgeting.** Hard caps on number of nodes, total requests, and wall-clock time; abort to the single-provider path on overrun.
- **Observability.** The dashboard shows the live DAG: node status, assigned account, latency, retries. The TUI shows a compact version.

### 13.6 Honest expectations

Parallel fan-out improves latency mainly on the *gather and draft* phases. Web-chat latency per call is high, and each fan-out multiplies quota consumption and the chance of hitting an anti-abuse threshold. Ship L1 first, add L2 as an optimization, and treat L3 as experimental until the conformance suite proves it on realistic tasks.

---

## 14. Control plane: TUI and web dashboard

Both UIs are thin clients over **one control API**, so features land once and appear in both.

```mermaid
flowchart LR
    subgraph daemon["Daemon"]
        CAPI["Control API<br/>REST /api/*"]
        WS["Event bus<br/>WebSocket /events"]
        STATIC["Static dashboard assets"]
    end
    TUI["TUI (Ink/React)"] <--> CAPI
    TUI <--> WS
    WEB["Web dashboard"] <--> CAPI
    WEB <--> WS
    STATIC --> WEB
    CLI["aibridge CLI commands"] <--> CAPI
```

### 14.1 Process model

- `aibridge start` runs the daemon (API on `:8787`). It can run in the background (`--daemon`) or foreground.
- `aibridge` (no args) attaches the **TUI** to a running daemon, starting one if needed.
- `aibridge open` launches the **web dashboard** (`http://127.0.0.1:8787/ui`).
- Headless: `aibridge start --no-ui` for servers and CI.

### 14.2 Control API surface (sketch)

| Area | Endpoints / events |
|---|---|
| Providers | `GET /api/providers`, `GET /api/providers/:id/models`, `POST /api/providers/:id/test` |
| Accounts | `GET/POST/DELETE /api/accounts`, `POST /api/accounts/:id/login` (starts capture), `POST /api/accounts/:id/reauth`, `PATCH` (enable/disable, weights) |
| Sessions | `GET /api/sessions`, `GET /api/sessions/:id`, `DELETE`, `POST /api/sessions/:id/export` |
| Live traffic | WebSocket events: `request.started`, `request.chunk`, `request.finished`, `tool.call`, `rate.limited`, `auth.expired`, `provider.degraded` |
| Orchestrator | `GET /api/runs`, `GET /api/runs/:id/dag` |
| Files | `GET /files/:id`, `GET /api/files` |
| Config | `GET/PUT /api/config`, `POST /api/keys` (client API keys for `/v1`) |
| Logs and metrics | `GET /api/logs?level=`, `GET /api/metrics` (Prometheus text optional) |
| Capture (internal) | `POST /capture` (extension, pairing token required) |

### 14.3 TUI design

Built with **Ink** (React for terminals) plus `ink-*` components; falls back gracefully on small terminals.

```
┌ aibridge ──────────────────────────────────────────────── ● running :8787 ┐
│ Providers            │ Live requests                                      │
│ ● Qwen      2 acc    │ 12:01:03  opencode  coder → qwen3-coder  ▸ stream  │
│ ● DeepSeek  1 acc    │ 12:01:09  opencode  coder → qwen3-coder  ✓ 3 tools │
│ ◐ Z.ai      1 acc    │ 12:01:15  aider     deep  → ds-reasoner  … think   │
│ ○ Meta      0 acc    │                                                    │
│──────────────────────┼────────────────────────────────────────────────────│
│ Accounts             │ Detail                                             │
│ qwen/work    ✓ 74%   │ session  s_8f2a   turns 14   ctx ~21k/128k         │
│ qwen/alt     ⚠ cool  │ tokens   in 20.8k out 1.2k (est.)                  │
│ ds/main      ✕ expired  [R] Re-auth                                       │
├──────────────────────┴────────────────────────────────────────────────────┤
│ [1]Providers [2]Accounts [3]Sessions [4]Files [5]Runs [6]Logs [?]Help [q] │
└───────────────────────────────────────────────────────────────────────────┘
```

Key TUI features:

- **Onboarding wizard:** pick providers, choose capture method, watch login status live, test with a sample prompt, then print a ready-to-paste config snippet for opencode, Cline, Aider, and the OpenAI SDK (base URL plus API key).
- **Status at a glance:** per-account health, quota estimate, cooldown timers, current in-flight count.
- **One-key re-auth** (`R`) on any expired account.
- **Live traffic inspector:** request, reasoning, tool calls, tool results (collapsible). Essential for debugging tool-emulation failures.
- **Prompt playground:** test a provider interactively (with tools, images) without a harness.
- **Session browser:** inspect, fork, delete, export as JSON or Markdown.
- **Theming and accessibility:** truecolor with 256/16-color fallback, `NO_COLOR` support, keyboard-only navigation, mouse optional.

### 14.4 Web dashboard design

- **Stack:** a static SPA (React or Svelte plus Vite) bundled into the package and served by the daemon; talks to the same REST/WS API. No external CDN calls, so it works offline.
- **Pages:** Overview, Providers and Accounts (with "Add account" wizard and re-auth buttons), Sessions (with conversation viewer), Live Traffic (streaming inspector), Orchestrator Runs (DAG visualization), Files, Playground, Settings (routing, limits, aliases, security), Logs, and "Connect your tools" (copyable snippets per harness).
- **Why both UIs:** the TUI suits SSH and terminal-centric users; the web UI offers richer visualization (DAG, long transcripts, file previews) and is friendlier for first-time setup, especially login capture, where the user is in a browser anyway.
- **Light/dark theme and responsive layout.**

### 14.5 Setup UX (target first-run experience)

```mermaid
flowchart LR
    A["npx aibridge"] --> B["Daemon starts<br/>+ TUI opens"]
    B --> C["Pick providers"]
    C --> D["Login window opens per provider<br/>(or extension / manual)"]
    D --> E["Auto-test: hello + tool call + stream"]
    E --> F["Shows API base URL + key<br/>and harness config snippets"]
    F --> G["Copy into opencode / Cline / Aider"]
```

---

## 15. Configuration

`~/.aibridge/config.yaml` (or `AIBRIDGE_HOME`), validated with Zod, hot-reloaded, editable from either UI.

```yaml
server:
  host: 127.0.0.1          # do not change without enabling auth + TLS
  port: 8787
  apiKeys: ["ab-local-xxxxx"]   # required by /v1; generated on first run

session:
  ttlMinutes: 120
  maxPerAccount: 8
  keepRemoteHistory: false
  hashIgnore: ["\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z"]   # volatile tokens to strip

tools:
  defaultProfile: xml-json
  maxRepairRetries: 2
  streamArguments: true

reasoning:
  output: reasoning_content      # reasoning_content | inline | hidden

limits:
  default: { rpm: 20, concurrency: 2 }
  qwen:    { rpm: 30, concurrency: 3 }
  jitterMs: [150, 900]

routing:
  failover: { enabled: false, groups: ["coder"] }

orchestrator:
  enabled: false
  maxNodes: 8
  maxParallelPerAccount: 2
  allowBridgeReadTools: false

auth:
  captureMethod: managed-browser   # managed-browser | extension | manual
  keepalive: true

privacy:
  logPrompts: false               # prompts may contain secrets; off by default
  redact: ["authorization", "cookie", "set-cookie"]
```

---

## 16. Security

This tool handles **session cookies and tokens, equivalent to account passwords**, and exposes a local HTTP service that can spend the user's accounts. Treat it accordingly.

| Concern | Mitigation |
|---|---|
| Credential theft at rest | Vault encrypted with a key from the OS keychain (`keytar` / platform APIs); fallback to a passphrase (scrypt/argon2) with an explicit warning. Files `0600`. |
| Local network exposure | Bind to `127.0.0.1` by default. Refuse non-loopback binds unless API keys **and** TLS are configured, with a loud warning. |
| Other local processes / malicious webpages calling the API | Require `Authorization: Bearer <apiKey>` on `/v1`. Strict `Origin`/`Host` checks and no permissive CORS on the control API (defends against DNS-rebinding and drive-by browser requests). Dashboard uses a per-session CSRF token. |
| Extension abuse | One-time pairing token; extension limited to allowlisted domains; daemon only accepts capture from the paired instance. |
| Secrets in logs | Redact by default; prompt logging is opt-in. |
| Prompt content leaving the machine | Be explicit in the docs: prompts go to the third-party site *and* (for orchestrated runs) potentially to several sites. Per-alias provider allowlists let users keep sensitive projects on specific providers. |
| Supply chain | Pin dependencies, publish with npm provenance, minimal postinstall scripts (none), reproducible builds, signed releases. Browser download for Playwright is an explicit, user-triggered step. |
| Bridge-side tools (L3 read tools) | Off by default; path allowlist; read-only; no shell. |
| Third-party adapters | Run in the same process by default, so label them untrusted and document the risk; consider worker-thread isolation with a restricted capability surface later. |

---

## 17. Observability and error model

### 17.1 Typed errors

```ts
type BridgeErrorCode =
  | "AUTH_EXPIRED" | "AUTH_CHALLENGE_REQUIRED"
  | "RATE_LIMITED" | "QUOTA_EXHAUSTED"
  | "PROVIDER_DEGRADED" | "PROVIDER_UPSTREAM_ERROR"
  | "CONTEXT_TOO_LONG" | "UNSUPPORTED_MODALITY"
  | "TOOL_PROTOCOL_VIOLATION" | "CONTENT_FILTERED"
  | "CANCELLED" | "TIMEOUT";
```

Each maps to an OpenAI-style error body (`{error:{message,type,code}}`), an HTTP status (401/429/503/400/…), `Retry-After` where relevant, and a **recovery action** the UI can offer (Re-auth, Wait, Switch provider, Compact).

### 17.2 Logging and metrics

- Structured logs (pino) with request IDs that propagate through the pipeline.
- **Trace view** per request: normalizer output, rendered prompt (if enabled), raw provider events (sampled), parsed tool calls, repair attempts, routing decisions.
- Metrics: latency to first token, tokens/s, tool-call success rate, repair rate, failover rate, per-account utilization, auth failures.
- **Debug bundle export** (redacted): one click from the dashboard to attach to a GitHub issue when a provider breaks.

---

## 18. Testing and the conformance suite

Since upstream sites change constantly, testing strategy is a first-class feature.

```mermaid
flowchart TD
    subgraph unit["Unit tests (CI, offline)"]
        U1["Stream parser fuzzing<br/>(random chunk boundaries)"]
        U2["Tool JSON repair"]
        U3["Prefix hashing / session matching"]
        U4["Limiter / AIMD simulation"]
        U5["Delta/snapshot diffing"]
    end
    subgraph contract["Adapter contract tests (CI, recorded)"]
        C1["Replay recorded provider fixtures<br/>(HAR-style, scrubbed)"]
        C2["Assert ProviderEvent output"]
    end
    subgraph live["Live conformance (manual / scheduled, real accounts)"]
        L1["Basic chat + streaming"]
        L2["Reasoning channel"]
        L3["Tool-call loop: read, edit, run"]
        L4["Image + file input"]
        L5["Session continue / retry / edit"]
        L6["Re-auth flow"]
        L7["Large prompt (20k tokens)"]
    end
    unit --> contract --> live
    live --> REPORT["Capability matrix JSON<br/>(published in docs)"]
```

- **Scripted agent loop:** a deterministic mini-harness with a fake filesystem. It gives the model tasks ("rename function X across these files and run tests") and checks the final state, so each provider/model gets a measurable **tool-use reliability score**.
- **Capability matrix** auto-generated from live runs (for example, "Qwen: tools 92%, images yes, thinking yes; Meta: tools 40%") and shown in docs and in the TUI when adding an account. This also answers the question of which providers actually work well with harnesses.
- **Harness smoke tests:** run real opencode/Aider in a container against the bridge in a scheduled workflow (with maintainers' accounts, never in public PR CI).
- **Fixture scrubbing tool** to safely record provider traffic for contract tests without leaking tokens.
- **Chaos tests:** inject stalls, truncated streams, 401s mid-stream, and 429 bursts into the mock provider.

---

## 19. Roadmap

| Phase | Scope | Exit criteria |
|---|---|---|
| **0: Spike** | One provider (Qwen), text chat, streaming, no tools. | opencode can chat through it. |
| **1: Core** | Adapter interface, normalizer, SSE translator, vault, managed-browser login, basic sessions (replay only). | Stable multi-turn chat on 2 providers. |
| **2: Tools** | Tool-call emulation, streaming parser, repair, profiles, conformance agent loop. | Scripted agent loop passes on at least 1 provider; opencode edits files end-to-end. |
| **3: Sessions v2** | Prefix hashing, continue/fork, retry/edit/revert, compaction. | Retry and edit in opencode don't corrupt state; latency drops on long chats. |
| **4: Media** | Image and file inputs, upload cache, generated-file handling. | Image paste works on supported providers. |
| **5: Reliability** | Account pools, limiter (AIMD), circuit breaker, failover, re-auth UX, extension. | Expired session recovers with one click; rate limits are survived without errors. |
| **6: UI** | TUI and web dashboard, live inspector, onboarding wizard, harness snippets. | New user is running in under 5 minutes. |
| **7: Orchestrator** | L2 hedging, then L3 decomposition (experimental flag). | Measured speedup on benchmark tasks, no merge conflicts. |
| **8: Ecosystem** | Adapter template and docs, third-party adapter discovery, capability matrix site. | External contributor ships an adapter without touching core. |

---

## 20. Risks and legal notes

- **Terms of service.** Using a website's private endpoints programmatically, especially for automated agent loops, likely violates most providers' terms and can lead to throttling or account bans. State this plainly in the README, recommend using throwaway or secondary accounts, and avoid features designed to evade detection. The orchestrator multiplies this risk.
- **Fragility is permanent.** Frontend and endpoint changes will break adapters regularly. Mitigations: tiny adapters, fixture-based contract tests, drift detection, a fast patch-release path, and clear "provider degraded" UX. Plan for maintainer time accordingly.
- **Reliability ceiling.** Emulated tool calling on a chat UI will never match a native function-calling API. Publish honest reliability numbers from the conformance suite instead of promising parity.
- **Prompt size limits.** Agent harness prompts are huge. Some sites will simply refuse them. The tiered tool rendering, session continuation, and compaction (sections 6.5 and 7) reduce but don't eliminate this.
- **Privacy.** The user's code goes to third-party consumer chat products, whose data policies differ from API products (consumer chats may be used for training by default). Document this and surface it in the UI when adding a provider.
- **Licensing of reference repos.** The repos you found (Qwen, DeepSeek, Z.ai, Meta) are useful as protocol references, but check each license before borrowing code, and prefer clean-room adapters written from observed traffic.
- **Mixed-quality providers.** Not every site is a good fit (for example, Meta AI is weaker for coding, and Vibes — a media-generation product — was removed on 2026-12-26). The conformance matrix should gate which providers appear as "recommended for agents."

---

### Appendix: minimal TypeScript sketch of the core pipeline

```ts
// packages/core/src/pipeline.ts (illustrative)
export async function* handleChat(req: ChatRequest, ctx: Ctx): AsyncGenerator<OpenAIChunk> {
  const norm   = normalize(req);
  const media  = await ctx.attachments.prepare(norm);            // upload + refs
  const prep   = ctx.tools.prepare(media);                       // inject protocol, rewrite history
  const target = await ctx.router.select(prep, ctx.aliasTable);  // provider + account (rate-limit aware)
  const sess   = await ctx.sessions.resolve(prep, target);       // CONTINUE | FORK | NEW

  const events = target.adapter.sendMessage(
    target.cred, sess.handle, sess.outbound, ctx.signal
  );

  const parsed = ctx.tools.parseStream(events, prep.toolProfile); // text/reasoning/tool_calls
  try {
    for await (const ev of parsed) yield toOpenAIChunk(ev, norm.id);
    await ctx.sessions.commit(sess, parsed.finalTurn());
    ctx.router.onSuccess(target);
  } catch (e) {
    ctx.router.onFailure(target, e);       // may cool down, mark auth expired, etc.
    throw mapToBridgeError(e);             // typed; the router may retry before this reaches the client
  }
}
```
