/**
 * aibridge daemon: one process exposing the OpenAI-compatible API, the
 * control plane (REST + WS) and the bundled dashboard (§14).
 */
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import type { BridgeConfig } from "../config/schema.js";
import { loadConfig, ensureApiKey, configFile, verifyApiKey } from "../config/index.js";
import { EventBus } from "../control/events.js";
import { registerControlApi, type ControlApiHandle } from "../control/api.js";
import { recordRequestHistory, type DaemonContext, type OrchestratorRunRecord } from "../control/context.js";
import { TaskManager } from "../control/tasks.js";
import { McpManager } from "../control/mcp.js";
import { AuthManager } from "../auth/manager.js";
import { createVault } from "../auth/vault.js";
import { RateLimitedRouter } from "../router/router.js";
import { createSessionManager } from "../sessions/manager.js";
import { ToolEmulatorImpl } from "../tools/emulator.js";
import { AttachmentServiceImpl } from "../media/attachments.js";
import { handleChat, availableModels } from "../core/pipeline.js";
import { normalizeRequest } from "../core/normalizer.js";
import { translateToSse, accumulateDeltas, completePayload } from "../core/stream-translator.js";
import { resolveTarget } from "../core/registry.js";
import { loadSession, sessionOverview } from "../core/session-store.js";
import { authToCredential } from "../providers/adapter-bridge.js";
import { mapToBridgeError } from "../observability/errors.js";
import { Logger, configureLogger, newRequestId, type LogRecord } from "../observability/logger.js";
import { metrics, metricKeys } from "../observability/metrics.js";
import { createOrchestrator } from "../orchestrator/index.js";
import { VERSION } from "../version.js";

export interface DaemonOptions {
  port?: number;
  host?: string;
  config?: BridgeConfig;
  configPath?: string;
  logLevel?: "debug" | "info" | "warn" | "error";
  logRequests?: boolean;
  onLog?: (line: string) => void;
  /** Generate a key on first run when missing (default false to keep loopback clients working). */
  generateKey?: boolean;
  /** Headless mode: skip the bundled /ui dashboard (API + control REST/WS only). */
  noUi?: boolean;
}

export interface DaemonHandle {
  fastify: FastifyInstance;
  url: string;
  context: DaemonContext;
  start(): Promise<void>;
  close(): Promise<void>;
}

function corsHeaders(origin: string | undefined): Record<string, string> {
  if (!origin) return {};
  let allowed = origin === "https://a-m-a-n-m-i-t-t-a-l.github.io";
  if (!allowed) {
    try {
      const u = new URL(origin);
      allowed = u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    } catch { allowed = false; }
  }
  if (!allowed) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, authorization, x-aibridge-token",
    vary: "Origin",
  };
}

function providerFromModel(model: string): string {
  const target = resolveTarget(model);
  if (target) return target.provider.id;
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : "unknown";
}

const AUTO_FAILOVER_CODES = new Set([
  "AUTH_EXPIRED",
  "RATE_LIMITED",
  "QUOTA_EXHAUSTED",
  "PROVIDER_DEGRADED",
  "PROVIDER_UPSTREAM_ERROR",
  "TIMEOUT",
]);

interface FailedAttempt {
  provider: string;
  model?: string;
  code: string;
  message: string;
}

function usageTotal(raw: unknown): number | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as { total_tokens?: number; totalTokens?: number; prompt_tokens?: number; completion_tokens?: number; promptTokens?: number; completionTokens?: number };
  if (typeof u.total_tokens === "number" && u.total_tokens > 0) return u.total_tokens;
  if (typeof u.totalTokens === "number" && u.totalTokens > 0) return u.totalTokens;
  const p = u.prompt_tokens ?? u.promptTokens;
  const c = u.completion_tokens ?? u.completionTokens;
  if (typeof p === "number" || typeof c === "number") return (p ?? 0) + (c ?? 0);
  return undefined;
}

export async function createDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  const config = opts.config ?? (opts.generateKey ? await ensureApiKey(opts.configPath) : await loadConfig(opts.configPath));
  const port = opts.port ?? config.server.port;
  const host = opts.host ?? config.server.host;
  const url = `http://${host}:${port}`;
  const eventBus = new EventBus();
  const logs: LogRecord[] = [];
  const logger = configureLogger({
    level: opts.logLevel ?? "info",
    redact: config.privacy.redact,
    sink: (record) => {
      logs.push(record);
      if (logs.length > 2000) logs.shift();
      eventBus.publish({ type: "log", at: Date.parse(record.time), requestId: record.requestId, data: record as unknown as Record<string, unknown> });
      if (opts.logRequests) opts.onLog?.(JSON.stringify(record));
    },
  });

  const vault = await createVault();
  if (vault.warning) logger.warn("vault key source", { warning: vault.warning });
  const auth = await new AuthManager({ vault, onEvent: (e) => eventBus.publish(e) }).init();

  // Sync saved sessions from sessions.json into AuthManager without live network probes.
  try {
    const overview = await sessionOverview();
    for (const rec of overview) {
      const saved = await loadSession(rec.provider);
      if (!saved) continue;
      const accountId = `${rec.provider}:default`;
      const existing = auth.get(accountId);
      const savedTs = Date.parse(saved.capturedAt) || 0;
      if (!existing || savedTs > (existing.credential?.capturedAt ?? 0)) {
        await auth.register(authToCredential(saved, accountId), false);
      }
    }
  } catch (err) {
    logger.warn("failed to sync saved sessions", { message: (err as Error).message });
  }

  const router = new RateLimitedRouter({ auth, config, onEvent: (e) => eventBus.publish(e) });
  const sessions = createSessionManager({
    ttlMinutes: config.session.ttlMinutes,
    maxPerAccount: config.session.maxPerAccount,
    keepRemoteHistory: config.session.keepRemoteHistory,
    hashIgnore: config.session.hashIgnore,
    contextTokens: 32_000,
  });
  const tools = new ToolEmulatorImpl({
    defaultProfile: config.tools.defaultProfile,
    streamArguments: config.tools.streamArguments,
    maxRepairRetries: config.tools.maxRepairRetries,
    onEvent: (e) => eventBus.publish({ type: "log", at: Date.now(), data: e }),
  });
  const attachments = new AttachmentServiceImpl({ maxPromptChars: 100_000 });
  const workspaceRoot = process.cwd();
  const taskManager = new TaskManager({ defaultCwd: workspaceRoot, eventBus });
  const mcpManager = new McpManager({ eventBus });
  await mcpManager.init();

  const fastify = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024 });
  const runs = new Map<string, OrchestratorRunRecord>();
  const orchestrator = createOrchestrator(config, runs, eventBus);

  const ctx: DaemonContext = {
    config, eventBus, auth, router, sessions, runs, logs,
    requestHistory: [],
    workspaceRoot,
    taskManager,
    mcpManager,
    sessionToken: crypto.randomUUID(),
    startedAt: Date.now(),
    configPath: opts.configPath ?? configFile(),
    services: {
      attachments, tools, sessions, router, orchestrator,
      eventBus: (e) => eventBus.publish(e),
      logger,
      onError: (err) => logger.error("pipeline error", { code: err.code, message: err.message }),
    },
  };
  ctx.fastify = fastify;

  fastify.addHook("onRequest", async (request, reply) => {
    for (const [k, v] of Object.entries(corsHeaders(request.headers.origin))) reply.header(k, v);
    if (request.method === "OPTIONS") {
      reply.header("access-control-max-age", "600");
      return reply.code(204).send();
    }
  });

  fastify.get("/", async () => ({
    name: "aibridge daemon", version: VERSION, url,
    endpoints: ["GET /v1/models", "POST /v1/chat/completions", "GET /ui", "GET /events", "GET /api/*"],
  }));
  fastify.get("/health", async () => ({ ok: true, uptimeMs: Date.now() - ctx.startedAt }));

  fastify.get("/v1/models", async () => {
    const now = Math.floor(Date.now() / 1000);
    return {
      object: "list",
      data: [
        {
          id: "auto",
          object: "model",
          created: now,
          owned_by: "aibridge:router",
          meta: { provider: "auto", beta: false, auto: true, reasoning: true },
        },
        ...availableModels().map((m) => ({
          id: m.id, object: "model", created: now, owned_by: "aibridge:" + m.provider,
          meta: { provider: m.provider, beta: Boolean(m.beta), capabilities: undefined },
        })),
      ],
    };
  });

  fastify.post("/v1/chat/completions", async (request, reply) => {
    const started = Date.now();
    const requestId = newRequestId();
    const log = logger.child(requestId);
    const provided = String(request.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const keyCheck = verifyApiKey(ctx.config, provided);
    if (!keyCheck.valid) {
      if (keyCheck.expired) {
        return openaiError(reply, 401, "API key has expired", "api_key_expired");
      }
      return openaiError(reply, 401, "invalid API key", "invalid_api_key");
    }
    let req;
    try {
      req = normalizeRequest(request.body as Record<string, unknown>);
    } catch (err) {
      return openaiError(reply, 400, (err as Error).message, "bad_request");
    }
    req.id = requestId;
    const providerId = providerFromModel(req.model);
    const abort = new AbortController();
    req.signal = abort.signal;
    const streaming = req.stream;
    const reasoningOutput = ctx.config.reasoning.output;
    const includeUsage = Boolean(req.extras?.includeUsage);

    log.info("request started", { model: req.model, stream: streaming, messages: req.messages.length, tools: req.tools?.length ?? 0 });
    metrics.inc(metricKeys.requests());
    const isAuto = req.model.toLowerCase() === "auto" || req.model.toLowerCase() === "aibridge/auto";
    const maxAttempts = isAuto ? 6 : 1;
    const baseExcluded = Array.isArray(req.extras?.excludeProviders)
      ? (req.extras.excludeProviders as unknown[]).filter((v): v is string => typeof v === "string")
      : [];
    const excludedProviders = new Set<string>(baseExcluded);
    const failedAttempts: FailedAttempt[] = [];
    let routedTarget: { providerId: string; model: string } | undefined;
    let resolvedProvider = providerId;
    let emittedAny = false;
    let streamFinished = false;

    const makeAttemptReq = () => ({
      ...req,
      extras: {
        ...(req.extras ?? {}),
        ...(excludedProviders.size ? { excludeProviders: [...excludedProviders] } : {}),
      },
    });
    const makeAttemptServices = () => ({
      ...ctx.services,
      router: {
        select: async (r: typeof req, s?: AbortSignal) => {
          const t = await router.select(r, s);
          routedTarget = { providerId: t.providerId, model: t.model };
          resolvedProvider = t.providerId;
          return t;
        },
        onSuccess: (t: Parameters<typeof router.onSuccess>[0]) => router.onSuccess(t),
        onFailure: (t: Parameters<typeof router.onFailure>[0], e: unknown) => router.onFailure(t, e),
        status: () => router.status?.(),
      },
    });

    async function* runWithAutoFailover() {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        routedTarget = undefined;
        emittedAny = false;
        streamFinished = false;
        try {
          const gen = handleChat(makeAttemptReq(), makeAttemptServices());
          const it = gen[Symbol.asyncIterator]();
          for (;;) {
            const step = await it.next();
            if (step.done) {
              if (step.value?.target?.providerId) {
                resolvedProvider = step.value.target.providerId;
                routedTarget = { providerId: step.value.target.providerId, model: step.value.target.model };
              }
              streamFinished = true;
              return;
            }
            const d = step.value;
            if (d.content || d.reasoning || d.toolCalls?.length) {
              emittedAny = true;
            }
            yield d;
          }
        } catch (err) {
          const e = mapToBridgeError(err, { requestId });
          const failedProvider = routedTarget?.providerId;
          const canRetry =
            isAuto &&
            attempt + 1 < maxAttempts &&
            !emittedAny &&
            !abort.signal.aborted &&
            Boolean(failedProvider) &&
            AUTO_FAILOVER_CODES.has(e.code);
          if (!canRetry) throw e;
          excludedProviders.add(failedProvider!);
          failedAttempts.push({
            provider: failedProvider!,
            model: routedTarget?.model,
            code: e.code,
            message: e.message,
          });
          log.warn("auto failover retrying next provider", {
            failedProvider,
            code: e.code,
            attempt: attempt + 1,
            maxAttempts,
          });
        }
      }
    }

    const result = runWithAutoFailover();

    if (!streaming) {
      try {
        const acc = await accumulateDeltas(result, { reasoningOutput });
        const body = completePayload(requestId, req.model, acc, reasoningOutput) as ReturnType<typeof completePayload> & { x_aibridge?: Record<string, unknown> };
        const actualProvider = routedTarget?.providerId ?? resolvedProvider;
        const routedId = routedTarget ? `${routedTarget.providerId}/${routedTarget.model}` : req.model;
        if (routedTarget) {
          reply.header("x-aibridge-routed-model", routedId);
          body.x_aibridge = {
            ...(body.x_aibridge ?? {}),
            routed_to: routedId,
            ...(failedAttempts.length ? { failed_attempts: failedAttempts } : {}),
          };
        }
        // stream-translator's accumulateDeltas forwards snake_case usage from NormalizedDelta
        // while completePayload reads camelCase UsageInfo; normalize non-zero counts here.
        const rawUsage = acc.usage as unknown as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; estimated?: boolean } | undefined;
        if (rawUsage && body.usage.total_tokens === 0 && (rawUsage.total_tokens || rawUsage.prompt_tokens || rawUsage.completion_tokens)) {
          body.usage.prompt_tokens = rawUsage.prompt_tokens ?? body.usage.prompt_tokens;
          body.usage.completion_tokens = rawUsage.completion_tokens ?? body.usage.completion_tokens;
          body.usage.total_tokens = rawUsage.total_tokens ?? body.usage.prompt_tokens + body.usage.completion_tokens;
        }
        const chars = acc.text.length + acc.reasoning.length + (acc.toolCalls.length ? JSON.stringify(acc.toolCalls).length : 0);
        const tokensEst = usageTotal(acc.usage) ?? Math.ceil(chars / 4);
        recordRequestHistory(ctx, {
          at: started,
          provider: actualProvider,
          model: isAuto ? routedId : req.model,
          status: 200,
          latencyMs: Date.now() - started,
          ok: true,
          tokensEst,
          stream: false,
        });
        log.info("request finished", { finishReason: body.choices[0]?.finish_reason, routedTo: routedId, ms: Date.now() - started });
        return reply.send(body);
      } catch (err) {
        const e = mapToBridgeError(err, { requestId });
        recordRequestHistory(ctx, {
          at: started,
          provider: routedTarget?.providerId ?? resolvedProvider,
          model: req.model,
          status: e.status,
          latencyMs: Date.now() - started,
          ok: false,
          tokensEst: 0,
          stream: false,
        });
        return sendError(reply, err, requestId, log);
      }
    }

    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...corsHeaders(request.headers.origin),
    });
    // Client disconnect aborts the upstream adapter and frees the account slot (§9).
    reply.raw.once("close", () => { if (!reply.raw.writableEnded) abort.abort(); });

    let streamOk = true;
    let streamStatus = 200;
    let streamChars = 0;
    let streamUsageTokens: number | undefined;
    let sentRoutedMeta = false;
    async function* trackedDeltas() {
      for await (const d of result) {
        if (d.content) streamChars += d.content.length;
        if (d.reasoning) streamChars += d.reasoning.length;
        if (d.toolCalls?.length) streamChars += JSON.stringify(d.toolCalls).length;
        const t = usageTotal(d.usage);
        if (t !== undefined) streamUsageTokens = t;
        yield d;
      }
    }

    try {
      for await (const line of translateToSse(trackedDeltas(), {
        id: requestId, model: req.model, reasoningOutput, includeUsage,
        keepAliveMs: 12_000,
        signal: abort.signal,
      })) {
        if (!reply.raw.destroyed) {
          if (!sentRoutedMeta && routedTarget && (emittedAny || streamFinished) && line.startsWith("data: {")) {
            try {
              const obj = JSON.parse(line.slice(6)) as Record<string, unknown>;
              obj.x_aibridge = {
                ...((obj.x_aibridge as Record<string, unknown>) ?? {}),
                routed_to: `${routedTarget.providerId}/${routedTarget.model}`,
                ...(failedAttempts.length ? { failed_attempts: failedAttempts } : {}),
              };
              reply.raw.write(`data: ${JSON.stringify(obj)}\n\n`);
              sentRoutedMeta = true;
              continue;
            } catch {
              /* fall through and write raw line */
            }
          }
          reply.raw.write(line);
        }
      }
    } catch (err) {
      const e = mapToBridgeError(err, { requestId });
      streamOk = false;
      streamStatus = e.status;
      log.error("stream error", { code: e.code, message: e.message });
      if (!reply.raw.destroyed) {
        reply.raw.write(`data: ${JSON.stringify(e.toOpenAI())}\n\n`);
        reply.raw.write("data: [DONE]\n\n");
      }
    } finally {
      const routedId = routedTarget ? `${routedTarget.providerId}/${routedTarget.model}` : req.model;
      recordRequestHistory(ctx, {
        at: started,
        provider: resolvedProvider,
        model: isAuto && routedTarget ? routedId : req.model,
        status: streamStatus,
        latencyMs: Date.now() - started,
        ok: streamOk && !abort.signal.aborted,
        tokensEst: streamUsageTokens ?? Math.ceil(streamChars / 4),
        stream: true,
      });
      reply.raw.end();
    }
    return reply;
  });

  const control: ControlApiHandle = registerControlApi(fastify, ctx, { noUi: opts.noUi });

  let closing = false;
  let validateTimer: NodeJS.Timeout | undefined;
  const scheduleInitialValidation = (): void => {
    if (validateTimer || closing) return;
    validateTimer = setTimeout(() => {
      validateTimer = undefined;
      if (closing) return;
      const accounts = auth.list().filter((s) => s.credential && s.state === "ACTIVE");
      void Promise.allSettled(
        accounts.map(async (s) => {
          if (closing) return;
          const cur = auth.get(s.accountId);
          if (!cur || cur.state !== "ACTIVE") return;
          await auth.validate(s.accountId);
        }),
      );
    }, 250);
    validateTimer.unref?.();
  };

  const start = async (): Promise<void> => {
    await fastify.listen({ port, host });
    scheduleInitialValidation();
  };
  const close = async (): Promise<void> => {
    closing = true;
    if (validateTimer) {
      clearTimeout(validateTimer);
      validateTimer = undefined;
    }
    await Promise.allSettled([taskManager.closeAll(), mcpManager.closeAll()]);
    control.close();
    sessions.close?.().catch(() => {});
    auth.stop();
    router.close();
    await fastify.close();
  };
  return { fastify, url, context: ctx, start, close };
}

function openaiError(reply: FastifyReply, status: number, message: string, code: string): FastifyReply {
  return reply.code(status).send({ error: { message, type: "bridge_error", code } });
}

function sendError(reply: FastifyReply, err: unknown, requestId: string, log: Logger): FastifyReply {
  const e = mapToBridgeError(err, { requestId });
  log.error("request failed", { code: e.code, message: e.message });
  return reply.code(e.status).send(e.toOpenAI());
}
