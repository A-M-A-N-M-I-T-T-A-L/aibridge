/**
 * Architecture-level types (ARCHITECTURE.md §3–4, §11).
 *
 * These complement the legacy `ProviderDefinition` contract in `types.ts`.
 * Adapters implemented against the new `ProviderAdapter` interface speak
 * `ProviderEvent`; legacy adapters are wrapped by `legacyToAdapter()`.
 */
import type { BridgeError } from "../observability/errors.js";

export type ReasoningMode = "none" | "inline" | "separate-channel";
export type AuthState =
  | "UNCONFIGURED"
  | "CAPTURING"
  | "ACTIVE"
  | "REFRESHING"
  | "EXPIRED"
  | "CHALLENGED"
  | "RECAPTURING"
  | "DISABLED"
  | "DEGRADED";

export interface ProviderCapabilities {
  nativeTools: boolean;
  images: boolean;
  files: boolean;
  maxFileBytes?: number;
  reasoning: ReasoningMode;
  messageTree: boolean;
  /** True when the provider natively reuses server-side conversation IDs across turns. */
  remoteSession?: boolean;
  webSearchToggle: boolean;
  deepThinkToggle: boolean;
  contextTokens: number;
  maxPromptChars?: number;
  conversationDeletion: boolean;
  concurrentChatsPerAccount: number;
}

export interface Cookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "strict" | "lax" | "none";
}

export interface Credential {
  providerId: string;
  accountId: string;
  kind: "cookies" | "bearer" | "mixed";
  cookies?: Cookie[];
  headers?: Record<string, string>;
  localStorage?: Record<string, string>;
  fingerprint?: { userAgent?: string; acceptLanguage?: string; [key: string]: unknown };
  capturedAt: number;
  expiresAt?: number;
  meta?: Record<string, unknown>;
}

export interface AuthStatus {
  state: AuthState;
  valid: boolean;
  reason?: string;
  expiresAt?: number;
  challenge?: { kind: string; url?: string };
}

export interface LoginProbe {
  url: string;
  expectStatus?: number;
  method?: string;
}

export interface LoginSpec {
  startUrl: string;
  successWhen: Array<{
    cookiePresent?: string;
    urlMatches?: string | RegExp;
    probe?: LoginProbe;
  }>;
  captureHeadersFrom?: string | RegExp;
  captureLocalStorageKeys?: string[];
}

export interface ModelInfo {
  id: string;
  name: string;
  contextTokens?: number;
  capabilities?: Partial<ProviderCapabilities>;
  beta?: boolean;
  tags?: Array<"code" | "long-context" | "vision" | "fast" | "reasoning">;
}

export interface ConvOpts {
  model?: string;
  thinking?: boolean;
  webSearch?: boolean;
  title?: string;
  messageTree?: boolean;
}

export interface ConversationHandle {
  id: string;
  providerId: string;
  accountId: string;
  parentMessageId?: string;
  /** Preserve the remote conversation instead of deleting it when the turn ends. */
  keepConversation?: boolean;
  /** Model + flags used by the legacy adapter bridge. */
  model?: string;
  opts?: ConvOpts;
}

export interface OutboundMessage {
  text: string;
  attachments?: UploadedRef[];
  flags?: { think?: boolean; search?: boolean };
  /** Raw internal messages for adapters that need role structure (legacy bridge). */
  messages?: InternalMessage[];
}

export interface FileInput {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export interface UploadedRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  url?: string;
  sha256?: string;
}

export interface GeneratedFileRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  url?: string;
}

export interface SearchHit {
  title: string;
  url: string;
  snippet?: string;
}

export interface RateLimitInfo {
  limited: boolean;
  retryAfterMs?: number;
  remaining?: number;
  resetAt?: number;
  quotaExhausted?: boolean;
}

export interface UsageInfo {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** true when counted locally rather than reported by the provider. */
  estimated?: boolean;
}

export type ProviderEvent =
  | { type: "text-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "file"; ref: GeneratedFileRef }
  | { type: "search-result"; items: SearchHit[] }
  | { type: "message-id"; id: string; conversationId?: string }
  | { type: "usage"; usage: UsageInfo }
  | { type: "done"; reason: "stop" | "length" | "filtered" | "tool_calls" }
  | { type: "error"; error: BridgeError };

export interface ProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;
  auth: {
    loginSpec: LoginSpec;
    validate(cred: Credential): Promise<AuthStatus>;
    refresh?(cred: Credential): Promise<Credential>;
  };
  listModels(cred: Credential): Promise<ModelInfo[]>;
  createConversation(cred: Credential, opts: ConvOpts): Promise<ConversationHandle>;
  deleteConversation?(cred: Credential, handle: ConversationHandle): Promise<void>;
  sendMessage(
    cred: Credential,
    handle: ConversationHandle,
    msg: OutboundMessage,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent>;
  uploadFile?(cred: Credential, file: FileInput): Promise<UploadedRef>;
  fetchGeneratedFile?(cred: Credential, ref: GeneratedFileRef): Promise<ReadableStream>;
  parseRateLimit?(err: unknown): RateLimitInfo | null;
}

// ── Internal pipeline types (§5) ─────────────────────────────────────────────

export type InternalRole = "system" | "user" | "assistant" | "tool";

export interface InternalToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ContentPart {
  type: "text" | "image_url" | "file" | "input_text";
  text?: string;
  image_url?: { url: string; detail?: string };
  file?: { filename?: string; file_data?: string; file_id?: string; data?: string };
}

export interface InternalMessage {
  role: InternalRole;
  content: string;
  parts?: ContentPart[];
  toolCalls?: InternalToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export type ToolChoice = "none" | "auto" | "required" | { function: { name: string } };

export interface ChatRequest {
  id: string;
  model: string;
  messages: InternalMessage[];
  stream: boolean;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  reasoningOutput?: "reasoning_content" | "inline" | "hidden";
  temperature?: number;
  maxTokens?: number;
  /** Client disconnect signal, forwarded to the adapter's sendMessage. */
  signal?: AbortSignal;
  aliases?: Record<string, ModelAlias>;
  extras?: Record<string, unknown>;
}

export interface ModelAlias {
  strategy: "fastest-available" | "pinned" | "round-robin";
  candidates: string[];
  requires?: Array<"tools" | "vision" | "reasoning">;
  thinking?: boolean;
  failover?: boolean;
}

export interface ToolProfile {
  name: string;
  openTag: string;
  closeTag: string;
  resultOpen: (id: string, name: string) => string;
  resultClose: string;
  renderSchema: (tool: ToolDefinition) => string;
  streamArguments: boolean;
  fenceTolerant: boolean;
  bareJsonFallback: boolean;
}

export interface PreparedRequest extends ChatRequest {
  providerId: string;
  providerModel: string;
  accountId?: string;
  profile?: ToolProfile;
  toolPrompt?: string;
  toolIds: Map<string, string>;
  externalToolNames: Set<string>;
}

export interface SessionHandle {
  sessionId: string;
  providerId: string;
  accountId: string;
  conversationId: string;
  remoteConversationId?: string;
  parentMessageId?: string;
  action: "CONTINUE" | "FORK" | "NEW" | "REPLAY-TAIL";
  outbound: OutboundMessage;
  turns: SessionTurn[];
}

export interface SessionTurn {
  idx: number;
  role: InternalRole;
  contentHash: string;
  cumulativeHash: string;
  remoteMessageId?: string;
}

export interface TurnRecord {
  idx: number;
  role: InternalRole;
  content: string;
  cumulativeHash: string;
  remoteMessageId?: string;
}

export interface Account {
  id: string;
  provider: string;
  label: string;
  authState: AuthState;
  credential?: Credential;
  priority?: number;
  enabled: boolean;
  health: {
    inFlight: number;
    rpm: number;
    effectiveRpm: number;
    latencyEwmaMs: number;
    errorRate: number;
    failures: number;
    coolingUntil?: number;
    quotaUntil?: number;
  };
}

export interface ControlEvent {
  type:
    | "request.started"
    | "request.chunk"
    | "request.finished"
    | "tool.call"
    | "rate.limited"
    | "auth.expired"
    | "provider.degraded"
    | "log";
  at: number;
  requestId?: string;
  providerId?: string;
  accountId?: string;
  data?: Record<string, unknown>;
}
