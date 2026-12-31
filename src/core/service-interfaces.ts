/** Interfaces shared by the pipeline and the services implemented in later phases. */
import type {
  ChatRequest,
  PreparedRequest,
  ProviderAdapter,
  ProviderEvent,
  ToolProfile,
  SessionHandle,
  TurnRecord,
  UploadedRef,
  GeneratedFileRef,
  Credential,
  RateLimitInfo,
  ControlEvent,
  InternalMessage,
  ProviderCapabilities,
} from "./architecture-types.js";
import type { BridgeError } from "../observability/errors.js";

/** A normalized delta flowing from the tool parser into the OpenAI serializer. */
export interface NormalizedDelta {
  content?: string;
  reasoning?: string;
  toolCalls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; estimated?: boolean };
  finishReason?: "stop" | "length" | "tool_calls" | "content_filter";
  files?: GeneratedFileRef[];
  citations?: Array<{ title: string; url: string }>;
}

export interface PreparedMedia {
  request: ChatRequest;
  uploads: UploadedRef[];
}

export interface AttachmentService {
  prepare(request: ChatRequest): Promise<PreparedMedia>;
  /** Download a provider-generated file into the local blob store. */
  materialize?(ref: GeneratedFileRef): Promise<GeneratedFileRef>;
}

export interface ToolEmulator {
  prepare(request: ChatRequest, target: { providerId: string; model: string }): PreparedRequest;
  parseStream(
    events: AsyncIterable<ProviderEvent>,
    profile: ToolProfile,
    request: PreparedRequest,
    /** Re-issue a hidden corrective turn with the supplied messages. */
    resend?: (messages: InternalMessage[]) => AsyncIterable<ProviderEvent>,
  ): AsyncIterable<NormalizedDelta>;
}

export interface CommitResult {
  turns: TurnRecord[];
  usage?: NormalizedDelta["usage"];
  remoteConversationId?: string;
  lastRemoteMessageId?: string;
}

export interface SessionManager {
  resolve(prepared: PreparedRequest, accountId: string, capabilities?: ProviderCapabilities): Promise<SessionHandle>;
  commit(session: SessionHandle, result: CommitResult): Promise<void>;
  close?(): Promise<void>;
}

export interface RouteTarget {
  providerId: string;
  accountId: string;
  model: string;
  adapter: ProviderAdapter;
  credential: Credential;
  capabilities: ProviderAdapter["capabilities"];
}

export interface Router {
  select(request: ChatRequest, signal?: AbortSignal): Promise<RouteTarget>;
  onSuccess(target: RouteTarget): void;
  onFailure(target: RouteTarget, error: unknown, rateLimit?: RateLimitInfo | null): void;
  status?(): unknown;
}

export interface OrchestratorRun {
  id: string;
  run(model: string, request: ChatRequest, services: PipelineServices): AsyncIterable<NormalizedDelta>;
}

export interface PipelineServices {
  attachments?: AttachmentService;
  tools?: ToolEmulator;
  sessions?: SessionManager;
  router?: Router;
  orchestrator?: OrchestratorRun;
  eventBus?: (event: ControlEvent) => void;
  logger?: { debug(msg: string, fields?: Record<string, unknown>): void; info(msg: string, fields?: Record<string, unknown>): void; warn(msg: string, fields?: Record<string, unknown>): void; error(msg: string, fields?: Record<string, unknown>): void };
  onError?: (error: BridgeError, target?: RouteTarget) => void;
}
