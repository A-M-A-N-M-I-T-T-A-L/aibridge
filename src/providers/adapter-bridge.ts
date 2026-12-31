/**
 * Bridges the existing `ProviderDefinition` adapters to the architecture's
 * `ProviderAdapter` contract (§4). All 15 providers keep working unchanged.
 */
import { randomUUID } from "node:crypto";
import type {
  ProviderDefinition,
  AuthData,
  ChatMessage,
  ChatOptions,
  ChatChunk,
} from "../core/types.js";
import type {
  ProviderAdapter,
  ProviderCapabilities,
  ProviderEvent,
  Credential,
  AuthStatus,
  LoginSpec,
  ModelInfo,
  ConvOpts,
  ConversationHandle,
  OutboundMessage,
  FileInput,
  UploadedRef,
  GeneratedFileRef,
  RateLimitInfo,
  InternalMessage,
} from "../core/architecture-types.js";
import { mapToBridgeError } from "../observability/errors.js";

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  nativeTools: false,
  images: false,
  files: false,
  reasoning: "none",
  messageTree: false,
  webSearchToggle: false,
  deepThinkToggle: false,
  contextTokens: 32_000,
  conversationDeletion: false,
  concurrentChatsPerAccount: 2,
};

/** Capability hints per provider id. These are declaratively consumed by the core. */
const CAPABILITY_OVERRIDES: Record<string, Partial<ProviderCapabilities>> = {
  longcat: { reasoning: "separate-channel", webSearchToggle: true, deepThinkToggle: true, contextTokens: 32_000 },
  qwen: { images: true, files: true, reasoning: "inline", webSearchToggle: true, deepThinkToggle: true, contextTokens: 1_000_000 },
  zai: { reasoning: "separate-channel", webSearchToggle: true, contextTokens: 200_000 },
  deepseek: { reasoning: "separate-channel", remoteSession: true, contextTokens: 64_000 },
  kimi: { reasoning: "separate-channel", remoteSession: true, webSearchToggle: true, contextTokens: 200_000 },
  mimo: { reasoning: "separate-channel", images: true, contextTokens: 64_000 },
  grok: { images: true, remoteSession: true, webSearchToggle: true, contextTokens: 128_000 },
  gemini: { images: true, files: true, reasoning: "inline", webSearchToggle: true, contextTokens: 1_000_000 },
  chatgpt: { images: true, files: true, reasoning: "separate-channel", contextTokens: 128_000 },
  copilot: { images: true, webSearchToggle: true, contextTokens: 8_000 },
  claude: { images: true, files: true, reasoning: "inline", remoteSession: true, contextTokens: 200_000 },
  perplexity: { webSearchToggle: true, contextTokens: 128_000 },
  tencent: { reasoning: "separate-channel", remoteSession: true, deepThinkToggle: true, contextTokens: 128_000 },
  mistral: { reasoning: "separate-channel", contextTokens: 128_000 },
  meta: { reasoning: "separate-channel", deepThinkToggle: true, contextTokens: 128_000 },
};

export function capabilitiesFor(providerId: string): ProviderCapabilities {
  return { ...DEFAULT_CAPABILITIES, ...(CAPABILITY_OVERRIDES[providerId] ?? {}) };
}

function loginSpecFor(provider: ProviderDefinition): LoginSpec {
  return {
    startUrl: provider.loginUrl,
    successWhen: [
      { urlMatches: /(chat|app|home|t)$/ },
      { probe: { url: "/", expectStatus: 200 } },
    ],
  };
}

/** Legacy AuthData → architecture Credential. */
export function authToCredential(auth: AuthData, accountId?: string): Credential {
  const meta: Record<string, unknown> = { ...auth.meta, origin: auth.origin };
  if (auth.token) meta.token = auth.token;
  return {
    providerId: auth.provider,
    accountId: accountId ?? `${auth.provider}:default`,
    kind: auth.token && Object.keys(auth.cookies).length ? "mixed" : auth.token ? "bearer" : "cookies",
    cookies: Object.entries(auth.cookies).map(([name, value]) => ({ name, value })),
    headers: auth.headers,
    capturedAt: Date.parse(auth.capturedAt) || Date.now(),
    meta,
  };
}

/** Architecture Credential → legacy AuthData. */
export function credentialToAuth(cred: Credential): AuthData {
  const cookies: Record<string, string> = {};
  for (const c of cred.cookies ?? []) cookies[c.name] = c.value;
  return {
    provider: cred.providerId,
    origin: String(cred.meta?.origin ?? ""),
    cookies,
    ...(cred.headers ? { headers: cred.headers } : {}),
    ...(cred.meta?.token ? { token: String(cred.meta.token) } : {}),
    meta: cred.meta,
    capturedAt: new Date(cred.capturedAt).toISOString(),
  };
}

function internalToLegacy(messages: InternalMessage[] | undefined, text: string): ChatMessage[] {
  if (messages?.length) {
    return messages.map((m) => {
      if (m.role === "tool") {
        if (m.content.trimStart().startsWith("<tool_result")) {
          return { role: "user" as const, content: m.content };
        }
        return {
          role: "user" as const,
          content: `<tool_result id="${m.toolCallId ?? ""}" name="${m.name ?? ""}">\n${m.content}\n</tool_result>`,
        };
      }
      let content = m.content;
      if (m.parts?.length) {
        const notes: string[] = [];
        for (const p of m.parts) {
          if (p.type === "image_url") {
            notes.push("[image attached — note: this web provider adapter currently forwards text only and cannot inspect image pixels directly]");
          } else if (p.type === "file") {
            const label = p.file?.filename ? `file: ${p.file.filename}` : "file attached";
            notes.push(`[${label}]`);
          }
        }
        if (notes.length) content = content ? `${content}\n\n${notes.join("\n")}` : notes.join("\n");
      }
      return { role: m.role, content };
    });
  }
  return [{ role: "user", content: text }];
}

/** Convert the legacy chunk stream into architecture ProviderEvents. */
export async function* chunksToEvents(
  chunks: AsyncIterable<ChatChunk>,
  signal?: AbortSignal,
): AsyncIterable<ProviderEvent> {
  for await (const chunk of chunks) {
    if (signal?.aborted) return;
    if (chunk.content) yield { type: "text-delta", text: chunk.content };
    if (chunk.reasoning) yield { type: "reasoning-delta", text: chunk.reasoning };
    if (chunk.citations?.length) {
      yield { type: "search-result", items: chunk.citations.map((c) => ({ title: c.title, url: c.url })) };
    }
    if (chunk.session?.conversationId) {
      yield {
        type: "message-id",
        id:
          chunk.session.parentMessageId !== undefined && chunk.session.parentMessageId !== null
            ? String(chunk.session.parentMessageId)
            : "",
        conversationId: chunk.session.conversationId,
      };
    }
    if (chunk.usage) {
      yield {
        type: "usage",
        usage: {
          promptTokens: chunk.usage.prompt_tokens,
          completionTokens: chunk.usage.completion_tokens,
          totalTokens: chunk.usage.total_tokens,
        },
      };
    }
  }
  yield { type: "done", reason: "stop" };
}

/** Wrap a legacy provider so the new pipeline can consume it. */
export function legacyToAdapter(provider: ProviderDefinition): ProviderAdapter {
  const capabilities = capabilitiesFor(provider.id);
  return {
    id: provider.id,
    displayName: provider.name,
    capabilities,
    auth: {
      loginSpec: loginSpecFor(provider),
      validate: async (cred) => {
        try {
          await provider.validate(credentialToAuth(cred));
          return { state: "ACTIVE", valid: true };
        } catch (err) {
          const mapped = mapToBridgeError(err, { providerId: provider.id });
          return {
            state: mapped.code === "AUTH_CHALLENGE_REQUIRED" ? "CHALLENGED" : "EXPIRED",
            valid: false,
            reason: mapped.message,
          };
        }
      },
    },
    listModels: async () =>
      provider.models.map((id): ModelInfo => ({
        id: `${provider.id}/${id}`,
        name: id,
        beta: provider.beta,
        contextTokens: capabilities.contextTokens,
      })),
    createConversation: async (_cred, opts: ConvOpts): Promise<ConversationHandle> => ({
      id: `conv_${randomUUID()}`,
      providerId: provider.id,
      accountId: _cred.accountId,
      model: opts.model,
      opts,
    }),
    async *sendMessage(cred, handle, msg: OutboundMessage, signal) {
      const auth = credentialToAuth(cred);
      const messages = internalToLegacy(msg.messages, msg.text);
      const thinking = msg.flags?.think !== undefined ? msg.flags.think : handle.opts?.thinking;
      const webSearch = msg.flags?.search !== undefined ? msg.flags.search : handle.opts?.webSearch;
      const isRealRemoteId =
        capabilities.remoteSession === true &&
        Boolean(handle.id) &&
        !handle.id.startsWith("conv_");
      const keepConversation = handle.keepConversation ?? (isRealRemoteId ? true : undefined);
      const opts: ChatOptions = {
        model: handle.model,
        signal,
        ...(isRealRemoteId ? { conversationId: handle.id } : {}),
        ...(isRealRemoteId && handle.parentMessageId !== undefined
          ? { parentMessageId: handle.parentMessageId }
          : {}),
        ...(keepConversation !== undefined ? { keepConversation } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(webSearch !== undefined ? { webSearch } : {}),
      };
      try {
        yield* chunksToEvents(provider.chat(auth, messages, opts) as AsyncIterable<ChatChunk>, signal);
      } catch (err) {
        yield { type: "error", error: mapToBridgeError(err, { providerId: provider.id }) };
      }
    },
    uploadFile: undefined,
    fetchGeneratedFile: undefined,
    parseRateLimit: (err: unknown): RateLimitInfo | null => {
      const status = (err as { status?: number })?.status;
      if (status === 429) return { limited: true, retryAfterMs: 60_000 };
      if (status === 503) return { limited: true, retryAfterMs: 10_000 };
      return null;
    },
  };
}

/** Unused upload-input type marker kept exportable for adapter implementers. */
export type { FileInput, UploadedRef, GeneratedFileRef };
