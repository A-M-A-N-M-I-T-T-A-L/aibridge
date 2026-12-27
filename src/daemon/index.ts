/**
 * aibridge daemon: one process exposing the OpenAI-compatible API, the
 * control plane (REST + WS) and the bundled dashboard (§14).
 */
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import type { BridgeConfig } from "../config/schema.js";
import { loadConfig, ensureApiKey, configFile } from "../config/index.js";
import { EventBus } from "../control/events.js";
import { registerControlApi, type ControlApiHandle } from "../control/api.js";
import type { DaemonContext, OrchestratorRunRecord } from "../control/context.js";
import { AuthManager } from "../auth/manager.js";
import { createVault } from "../auth/vault.js";
import { RateLimitedRouter } from "../router/router.js";
import { createSessionManager } from "../sessions/manager.js";
import { ToolEmulatorImpl } from "../tools/emulator.js";
import { AttachmentServiceImpl } from "../media/attachments.js";
import { handleChat, availableModels } from "../core/pipeline.js";
import { normalizeRequest } from "../core/normalizer.js";
import { translateToSse, accumulateDeltas, completePayload } from "../core/stream-translator.js";
import { BridgeError, mapToBridgeError } from "../observability/errors.js";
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

  const fastify = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024 });
  const runs = new Map<string, OrchestratorRunRecord>();
  const orchestrator = createOrchestrator(config, runs, eventBus);

  const ctx: DaemonContext = {
    config, eventBus, auth, router, sessions, runs, logs,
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
      data: availableModels().map((m) => ({
        id: m.id, object: "model", created: now, owned_by: "aibridge:" + m.provider,
        meta: { provider: m.provider, beta: Boolean(m.beta), capabilities: undefined },
      })),
    };
  });

  fastify.post("/v1/chat/completions", async (request, reply) => {
    const started = Date.now();
    const requestId = newRequestId();
    const log = logger.child(requestId);
    if (ctx.config.server.apiKeys.length) {
      const provided = String(request.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      if (!ctx.config.server.apiKeys.includes(provided)) {
        return openaiError(reply, 401, "invalid API key", "invalid_api_key");
      }
    }
    let req;
    try {
      req = normalizeRequest(request.body as Record<string, unknown>);
    } catch (err) {
      return openaiError(reply, 400, (err as Error).message, "bad_request");
    }
    req.id = requestId;
    const abort = new AbortController();
    req.signal = abort.signal;
    const streaming = req.stream;
    const reasoningOutput = ctx.config.reasoning.output;
    const includeUsage = Boolean(req.extras?.includeUsage);

    log.info("request started", { model: req.model, stream: streaming, messages: req.messages.length });
    metrics.inc(metricKeys.requests());
    const result = handleChat(req, ctx.services);

    if (!streaming) {
      try {
        const acc = await accumulateDeltas(result, { reasoningOutput });
        const body = completePayload(requestId, req.model, acc, reasoningOutput);
        log.info("request finished", { finishReason: acc.finishReason, ms: Date.now() - started });
        return reply.send(body);
      } catch (err) {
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
    try {
      for await (const line of translateToSse(result, {
        id: requestId, model: req.model, reasoningOutput, includeUsage,
        keepAliveMs: 12_000,
        signal: abort.signal,
      })) {
        if (!reply.raw.destroyed) reply.raw.write(line);
      }
    } catch (err) {
      const e = mapToBridgeError(err, { requestId });
      log.error("stream error", { code: e.code, message: e.message });
      if (!reply.raw.destroyed) {
        reply.raw.write(`data: ${JSON.stringify(e.toOpenAI())}\n\n`);
        reply.raw.write("data: [DONE]\n\n");
      }
    } finally {
      reply.raw.end();
    }
    return reply;
  });

  const control: ControlApiHandle = registerControlApi(fastify, ctx, { noUi: opts.noUi });

  const start = async (): Promise<void> => { await fastify.listen({ port, host }); };
  const close = async (): Promise<void> => {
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
