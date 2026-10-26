import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import { mimoProvider, mimoClientId, ensureGate, buildBootstrapBody, jwtExp } from "../src/providers/mimo.js";
import type { ChatMessage, AuthData } from "../src/core/types.js";

const JWT = (() => {
  const header = "e30"; // {}
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
  return `${header}.${payload}.sig`;
})();

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  server.use(
    http.post("https://api.xiaomimimo.com/api/free-ai/bootstrap", async ({ request }) => {
      const body = (await request.json()) as { client?: string };
      if (!/^[0-9a-f]{64}$/.test(body.client ?? "")) return new HttpResponse("bad client", { status: 400 });
      return HttpResponse.json({ jwt: JWT });
    }),
    http.post("https://api.xiaomimimo.com/api/free-ai/openai/chat", async ({ request }) => {
      const authz = request.headers.get("authorization");
      const ua = request.headers.get("user-agent");
      const src = request.headers.get("x-mimo-source");
      const aff = request.headers.get("x-session-affinity");
      if (!authz?.startsWith("Bearer ") || !ua?.includes("mimocode") || src !== "mimocode-cli-free") {
        return new HttpResponse("bad headers", { status: 401 });
      }
      if (!/^ses_[0-9a-f]{24}$/.test(aff ?? "")) return new HttpResponse("bad affinity", { status: 400 });
      const body = (await request.json()) as {
        model?: string;
        messages: { role: string; content: string }[];
        stream?: boolean;
        stream_options?: { include_usage?: boolean };
      };
      if (body.stream !== true || body.stream_options?.include_usage !== true) {
        return new HttpResponse("forcing stream", { status: 400 });
      }
      const first = body.messages[0];
      if (first?.role !== "system" || !first.content.startsWith("# Memory system")) {
        return new HttpResponse("gate missing", { status: 400 });
      }
      const sse =
        `data: {"choices":[{"delta":{"content":"Hi from MiMo"}}]}\n` +
        `data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":9,"completion_tokens":3,"total_tokens":12}}\n` +
        `data: [DONE]\n`;
      return new HttpResponse(sse, { headers: { "content-type": "text/event-stream" } });
    }),
  );
});
afterAll(() => server.close());

describe("mimo (msw)", () => {
  it("client id recipe produces hex of the joined OS fields", () => {
    const id = mimoClientId();
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(buildBootstrapBody()).toEqual({ client: id });
  });

  it("bootstraps a jwt and exposes exp", async () => {
    const auth: AuthData = await mimoProvider.captureNoBrowser();
    expect(auth.provider).toBe("mimo");
    expect(auth.token).toBe(JWT);
    expect(jwtExp(JWT)).toBeGreaterThan(Math.floor(Date.now() / 1000));
    await expect(mimoProvider.validate(auth)).resolves.toBeUndefined();
  });

  it("enforces the memory-system gate + streams openai chunks", async () => {
    const auth: AuthData = await mimoProvider.captureNoBrowser();
    const chunks = [];
    for await (const c of mimoProvider.chat(auth, [{ role: "user", content: "hello" }], {})) {
      if (c.content) chunks.push(c.content);
    }
    expect(chunks.join("")).toBe("Hi from MiMo");
  });
});

describe("mimo gate", () => {
  it("reinforces the gate when the client's system prompt comes first", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "be terse" },
      { role: "user", content: "q" },
    ];
    const out = ensureGate(messages);
    expect(out[0].content).toContain("# Memory system\n\nYou have a persistent file-based memory system. Four file types");
    expect(out[0].content).toContain("be terse");
    expect(out.length).toBe(2);
  });
  it("does not duplicate the gate", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "# Memory system\n\nYou have a persistent file-based memory system. Four file types" },
      { role: "user", content: "q" },
    ];
    expect(ensureGate(messages)).toEqual(messages);
  });
});
