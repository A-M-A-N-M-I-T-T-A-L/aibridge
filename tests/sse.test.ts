import { describe, expect, it } from "vitest";
import { sseEvents, lineEvents } from "../src/core/sse.js";
import { parseCookieString, mergeCookies } from "../src/core/cookies.js";
import { sessionHome } from "../src/core/config.js";
import path from "node:path";

function sseResponse(text: string): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

describe("sse parser", () => {
  it("yields data lines across chunk boundaries", async () => {
    const resp = sseResponse("data: {\"a\":1}\n\ndata: [DONE]\ndata: second\r\n");
    const out: string[] = [];
    for await (const ev of sseEvents(resp)) out.push(ev.data);
    expect(out).toEqual(['{"a":1}', "[DONE]", "second"]);
  });

  it("handles CRLF + final line without newline", async () => {
    const resp = sseResponse("data: line1\r\ndata: line2");
    const out: string[] = [];
    for await (const ev of sseEvents(resp)) out.push(ev.data);
    expect(out).toEqual(["line1", "line2"]);
  });
});

describe("line events", () => {
  it("splits non-empty lines", async () => {
    const resp = sseResponse("a\nb\r\nc");
    const out: string[] = [];
    for await (const line of lineEvents(resp)) out.push(line);
    expect(out).toEqual(["a", "b", "c"]);
  });
});

describe("cookies", () => {
  it("parses cookie strings", () => {
    expect(parseCookieString("a=b; c=d=1")).toEqual({ a: "b", c: "d=1" });
  });
  it("merges with empty-value deletion", () => {
    expect(mergeCookies({ a: "1", b: "2" }, { b: "", c: "3" })).toEqual({ a: "1", c: "3" });
  });
});

describe("config paths", () => {
  it("respects AIBRIDGE_HOME and falls back to WEBSESSION_HOME silently", () => {
    const prevA = process.env.AIBRIDGE_HOME;
    const prevW = process.env.WEBSESSION_HOME;
    try {
      process.env.AIBRIDGE_HOME = path.join("primary", "home");
      process.env.WEBSESSION_HOME = path.join("legacy", "home");
      expect(sessionHome()).toBe(path.resolve(path.join("primary", "home")));

      delete process.env.AIBRIDGE_HOME;
      expect(sessionHome()).toBe(path.resolve(path.join("legacy", "home")));
    } finally {
      if (prevA === undefined) delete process.env.AIBRIDGE_HOME;
      else process.env.AIBRIDGE_HOME = prevA;
      if (prevW === undefined) delete process.env.WEBSESSION_HOME;
      else process.env.WEBSESSION_HOME = prevW;
    }
  });
});
