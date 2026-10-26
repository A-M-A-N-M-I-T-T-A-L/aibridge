/**
 * OpenAI-compatible local gateway: POST /v1/chat/completions + GET /v1/models.
 * Routes a request to whichever provider backs the requested model, using the
 * session captured via `websession login`.
 */
import Fastify, { type FastifyInstance } from "fastify";
import type { ChatChunk, ChatMessage, ChatOptions } from "../core/types.js";
import { getProvider } from "../core/registry.js";
import { loadSession, removeSession, saveSession } from "../core/session-store.js";
import {
  AuthExpiredError,
  NotLoggedInError,
  ProviderRequestError,
  WebsessionError,
} from "../core/errors.js";
import { interactiveLogin } from "../core/login.js";
import { chunkPayload, completePayload, accumulate } from "./openai.js";

export interface GatewayOptions {
  port?: number;
  host?: string;
  /** When a call fails with an expired session, re-open the browser for login and retry once. */
  autoReauth?: boolean;
  logger?: boolean;
}

export interface GatewayHandle {
  fastify: FastifyInstance;
  url: string;
  start(): Promise<void>;
  close(): Promise<void>;
}

function openaiError(reply: (payload: unknown) => void, status: number, message: string, code: string): void {
  reply({ error: { message, type: "websession_" + code, code } } as never);
}

export function createGateway(opts: GatewayOptions = {}): GatewayHandle {
  const port = opts.port ?? 8787;
  const host = opts.host ?? "127.0.0.1";
  const fastify = Fastify({ logger: opts.logger ?? false });
  const url = `http://${host}:${port}`;

  fastify.get("/", async () => ({
    name: "websession gateway",
    version: "0.1.0",
    endpoints: ["GET /v1/models", "POST /v1/chat/completions"],
    docs: "https://github.com/websession/websession",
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
        owned_by: "websession:" + m.provider,
        meta: { provider: m.provider, beta: Boolean(m.beta) },
      })),
    };
  });

  fastify.post("/v1/chat/completions", async (request, reply) => {
    const body = request.body as {
      model?: string;
      messages?: ChatMessage[];
      stream?: boolean;
    } | null;
    if (!body?.model || !Array.isArray(body.messages) || body.messages.length === 0) {
      openaiError(reply as never, 400, "model and messages[] are required", "bad_request");
      return reply;
    }

    const { resolveTarget } = await import("../core/registry.js");
    const target = resolveTarget(body.model);
    if (!target) {
      openaiError(
        reply as never,
        404,
        `Unknown model '${body.model}'. Run "websession models" to see available.`,
        "unknown_model",
      );
      return reply;
    }

    const attempt = async (auth: NonNullable<Awaited<ReturnType<typeof loadSession>>>) => {
      const chunks: ChatChunk[] = [];
      for await (const c of target.provider.chat(auth, body.messages as ChatMessage[], {
        model: target.model,
        signal: new AbortController().signal,
      } satisfies ChatOptions)) {
        chunks.push(c);
      }
      return chunks;
    };

    // ── streaming --------------------------------------------------------
    const streaming = body.stream === true;
    let auth = await loadSession(target.provider.id);
    if (!auth) {
      openaiError(
        reply as never,
        401,
        `No session for '${target.provider.id}'. Run: websession login ${target.provider.id}`,
        "login_required",
      );
      return reply;
    }

    try {
      if (!streaming) {
        const chunks = await attempt(auth);
        const { text, reasoning } = accumulate(chunks);
        const id = `chatcmpl-${crypto.randomUUID()}`;
        await reply.send(completePayload(id, body.model, text, reasoning));
        return reply;
      }

      // stream to client as SSE
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const id = `chatcmpl-${crypto.randomUUID()}`;
      const write = (obj: unknown) => reply.raw.write(`data: ${JSON.stringify(obj)}\n\n`);

      write(chunkPayload(id, body.model, { rolenever: "assistant" } as never));
      try {
        for await (const c of target.provider.chat(auth, body.messages as ChatMessage[], {
          model: target.model,
        })) {
          write(
            chunkPayload(id, body.model, {
              ...(c.content ? { content: c.content } : {}),
              ...(c.reasoning ? { reasoning_content: c.reasoning } : {}),
            }),
          );
        }
        write(chunkPayload(id, body.model, {}, true));
        reply.raw.write("data: [DONE]\n\n");
      } finally {
        reply.raw.end();
      }
      return reply;
    } catch (err) {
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
              await reply.send(completePayload(`chatcmpl-${crypto.randomUUID()}`, body.model, text, reasoning));
              return reply;
            } catch (retryErr) {
              openaiError(
                reply as never,
                502,
                `Retry after re-login failed: ${(retryErr as Error).message}`,
                "upstream_error",
              );
              return reply;
            }
          }
        }
        openaiError(
          reply as never,
          401,
          `Session for '${target.provider.id}' expired. Run: websession login ${target.provider.id}`,
          "session_expired",
        );
        return reply;
      }
      if (err instanceof ProviderRequestError || err instanceof WebsessionError) {
        openaiError(reply as never, 502, (err as Error).message, "upstream_error");
        return reply;
      }
      throw err;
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
