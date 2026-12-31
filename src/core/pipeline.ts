/**
 * Core chat pipeline (ARCHITECTURE.md §5 and the appendix in §19).
 *
 * normalize → attachments → tools → sessions → orchestrator → router →
 * adapter → stream parser → OpenAI deltas → record.
 *
 * Every stage is an injectable service so the TUI, gateway and tests can run
 * the same code path with different backing stores.
 */
import { randomUUID } from "node:crypto";
import type { ChatRequest, PreparedRequest, SessionHandle, ControlEvent, ProviderAdapter, ProviderEvent, TurnRecord } from "./architecture-types.js";
import type { NormalizedDelta, PipelineServices, RouteTarget } from "./service-interfaces.js";
import { eventsToDeltas } from "./provider-events.js";
import { getProvider, resolveTarget, listModels } from "./registry.js";
import { loadSession } from "./session-store.js";
import { legacyToAdapter, authToCredential } from "../providers/adapter-bridge.js";
import { rewriteMessage } from "../tools/render.js";
import { mapToBridgeError, BridgeError } from "../observability/errors.js";
import { metrics, metricKeys } from "../observability/metrics.js";

/** Minimal router used when no rate-limit-aware router is injected. */
export async function fallbackRoute(request: ChatRequest, signal?: AbortSignal): Promise<RouteTarget> {
  const target = resolveTarget(request.model);
  if (!target) {
    throw new BridgeError("UNKNOWN_MODEL", `Unknown model '${request.model}'. Run "aibridge models".`);
  }
  const provider = target.provider;
  const auth = (await loadSession(provider.id)) ?? (provider.captureNoBrowser ? await provider.captureNoBrowser() : null);
  if (!auth) throw new BridgeError("AUTH_EXPIRED", `No session for '${provider.id}'.`, { providerId: provider.id });
  return {
    providerId: provider.id,
    accountId: `${provider.id}:default`,
    model: target.model,
    adapter: legacyToAdapter(provider) as ProviderAdapter,
    credential: authToCredential(auth),
    capabilities: capabilitiesOf(provider.id),
  };
}

function capabilitiesOf(id: string): ProviderAdapter["capabilities"] {
  // Import lazily to keep the fallback self-contained.
  return legacyToAdapter(getProvider(id)!).capabilities;
}

function emit(services: PipelineServices, event: ControlEvent): void {
  services.eventBus?.(event);
}

/** Build the outbound text for a request that bypasses the tool emulator. */
function simpleOutbound(request: ChatRequest): PreparedRequest {
  const text = request.messages
    .map((m) => `[${m.role}]\n${m.content}`)
    .join("\n\n");
  return {
    ...request,
    providerId: "",
    providerModel: "",
    toolIds: new Map(),
    externalToolNames: new Set(),
    messages: [{ role: "user", content: text }],
  } as PreparedRequest;
}

export interface PipelineResult {
  target: RouteTarget;
  session?: SessionHandle;
  finishReason: NormalizedDelta["finishReason"];
}

/**
 * Run one chat request. Yields normalized deltas; the caller decides whether
 * to serialize them as SSE or accumulate them into a completion object.
 */
export async function* handleChat(
  request: ChatRequest,
  services: PipelineServices = {},
): AsyncGenerator<NormalizedDelta, PipelineResult> {
  const started = Date.now();
  const requestId = request.id || `chatcmpl-${randomUUID()}`;
  let target: RouteTarget | undefined;
  let session: SessionHandle | undefined;
  let firstTokenAt: number | undefined;
  let finishReason: NormalizedDelta["finishReason"] = "stop";
  let assistantText = "";
  let lastUsage: NormalizedDelta["usage"];

  emit(services, { type: "request.started", at: Date.now(), requestId, data: { model: request.model } });
  metrics.inc(metricKeys.requests());

  try {
    // Model alias / swarm routing is handled by the orchestrator or router.
    if (services.orchestrator && /^(swarm|orchestrator)\//.test(request.model)) {
      const run = services.orchestrator;
      for await (const delta of run.run(request.model, request, services)) {
        if (!firstTokenAt && (delta.content || delta.reasoning)) {
          firstTokenAt = Date.now();
          metrics.observe(metricKeys.firstToken(), firstTokenAt - started);
        }
        emit(services, { type: "request.chunk", at: Date.now(), requestId, data: { content: delta.content } });
        yield delta;
      }
      return { target: {} as RouteTarget, finishReason: "stop" };
    }

    const media = services.attachments
      ? await services.attachments.prepare(request)
      : { request, uploads: [] };
    target = services.router
      ? await services.router.select(media.request, undefined)
      : await fallbackRoute(media.request);

    const prepared: PreparedRequest = services.tools
      ? services.tools.prepare(media.request, { providerId: target.providerId, model: target.model })
      : simpleOutbound(media.request);
    prepared.providerId = target.providerId;
    prepared.providerModel = target.model;
    prepared.accountId = target.accountId;

    const explicitThinking =
      typeof request.extras?.thinking === "boolean"
        ? request.extras.thinking
        : request.reasoningOutput
          ? true
          : undefined;
    if (services.sessions) {
      session = await services.sessions.resolve(prepared, target.accountId, target.capabilities);
    } else {
      const conv = await target.adapter.createConversation(target.credential, {
        model: target.model,
        ...(explicitThinking !== undefined ? { thinking: explicitThinking } : {}),
      });
      session = {
        sessionId: `s_${randomUUID()}`,
        providerId: target.providerId,
        accountId: target.accountId,
        conversationId: conv.id,
        action: "NEW",
        outbound: {
          text: prepared.messages.map((m) => m.content).join("\n\n"),
          messages: prepared.messages,
        },
        turns: [],
      };
    }

    // Reuse server-side conversation IDs only on CONTINUE when the provider
    // declares remoteSession and a real remoteConversationId was captured.
    // Otherwise forward full prepared history so stateless adapters and
    // NEW/FORK/REPLAY-TAIL turns remain lossless.
    // Keep session.outbound untouched so commit() records only raw delta turns.
    const CN_PROVIDERS = new Set(["kimi", "deepseek", "qwen", "zai", "mimo", "tencent", "longcat"]);
    const LANG_NOTE = "Reply in the same language as the user's message (default to English for short greetings like 'hi').";
    const useRemoteContinue = Boolean(
      target.capabilities.remoteSession &&
      session.action === "CONTINUE" &&
      session.remoteConversationId &&
      !session.remoteConversationId.startsWith("conv_"),
    );
    const keepDeltaOnly = useRemoteContinue || Boolean(target.capabilities.messageTree);
    let outboundMessages = keepDeltaOnly ? session.outbound.messages : prepared.messages;
    if (useRemoteContinue && prepared.profile && outboundMessages?.length) {
      outboundMessages = outboundMessages.map((m) =>
        rewriteMessage(m, prepared.profile!, prepared.toolIds, prepared.externalToolNames),
      );
    }
    if (
      !useRemoteContinue &&
      outboundMessages &&
      CN_PROVIDERS.has(target.providerId) &&
      !outboundMessages.some((m) => /[\u4e00-\u9fff]/.test(m.content)) &&
      !outboundMessages.some((m) => m.role === "system" && /\b(language|english|chinese|reply in)\b/i.test(m.content))
    ) {
      if (outboundMessages[0]?.role === "system") {
        outboundMessages = [
          { ...outboundMessages[0], content: `${LANG_NOTE}\n\n${outboundMessages[0].content}` },
          ...outboundMessages.slice(1),
        ];
      } else {
        outboundMessages = [
          { role: "system", content: LANG_NOTE },
          ...outboundMessages,
        ];
      }
    }
    const outbound = keepDeltaOnly && outboundMessages === session.outbound.messages
      ? { ...session.outbound }
      : {
          ...session.outbound,
          messages: outboundMessages,
          text:
            outboundMessages && outboundMessages.length === 1
              ? outboundMessages[0]!.content
              : (outboundMessages ?? []).map((m) => `[${m.role}]\n${m.content}`).join("\n\n"),
        };
    if (media.uploads.length) {
      outbound.attachments = [...(outbound.attachments ?? []), ...media.uploads];
    }
    if (explicitThinking !== undefined || request.extras?.webSearch) {
      outbound.flags = {
        ...outbound.flags,
        ...(explicitThinking !== undefined ? { think: explicitThinking } : {}),
        ...(request.extras?.webSearch ? { search: true } : {}),
      };
    }

    const controller = new AbortController();
    if (request.signal) {
      if (request.signal.aborted) controller.abort();
      else request.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    const conversation = {
      id: useRemoteContinue ? session.remoteConversationId! : session.conversationId,
      providerId: target.providerId,
      accountId: target.accountId,
      model: target.model,
      ...(useRemoteContinue && session.parentMessageId !== undefined
        ? { parentMessageId: session.parentMessageId }
        : {}),
      ...(target.capabilities.remoteSession
        ? { keepConversation: Boolean(services.sessions) }
        : {}),
    };
    let capturedConvId: string | undefined;
    let capturedMsgId: string | undefined;
    async function* tapSessionEvents(source: AsyncIterable<ProviderEvent>): AsyncIterable<ProviderEvent> {
      for await (const ev of source) {
        if (ev.type === "message-id") {
          if (ev.conversationId && !ev.conversationId.startsWith("conv_")) {
            capturedConvId = ev.conversationId;
          }
          if (ev.id) {
            capturedMsgId = ev.id;
          }
        }
        yield ev;
      }
    }

    const events = tapSessionEvents(
      target.adapter.sendMessage(target.credential, conversation, outbound, controller.signal),
    );
    const resend = (messages: import("./architecture-types.js").InternalMessage[]) => {
      const retryMessages = useRemoteContinue && messages.length ? messages.slice(-1) : messages;
      return tapSessionEvents(
        target!.adapter.sendMessage(target!.credential, conversation, { ...outbound, messages: retryMessages }, controller.signal),
      );
    };

    const parsed = services.tools && prepared.profile
      ? services.tools.parseStream(events, prepared.profile, prepared, resend)
      : eventsToDeltas(events);

    const assembledCalls = new Map<number, { id: string; name: string; arguments: string }>();
    for await (const delta of parsed) {
      if (delta.files?.length && services.attachments?.materialize) {
        const local: NonNullable<NormalizedDelta["files"]> = [];
        for (const ref of delta.files) {
          try { local.push(await services.attachments.materialize(ref)); }
          catch { local.push(ref); }
        }
        delta.files = local;
      }
      if (!firstTokenAt && (delta.content || delta.reasoning)) {
        firstTokenAt = Date.now();
        metrics.observe(metricKeys.firstToken(target.providerId), firstTokenAt - started);
      }
      if (delta.finishReason) finishReason = delta.finishReason;
      if (delta.usage) lastUsage = delta.usage;
      if (delta.content) {
        assistantText += delta.content;
        metrics.inc(metricKeys.tokensTotal, delta.content.length);
      }
      if (delta.toolCalls?.length) {
        metrics.inc(metricKeys.toolCalls, delta.toolCalls.length);
        for (const tc of delta.toolCalls) {
          const existing = assembledCalls.get(tc.index) ?? { id: "", name: "", arguments: "" };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name = tc.function.name;
          if (tc.function?.arguments) existing.arguments += tc.function.arguments;
          assembledCalls.set(tc.index, existing);
        }
      }
      emit(services, {
        type: delta.toolCalls?.length ? "tool.call" : "request.chunk",
        at: Date.now(),
        requestId,
        providerId: target.providerId,
        accountId: target.accountId,
        data: { ...(delta.content ? { content: delta.content } : {}), ...(delta.toolCalls ? { calls: delta.toolCalls } : {}) },
      });
      yield delta;
    }

    if (services.sessions && session) {
      const activeSession = session;
      const lastIdx = activeSession.turns.at(-1)?.idx ?? -1;
      const newTurns: TurnRecord[] = (activeSession.outbound.messages ?? []).map((m, i) => ({
        idx: lastIdx + i + 1,
        role: m.role,
        content: m.content,
        cumulativeHash: "",
      }));
      let committedAssistant = assistantText;
      if (assembledCalls.size > 0 && prepared.profile) {
        const toolCalls = [...assembledCalls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, c]) => ({ id: c.id || `call_${c.name}`, name: c.name, arguments: c.arguments }));
        committedAssistant = rewriteMessage(
          { role: "assistant", content: assistantText, toolCalls },
          prepared.profile,
          new Map(),
          new Set(),
        ).content;
      }
      newTurns.push({
        idx: lastIdx + (activeSession.outbound.messages?.length ?? 0) + 1,
        role: "assistant",
        content: committedAssistant,
        cumulativeHash: "",
      });
      await services.sessions.commit(session, {
        turns: newTurns,
        usage: lastUsage,
        ...(capturedConvId ? { remoteConversationId: capturedConvId } : {}),
        ...(capturedMsgId ? { lastRemoteMessageId: capturedMsgId } : {}),
      });
    }
    services.router?.onSuccess(target);
    emit(services, {
      type: "request.finished",
      at: Date.now(),
      requestId,
      providerId: target.providerId,
      accountId: target.accountId,
      data: { finishReason, durationMs: Date.now() - started },
    });
    return { target, session, finishReason };
  } catch (err) {
    const error = mapToBridgeError(err, {
      providerId: target?.providerId,
      accountId: target?.accountId,
      requestId,
    });
    metrics.inc(metricKeys.errors(error.code));
    if (error.code === "AUTH_EXPIRED") metrics.inc(metricKeys.authFailures);
    if (target) services.router?.onFailure(target, err);
    services.onError?.(error, target);
    emit(services, {
      type: error.code === "AUTH_EXPIRED" ? "auth.expired" : "log",
      at: Date.now(),
      requestId,
      providerId: target?.providerId,
      data: { level: "error", code: error.code, message: error.message },
    });
    throw error;
  }
}

/** List models for the control plane. */
export function availableModels(): ReturnType<typeof listModels> {
  return listModels();
}
