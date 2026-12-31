import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalize, hashChain, commonPrefixLength, compileIgnore, GENESIS_HASH, estimateTokens } from "../src/sessions/hash.js";
import { SessionServiceImpl, seedTranscript } from "../src/sessions/manager.js";
import { getSessionState, mutateState, sessionStateFile } from "../src/sessions/store.js";
import type { PreparedRequest, TurnRecord } from "../src/core/architecture-types.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-sessions-"));
process.env.AIBRIDGE_HOME = tmp;

function makePrepared(msgs: Array<{ role: "user" | "assistant" | "system" | "tool"; content: string }>): PreparedRequest {
  return {
    id: "req", model: "longcat/longcat-chat", stream: false,
    messages: msgs.map((m) => ({ ...m })),
    providerId: "longcat", providerModel: "longcat-chat",
    toolIds: new Map(), externalToolNames: new Set(),
  };
}

async function commitTurns(manager: SessionServiceImpl, sessionId: string, messages: Array<{ role: string; content: string }>, outboundCount: number, assistant = "answer") {
  const turns: TurnRecord[] = messages.slice(-outboundCount).map((m, i) => ({ idx: i, role: m.role as TurnRecord["role"], content: m.content, cumulativeHash: "" }));
  turns.push({ idx: outboundCount, role: "assistant", content: assistant, cumulativeHash: "" });
  await manager.commit({ sessionId, providerId: "longcat", accountId: "a1", conversationId: "c1", action: "NEW", outbound: { text: "", messages: [] }, turns: [] }, { turns });
}

describe("session hashing", () => {
  it("canonicalizes whitespace and ignores volatile patterns", () => {
    const ignore = compileIgnore(["\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z"]);
    const a = canonicalize("  hello   world\n\n2026-11-19T08:00:00.000Z", ignore);
    const b = canonicalize("hello world", ignore);
    expect(a).toBe(b);
    expect(estimateTokens("abcd")).toBe(1);
  });

  it("builds chains and finds the common prefix", () => {
    const chain = hashChain([{ role: "user", content: "a" }, { role: "assistant", content: "b" }]);
    expect(chain).toHaveLength(2);
    expect(chain[0]).not.toBe(GENESIS_HASH);
    expect(commonPrefixLength(chain, chain.slice(0, 1))).toBe(1);
    expect(commonPrefixLength(chain, [{ role: "user", content: "x" }])).toBe(0);
  });

  it("renders a bounded replay-tail seed", () => {
    const seed = seedTranscript([{ idx: 0, role: "user", content: "old", contentHash: "h", cumulativeHash: "c" }]);
    expect(seed).toContain("<conversation_so_far>");
    expect(seed).toContain("old");
  });
});

describe("session manager", () => {
  beforeEach(() => {
    try { fs.unlinkSync(sessionStateFile()); } catch { /* missing */ }
  });

  it("creates a NEW session and CONTINUEs on an identical prefix + delta", async () => {
    const mgr = new SessionServiceImpl({ contextTokens: 4000 });
    const h1 = [{ role: "user" as const, content: "hello" }];
    const s1 = await mgr.resolve(makePrepared(h1), "a1");
    expect(s1.action).toBe("NEW");
    expect(s1.outbound.messages).toHaveLength(1);
    await commitTurns(mgr, s1.sessionId, h1, 1);

    const h2 = [...h1, { role: "assistant" as const, content: "answer" }, { role: "user" as const, content: "next" }];
    const s2 = await mgr.resolve(makePrepared(h2), "a1");
    expect(s2.action).toBe("CONTINUE");
    expect(s2.sessionId).toBe(s1.sessionId);
    expect(s2.outbound.messages?.map((m) => m.content)).toEqual(["next"]);
    await commitTurns(mgr, s2.sessionId, h2, 1, "second");

    const state = await getSessionState();
    expect(state.sessions[s2.sessionId]!.turns).toHaveLength(4);
    expect(state.sessions[s2.sessionId]!.label).toContain("[aibridge]");
  });

  it("FORKs on retry with message-tree support and REPLAY-TAIL otherwise", async () => {
    const mgr = new SessionServiceImpl({ contextTokens: 4000 });
    const h = [{ role: "user" as const, content: "q1" }, { role: "assistant" as const, content: "a1" }, { role: "user" as const, content: "q2" }, { role: "assistant" as const, content: "a2" }];
    const s1 = await mgr.resolve(makePrepared(h), "a1");
    await commitTurns(mgr, s1.sessionId, h, 4);

    const retry = h.slice(0, -1); // assistant reply removed
    const forked = await mgr.resolve(makePrepared(retry), "a1", { messageTree: true } as never);
    expect(forked.action).toBe("FORK");
    expect(forked.outbound.messages?.map((m) => m.content)).toEqual(["q2"]);
    expect((await getSessionState()).sessions[forked.sessionId]!.turns).toHaveLength(3);

    // Fresh session (the FORK above already truncated the original branch).
    const h2 = h.map((m, i) => ({ ...m, content: `${m.content} v2` }));
    const s2 = await mgr.resolve(makePrepared(h2), "a1");
    await commitTurns(mgr, s2.sessionId, h2, 4);
    const replay = await mgr.resolve(makePrepared(h2.slice(0, -1)), "a1", { messageTree: false } as never);
    expect(replay.action).toBe("REPLAY-TAIL");
    expect(replay.outbound.messages?.[0]!.content).toContain("<conversation_so_far>");
  });

  it("starts NEW when an early message is edited", async () => {
    const mgr = new SessionServiceImpl({});
    const h = [{ role: "user" as const, content: "one" }, { role: "assistant" as const, content: "a" }, { role: "user" as const, content: "two" }, { role: "assistant" as const, content: "b" }];
    const s1 = await mgr.resolve(makePrepared(h), "a1");
    await commitTurns(mgr, s1.sessionId, h, 4);
    const edited = [{ role: "user" as const, content: "ONE CHANGED" }, ...h.slice(1)];
    const s2 = await mgr.resolve(makePrepared(edited), "a1");
    expect(s2.action).toBe("NEW");
    expect(s2.outbound.messages).toHaveLength(4);
  });

  it("compacts long sessions into a seed + tail", async () => {
    const mgr = new SessionServiceImpl({ contextTokens: 200 });
    const msgs: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (let i = 0; i < 6; i++) msgs.push({ role: i % 2 ? "assistant" : "user", content: `turn ${i} ${"x".repeat(120)}` });
    const s = await mgr.resolve(makePrepared(msgs), "a1");
    await commitTurns(mgr, s.sessionId, msgs, 6);
    // commit() runs the size guard automatically when the window is exceeded.
    const after = (await getSessionState()).sessions[s.sessionId]!;
    expect(after.turns[0]!.content).toContain("<conversation_so_far>");
    expect(after.turns.length).toBeLessThan(6);
  });

  it("evicts LRU sessions beyond the per-account cap", async () => {
    const mgr = new SessionServiceImpl({ maxPerAccount: 2 });
    for (let i = 0; i < 3; i++) {
      const s = await mgr.resolve(makePrepared([{ role: "user", content: `session ${i}` }]), "a1");
      await commitTurns(mgr, s.sessionId, [{ role: "user", content: `session ${i}` }], 1);
    }
    const state = await getSessionState();
    expect(Object.values(state.sessions).filter((s) => s.accountId === "a1")).toHaveLength(2);
  });

  it("recovers the write queue after a throwing mutation", async () => {
    await expect(mutateState(() => { throw new Error("boom"); })).rejects.toThrow("boom");
    await mutateState((state) => {
      state.sessions["s_after"] = {
        id: "s_after", provider: "longcat", accountId: "a1", conversationId: "c1",
        prefixHash: "p", tokenEstimate: 1, lastUsed: Date.now(), status: "ACTIVE",
        label: "[aibridge] ok", turns: [],
      };
    });
    expect((await getSessionState()).sessions["s_after"]?.label).toBe("[aibridge] ok");
  });

  it("persists remoteConversationId and lastRemoteMessageId across CONTINUE and never leaks conv_ ids", async () => {
    const mgr = new SessionServiceImpl({ contextTokens: 4000 });
    const h1 = [{ role: "user" as const, content: "turn 1" }];
    const s1 = await mgr.resolve(makePrepared(h1), "a1");
    expect(s1.remoteConversationId).toBeUndefined();

    // Synthetic conv_ id must not be persisted as remoteConversationId
    await mgr.commit(s1, {
      turns: [
        { idx: 0, role: "user", content: "turn 1", cumulativeHash: "" },
        { idx: 1, role: "assistant", content: "reply 1", cumulativeHash: "" },
      ],
      remoteConversationId: "conv_synthetic-uuid",
      lastRemoteMessageId: "msg-1",
    });
    const h2 = [...h1, { role: "assistant" as const, content: "reply 1" }, { role: "user" as const, content: "turn 2" }];
    const s2Synth = await mgr.resolve(makePrepared(h2), "a1");
    expect(s2Synth.action).toBe("CONTINUE");
    expect(s2Synth.remoteConversationId).toBeUndefined();
    expect(s2Synth.parentMessageId).toBe("msg-1");

    // Real remoteConversationId persists and advances lastRemoteMessageId
    await mgr.commit(s2Synth, {
      turns: [
        { idx: 2, role: "user", content: "turn 2", cumulativeHash: "" },
        { idx: 3, role: "assistant", content: "reply 2", cumulativeHash: "" },
      ],
      remoteConversationId: "ds-remote-42",
      lastRemoteMessageId: "msg-2",
    });
    const h3 = [...h2, { role: "assistant" as const, content: "reply 2" }, { role: "user" as const, content: "turn 3" }];
    const s3 = await mgr.resolve(makePrepared(h3), "a1");
    expect(s3.action).toBe("CONTINUE");
    expect(s3.remoteConversationId).toBe("ds-remote-42");
    expect(s3.parentMessageId).toBe("msg-2");

    // Empty message id does not overwrite existing lastRemoteMessageId
    await mgr.commit(s3, {
      turns: [
        { idx: 4, role: "user", content: "turn 3", cumulativeHash: "" },
        { idx: 5, role: "assistant", content: "reply 3", cumulativeHash: "" },
      ],
      lastRemoteMessageId: "",
    });
    expect((await getSessionState()).sessions[s3.sessionId]!.lastRemoteMessageId).toBe("msg-2");
    expect((await getSessionState()).sessions[s3.sessionId]!.remoteConversationId).toBe("ds-remote-42");

    // FORK clears remoteConversationId so the old branch id isn't reused
    const forked = await mgr.resolve(makePrepared(h3.slice(0, -1)), "a1", { messageTree: true } as never);
    expect(forked.action).toBe("FORK");
    expect(forked.remoteConversationId).toBeUndefined();
    expect((await getSessionState()).sessions[forked.sessionId]!.remoteConversationId).toBeUndefined();
  });
});

afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
