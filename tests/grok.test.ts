import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import type { AuthData } from "../src/core/types.js";
import {
  GROK_ORIGIN,
  buildGrokPrompt,
  classifyChannel,
  formatGrokStreamError,
  grokProvider,
  grokSession,
  grokXGrokBlob,
  setGrokSocketFactory,
  stripGrokRenderTokens,
  type GrokSocket,
} from "../src/providers/grok.js";

const fakeAuth: AuthData = {
  provider: "grok",
  origin: GROK_ORIGIN,
  cookies: { sso: "sso-token", cf_clearance: "cf-1" },
  meta: { uid: "u-1" },
  headers: { "user-agent": "Mozilla/5.0 GrokTest" },
  capturedAt: new Date().toISOString(),
};

async function collect(gen: AsyncGenerator<{ content?: string; reasoning?: string; citations?: unknown; usage?: unknown }>) {
  const content: string[] = [];
  const reasoning: string[] = [];
  const citations: unknown[] = [];
  let usage: unknown;
  for await (const c of gen) {
    if (c.content) content.push(c.content);
    if (c.reasoning) reasoning.push(c.reasoning);
    if (c.citations) citations.push(c.citations);
    if (c.usage) usage = c.usage;
  }
  return { content: content.join(""), reasoning: reasoning.join(""), citations, usage };
}

const baseHandlers = [
  http.get(`${GROK_ORIGIN}/api/auth/session`, () =>
    HttpResponse.json({
      status: "authenticated",
      user: { userId: "u-1", sub: "sub-1", email: "me@x.ai" },
    }),
  ),
];

const server = setupServer(...baseHandlers);
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
afterEach(() => server.resetHandlers()); // validate() overrides must not leak into chat tests

describe("grok channel + text rules", () => {
  it("classifies channels by uppercase substring", () => {
    expect(classifyChannel("chat_reasoning")).toBe("reasoning");
    expect(classifyChannel("ANALYSIS_LANE")).toBe("reasoning");
    expect(classifyChannel("CHANNEL_ASSISTANT_RESPONSE")).toBe("content");
    expect(classifyChannel(undefined)).toBe("content");
    expect(classifyChannel("NOTETAKER_HEADER")).toBe("skip");
  });

  it("strips legacy grok:render tokens", () => {
    expect(stripGrokRenderTokens(`a<grok:render card_id="1" type="x">zz</grok:render>b`)).toBe("ab");
  });

  it("x_grok blob requests a temporary, memory-less session by default, and supports keep/resume", () => {
    const blob = grokXGrokBlob();
    expect(blob.is_temporary).toBe(true);
    expect(blob.disable_memory).toBe(true);
    expect(blob.keep_context).toBe(false);

    const kept = grokXGrokBlob({ keepConversation: true });
    expect(kept.is_temporary).toBe(false);
    expect(kept.keep_context).toBe(true);

    const resumed = grokXGrokBlob({ resumeConversationId: "conv-9" });
    expect(resumed.conversation_id).toBe("conv-9");
    expect(resumed.load_existing).toBe(true);
    expect(resumed.needs_history).toBe(false);
    expect(resumed.is_temporary).toBeUndefined();
  });

  it("folds multi-turn into one prompt", () => {
    expect(buildGrokPrompt([{ role: "user", content: "hi" }])).toBe("hi");
    const folded = buildGrokPrompt([
      { role: "system", content: "be terse" },
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
    ]);
    expect(folded).toContain("[System instructions]");
    expect(folded).toContain("Assistant: two");
  });
});

describe("grok session probe (msw REST)", () => {
  it("validate() accepts authenticated", async () => {
    await expect(grokProvider.validate(fakeAuth)).resolves.toBeUndefined();
  });

  it("validate() raises AuthExpiredError when unauthenticated", async () => {
    server.use(http.get(`${GROK_ORIGIN}/api/auth/session`, () => HttpResponse.json({ status: "unauthenticated" })));
    await expect(grokProvider.validate(fakeAuth)).rejects.toThrow(/unauthenticated/);
  });

  it("validate() surfaces account blocks", async () => {
    server.use(http.get(`${GROK_ORIGIN}/api/auth/session`, () => HttpResponse.json({ status: "blocked" })));
    await expect(grokProvider.validate(fakeAuth)).rejects.toThrow(/blocked/);
  });

  it("resolves uid from the live session.userId shape (no top-level user)", async () => {
    server.use(
      http.get(`${GROK_ORIGIN}/api/auth/session`, () =>
        HttpResponse.json({ status: "authenticated", session: { userId: "uuid-live-1", xUserId: "@me" } }),
      ),
    );
    const s = await grokSession(fakeAuth);
    expect(s).toMatchObject({ status: "authenticated", uid: "uuid-live-1" });
  });
});

/**
 * msw's ws interception only patches globalThis.WebSocket; the live transport
 * is the `ws` package (headers support for cookies), so gateway tests run
 * against an injected fake socket instead (see setGrokSocketFactory in grok.ts).
 */
class FakeGrokSocket implements GrokSocket {
  sent: Array<{ session_id?: string; event?: { type?: string } }> = [];
  private listeners: Record<string, Array<(ev: unknown) => void>> = {};

  constructor(private script: Record<string, unknown>[]) {}

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter((l) => l !== listener);
  }
  private fire(type: string, ev: unknown): void {
    for (const l of this.listeners[type] ?? []) l(ev);
  }
  private emit(obj: unknown): void {
    this.fire("message", { data: JSON.stringify(obj) });
  }
  open(): void {
    // setTimeout, not queueMicrotask: chat() attaches its open/message listeners
    // in the await continuation right after the factory returns, which runs
    // AFTER microtasks but BEFORE macrotasks
    setTimeout(() => this.fire("open", {}), 0);
  }
  send(data: string): void {
    const msg = JSON.parse(data) as { session_id?: string; event?: { type?: string } };
    this.sent.push(msg);
    if (msg.event?.type === "session.create") {
      this.emit({ session_id: "sid-1", event: { type: "session.created", event_id: "e1" } });
      this.emit({
        session_id: "sid-1",
        event: { type: "conversation.attached", event: { conversation: { id: "conv-1" } } },
      });
    }
    if (msg.session_id && msg.event?.type === "response.create") {
      for (const item of this.script) this.emit(item);
    }
  }
  close(): void {
    this.fire("close", {});
  }
}

function respond(script: Record<string, unknown>[]): void {
  setGrokSocketFactory(() => {
    const sock = new FakeGrokSocket(script);
    sock.open();
    return sock;
  });
}

/** The recorded item.create + response.create the pump must send, in order. */
function lastTurnCalls(sock: { sent: FakeGrokSocket["sent"] }): string[] {
  return sock.sent.map((m) => m.event?.type ?? "").slice(-2);
}

describe("grok chat pump (injected gateway socket)", () => {
  afterEach(() => setGrokSocketFactory(null));

  it("streams content, reasoning, citations and usage", async () => {
    const events = [
      { event: { type: "response.chunk", chunk: { text: { text: "Hello", channel: "CHANNEL_ASSISTANT_RESPONSE" } } } },
      { event: { type: "response.chunk", chunk: { text: { text: " thinking…", channel: "chat_reasoning" } } } },
      { event: { type: "response.chunk", chunk: { text: { text: "<grok:render card_id='1'></grok:render>", channel: "CHANNEL_ASSISTANT_RESPONSE" } } } },
      { event: { type: "response.search.result", result: { url: "https://x.ai", title: "xAI" } } },
      { event: { type: "response.done", response: { id: "resp-1", status: "completed", usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8 } } } },
    ];
    let sock!: FakeGrokSocket;
    setGrokSocketFactory(() => {
      sock = new FakeGrokSocket(events);
      sock.open();
      return sock;
    });
    const res = await collect(grokProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {}));
    expect(res.content).toBe("Hello");
    expect(res.reasoning).toBe(" thinking…");
    expect((res.citations as unknown).flat()).toEqual([{ url: "https://x.ai", title: "xAI" }]);
    expect(res.usage).toEqual({ prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 });
    expect(lastTurnCalls(sock)).toEqual(["conversation.item.create", "response.create"]);
  });

  it("resolves uid via the session probe when meta lacks it", async () => {
    respond([{ event: { type: "response.done", response: { status: "completed" } } }]);
    const res = await collect(
      grokProvider.chat({ ...fakeAuth, meta: {} }, [{ role: "user", content: "hi" }], { model: "grok-chat-auto" }),
    );
    expect(res.content).toBe("");
  });

  it("maps gateway error events to ProviderRequestError with 429 on quota", async () => {
    respond([{ event: { type: "error", error: { code: 23, message: "usage limit reached for your tier" } } }]);
    await expect(collect(grokProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {}))).rejects.toMatchObject({
      name: "ProviderRequestError",
      status: 429,
      message: expect.stringContaining("usage limit reached"),
    });
  });

  it("bails before opening a socket when opts.signal is already aborted", async () => {
    let opened = false;
    setGrokSocketFactory(() => {
      opened = true;
      const sock = new FakeGrokSocket([]);
      sock.open();
      return sock;
    });
    const ac = new AbortController();
    ac.abort(new Error("grok-cancelled"));
    await expect(
      collect(grokProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], { signal: ac.signal })),
    ).rejects.toThrow(/grok-cancelled/);
    expect(opened).toBe(false);
  });

  it("auth expiry before session setup yields AuthExpiredError semantics via session status", async () => {
    respond([{ event: { type: "session.ended" } }]);
    // session.ended with nothing streamed ⇒ request failure, not a stream truncation match
    await expect(collect(grokProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {}))).rejects.toThrow(
      /session\.ended before completion/,
    );
  });

  it("supports native session reuse: keeps Turn 1, sends resume/parent_response_id on Turn 2, and drops replayed Turn 1 frames", async () => {
    class ResumeFakeSocket implements GrokSocket {
      sent: Array<Record<string, unknown>> = [];
      private listeners: Record<string, Array<(ev: unknown) => void>> = {};
      constructor(private mode: "new" | "resume") {}
      addEventListener(type: string, listener: (ev: unknown) => void): void {
        (this.listeners[type] ??= []).push(listener);
      }
      removeEventListener(type: string, listener: (ev: unknown) => void): void {
        this.listeners[type] = (this.listeners[type] ?? []).filter((l) => l !== listener);
      }
      private fire(type: string, ev: unknown): void {
        for (const l of this.listeners[type] ?? []) l(ev);
      }
      private emit(obj: unknown): void {
        this.fire("message", { data: JSON.stringify(obj) });
      }
      open(): void {
        setTimeout(() => this.fire("open", {}), 0);
      }
      send(data: string): void {
        const msg = JSON.parse(data) as { session_id?: string; event?: { type?: string } };
        this.sent.push(msg);
        if (msg.event?.type === "session.create") {
          this.emit({ session_id: "conv-live", event: { type: "session.created" } });
          this.emit({
            session_id: "conv-live",
            event: { type: "conversation.attached", conversation: { id: "conv-live" } },
          });
        }
        if (msg.session_id && msg.event?.type === "response.create") {
          if (this.mode === "new") {
            this.emit({ event: { type: "response.chunk", chunk: { text: { text: "ok", channel: "CHANNEL_ASSISTANT_RESPONSE" } } } });
            this.emit({ event: { type: "response.done", response: { id: "resp-1", status: "completed" } } });
          } else {
            // Replayed Turn 1 frames + done must be dropped before Turn 2 response.created
            this.emit({ event: { type: "response.chunk", chunk: { text: { text: "ok", channel: "CHANNEL_ASSISTANT_RESPONSE" } } } });
            this.emit({ event: { type: "response.done", response: { id: "resp-1", status: "completed" } } });
            this.emit({ event: { type: "response.created", response: { id: "resp-2" } } });
            this.emit({ event: { type: "response.chunk", chunk: { text: { text: "Miso", channel: "CHANNEL_ASSISTANT_RESPONSE" } } } });
            this.emit({ event: { type: "response.done", response: { id: "resp-2", status: "completed" } } });
          }
        }
      }
      close(): void {
        this.fire("close", {});
      }
    }

    const collectRaw = async (gen: AsyncGenerator<Record<string, unknown>>) => {
      const out: Record<string, unknown>[] = [];
      for await (const c of gen) out.push(c);
      return out;
    };

    let sock1!: ResumeFakeSocket;
    setGrokSocketFactory(() => {
      sock1 = new ResumeFakeSocket("new");
      sock1.open();
      return sock1;
    });
    const t1 = await collectRaw(
      grokProvider.chat(fakeAuth, [{ role: "user", content: "My cat is Miso." }], { keepConversation: true }) as AsyncGenerator<Record<string, unknown>>,
    );
    expect(t1.map((c) => c.content ?? "").join("")).toBe("ok");
    expect(t1.at(-1)).toEqual({
      content: "",
      session: { conversationId: "conv-live", parentMessageId: "resp-1" },
    });
    expect((sock1.sent[0] as { event: { session: { x_grok: Record<string, unknown> } } }).event.session.x_grok).toMatchObject({
      keep_context: true,
      is_temporary: false,
    });

    let sock2!: ResumeFakeSocket;
    setGrokSocketFactory(() => {
      sock2 = new ResumeFakeSocket("resume");
      sock2.open();
      return sock2;
    });
    const t2 = await collectRaw(
      grokProvider.chat(
        fakeAuth,
        [
          { role: "user", content: "My cat is Miso." },
          { role: "assistant", content: "ok" },
          { role: "user", content: "Cat name?" },
        ],
        { conversationId: "conv-live", parentMessageId: "resp-1", keepConversation: true },
      ) as AsyncGenerator<Record<string, unknown>>,
    );
    expect(t2.map((c) => c.content ?? "").join("")).toBe("Miso");
    expect(t2.at(-1)).toEqual({
      content: "",
      session: { conversationId: "conv-live", parentMessageId: "resp-2" },
    });
    expect(sock2.sent[0]).toMatchObject({
      session_id: "conv-live",
      event: {
        type: "session.create",
        session: {
          x_grok: { conversation_id: "conv-live", load_existing: true, needs_history: false },
        },
      },
    });
    expect(sock2.sent[1]).toMatchObject({
      event: {
        type: "conversation.item.create",
        parent_response_id: "resp-1",
        item: {
          x_grok: { input_chunks: [{ text: { text: "Cat name?" } }] },
        },
      },
    });
  });

  it("formats structured stream_error objects without [object Object]", () => {
    expect(formatGrokStreamError("plain error")).toEqual({ message: "plain error", status: undefined });
    expect(formatGrokStreamError({ code: "QUOTA", message: "Usage limit reached" })).toEqual({
      message: "QUOTA: Usage limit reached",
      status: 429,
    });
    expect(formatGrokStreamError({ error: "model unavailable" })).toEqual({
      message: "model unavailable",
      status: undefined,
    });
    expect(formatGrokStreamError({ foo: "bar" }).message).toBe('{"foo":"bar"}');
  });
});
