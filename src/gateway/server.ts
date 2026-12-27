/**
 * OpenAI-compatible local gateway: POST /v1/chat/completions + GET /v1/models.
 * Routes a request to whichever provider backs the requested model, using the
 * session captured via `aibridge login`.
 */
import Fastify, { type FastifyInstance } from "fastify";
import type { ChatChunk, ChatMessage, ChatOptions } from "../core/types.js";
import { loadSession, removeSession, saveSession } from "../core/session-store.js";
import {
  AuthExpiredError,
  NotLoggedInError,
  ProviderRequestError,
  AibridgeError,
} from "../core/errors.js";
import { interactiveLogin } from "../core/login.js";
import { chunkPayload, completePayload, accumulate } from "./openai.js";
import { VERSION } from "../version.js";

export interface GatewayOptions {
  port?: number;
  host?: string;
  /** When a call fails with an expired session, re-open the browser for login and retry once. */
  autoReauth?: boolean;
  logger?: boolean;
  /** Opt-in one-line request log (metadata only — never message content). */
  logRequests?: boolean;
  /** Where log lines go when `logRequests` is on (default: console.log). */
  onLog?: (line: string) => void;
}

export interface GatewayHandle {
  fastify: FastifyInstance;
  url: string;
  start(): Promise<void>;
  close(): Promise<void>;
}

/** Minimal structural slice of FastifyReply we need (avoids importing types). */
interface ErrorReply {
  status(code: number): ErrorReply;
  send(payload?: unknown): unknown;
}

/**
 * OpenAI-shaped error with the CORRECT http status. (The old signature treated
 * `reply` as a callable, which crashed every error path into a generic 500 —
 * caught by tests/gateway.test.ts on 2026-10-27.)
 */
function openaiError(reply: ErrorReply, status: number, message: string, code: string): void {
  reply.status(status).send({ error: { message, type: "aibridge_" + code, code } });
}

/**
 * Browser callers (the docs site's assistant, local dev servers) need CORS,
 * but the gateway holds live sessions: reflect only loopback origins and the
 * published site. A random website must never be able to spend a user's
 * captured sessions.
 */
function corsHeaders(origin: string | undefined): Record<string, string> {
  if (!origin) return {};
  let allowed = origin === "https://a-m-a-n-m-i-t-t-a-l.github.io";
  if (!allowed) {
    try {
      const u = new URL(origin);
      allowed =
        u.protocol === "http:" &&
        (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]");
    } catch {
      allowed = false;
    }
  }
  if (!allowed) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    vary: "Origin",
  };
}

/**
 * Count total request message characters for the log line — metadata only,
 * never the content itself.
 */
function msgStats(messages: ChatMessage[] | undefined): { msgs: number; chars: number } {
  const msgs = Array.isArray(messages) ? messages.length : 0;
  const chars = (Array.isArray(messages) ? messages : []).reduce((n, m) => n + (m.content?.length ?? 0), 0);
  return { msgs, chars };
}

export function createGateway(opts: GatewayOptions = {}): GatewayHandle {
  const port = opts.port ?? 8787;
  const host = opts.host ?? "127.0.0.1";
  const fastify = Fastify({ logger: opts.logger ?? false });
  const url = `http://${host}:${port}`;

  fastify.addHook("onRequest", async (request, reply) => {
    const headers = corsHeaders(request.headers.origin);
    for (const [name, value] of Object.entries(headers)) reply.header(name, value);
    if (request.method === "OPTIONS" && Object.keys(headers).length > 0) {
      reply.header("access-control-max-age", "600");
      return reply.code(204).send();
    }
  });

  /** Request log line sink (opt-in, injectable for tests). */
  const logReq = (line: string, ms: number): void => {
    if (!opts.logRequests) return;
    const line2 = `${line} in ${ms}ms`;
    if (opts.onLog) opts.onLog(line2);
    else console.log(line2);
  };

  fastify.get("/", async () => ({
    name: "aibridge gateway",
    version: VERSION,
    endpoints: ["GET /v1/models", "POST /v1/chat/completions"],
    docs: "https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge",
  }));

  fastify.get("/health", async () => ({ ok: true }));

  fastify.get("/v1/models", async () => {
    const { listModels } = await import("../core/registry.js");
    const now = Math.floor(Date.now() / 1000);
    return {
      object: "list",
      data: listModels().map((m) => ({
        id: m.id,
        object: "model",
        created: now,
        owned_by: "aibridge:" + m.provider,
        meta: { provider: m.provider, beta: Boolean(m.beta) },
      })),
    };
  });

  fastify.post("/v1/chat/completions", async (request, reply) => {
    const started = Date.now();
    const body = request.body as {
      model?: string;
      messages?: ChatMessage[];
      stream?: boolean;
    } | null;
    const { msgs, chars } = msgStats(body?.messages);
    const summary = `model=${body?.model ?? "?"} stream=${body?.stream === true} msgs=${msgs} chars=${chars}`;
    if (!body?.model || !Array.isArray(body.messages) || body.messages.length === 0) {
      logReq(`${summary} -> 400 bad_request`, Date.now() - started);
      openaiError(reply, 400, "model and messages[] are required", "bad_request");
      return reply;
    }

    const { resolveTarget } = await import("../core/registry.js");
    const target = resolveTarget(body.model);
    if (!target) {
      logReq(`${summary} -> 404 unknown_model`, Date.now() - started);
      openaiError(
        reply,
        404,
        `Unknown model '${body.model}'. Run "aibridge models" to see available.`,
        "unknown_model",
      );
      return reply;
    }

    const abortController = new AbortController();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) abortController.abort();
    };
    reply.raw.once("close", onClose);

    const attempt = async (auth: NonNullable<Awaited<ReturnType<typeof loadSession>>>) => {
      const chunks: ChatChunk[] = [];
      for await (const c of target.provider.chat(auth, body.messages as ChatMessage[], {
        model: target.model,
        signal: abortController.signal,
      } satisfies ChatOptions)) {
        chunks.push(c);
      }
      return chunks;
    };

    // ── streaming --------------------------------------------------------
    const streaming = body.stream === true;
    let auth = await loadSession(target.provider.id);
    if (!auth) {
      reply.raw.off("close", onClose);
      logReq(`${summary} -> 401 login_required provider=${target.provider.id}`, Date.now() - started);
      openaiError(
        reply,
        401,
        `No session for '${target.provider.id}'. Run: aibridge login ${target.provider.id}`,
        "login_required",
      );
      return reply;
    }

    try {
      if (!streaming) {
        const chunks = await attempt(auth);
        if (abortController.signal.aborted) {
          logReq(`${summary} -> client_aborted provider=${target.provider.id}`, Date.now() - started);
          return reply;
        }
        const { text, reasoning } = accumulate(chunks);
        logReq(`${summary} -> 200 ok provider=${target.provider.id} out=${text.length}c`, Date.now() - started);
        const id = `chatcmpl-${crypto.randomUUID()}`;
        await reply.send(completePayload(id, body.model, text, reasoning));
        return reply;
      }

      // stream to client as SSE
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...corsHeaders(request.headers.origin),
      });
      const id = `chatcmpl-${crypto.randomUUID()}`;
      const write = (obj: unknown) => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(`data: ${JSON.stringify(obj)}\n\n`);
        }
      };
      let streamed = 0;
      let streamErr: string | undefined;

      write(chunkPayload(id, body.model, { role: "assistant" }));
      try {
        for await (const c of target.provider.chat(auth, body.messages as ChatMessage[], {
          model: target.model,
          signal: abortController.signal,
        })) {
          if (abortController.signal.aborted || reply.raw.destroyed) break;
          streamed += c.content?.length ?? 0;
          write(
            chunkPayload(id, body.model, {
              ...(c.content ? { content: c.content } : {}),
              ...(c.reasoning ? { reasoning_content: c.reasoning } : {}),
            }),
          );
        }
        if (!abortController.signal.aborted && !reply.raw.destroyed) {
          write(chunkPayload(id, body.model, {}, true));
          reply.raw.write("data: [DONE]\n\n");
        }
      } catch (streamFailure) {
        if (!abortController.signal.aborted) {
          streamErr = (streamFailure as Error).message;
          throw streamFailure;
        }
      } finally {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
        logReq(
          streamErr
            ? `${summary} -> stream_error provider=${target.provider.id} out=${streamed}c: ${streamErr.slice(0, 160)}`
            : abortController.signal.aborted
              ? `${summary} -> client_aborted provider=${target.provider.id} out=${streamed}c`
              : `${summary} -> 200 stream ok provider=${target.provider.id} out=${streamed}c`,
          Date.now() - started,
        );
      }
      return reply;
    } catch (err) {
      if (abortController.signal.aborted) {
        logReq(`${summary} -> client_aborted provider=${target.provider.id}`, Date.now() - started);
        return reply;
      }
      if (err instanceof AuthExpiredError || err instanceof NotLoggedInError) {
        await removeSession(target.provider.id);
        if (opts.autoReauth && process.stdout.isTTY) {
          const again = await interactiveLogin(target.provider, {
            onStep: (m) => fastify.log.info(`[reauth ${target.provider.id}] ${m}`),
          }).catch(() => null);
          if (again) {
            await saveSession(again);
            try {
              const chunks = await attempt(again);
              const { text, reasoning } = accumulate(chunks);
              logReq(`${summary} -> 200 ok after reauth provider=${target.provider.id}`, Date.now() - started);
              await reply.send(completePayload(`chatcmpl-${crypto.randomUUID()}`, body.model, text, reasoning));
              return reply;
            } catch (retryErr) {
              logReq(`${summary} -> 502 retry_after_reauth_failed provider=${target.provider.id}`, Date.now() - started);
              openaiError(
                reply,
                502,
                `Retry after re-login failed: ${(retryErr as Error).message}`,
                "upstream_error",
              );
              return reply;
            }
          }
        }
        logReq(`${summary} -> 401 session_expired provider=${target.provider.id}`, Date.now() - started);
        openaiError(
          reply,
          401,
          `Session for '${target.provider.id}' expired. Run: aibridge login ${target.provider.id}`,
          "session_expired",
        );
        return reply;
      }
      if (err instanceof ProviderRequestError || err instanceof AibridgeError) {
        logReq(`${summary} -> 502 upstream_error provider=${target.provider.id}: ${(err as Error).message.slice(0, 160)}`, Date.now() - started);
        openaiError(reply, 502, (err as Error).message, "upstream_error");
        return reply;
      }
      logReq(`${summary} -> 500 internal: ${(err as Error).message.slice(0, 160)}`, Date.now() - started);
      throw err;
    } finally {
      reply.raw.off("close", onClose);
    }
  });

  const start = async (): Promise<void> => {
    await fastify.listen({ port, host });
  };
  const close = async (): Promise<void> => {
    await fastify.close();
  };

  return { fastify, url, start, close };
}
