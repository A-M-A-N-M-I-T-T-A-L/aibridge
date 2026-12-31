/**
 * Session manager (§7): maps stateless OpenAI requests to stateful provider
 * conversations using cumulative prefix hashes. Supports CONTINUE / FORK /
 * NEW / REPLAY-TAIL, retry / edit / revert, TTL+LRU cleanup and compaction.
 */
import { randomUUID } from "node:crypto";
import type {
  PreparedRequest,
  SessionHandle,
  ProviderCapabilities,
  OutboundMessage,
} from "../core/architecture-types.js";
import type { CommitResult, SessionManager } from "../core/service-interfaces.js";
import { canonicalize, cumulativeHash, hashChain, commonPrefixLength, estimateTokensFromChars, GENESIS_HASH } from "./hash.js";
import {
  getSessionState,
  mutateState,
  sweepSessions,
  type StoredSession,
  type StoredTurn,
  type SessionState,
} from "./store.js";

export interface SessionManagerOptions {
  ttlMinutes?: number;
  maxPerAccount?: number;
  keepRemoteHistory?: boolean;
  hashIgnore?: string[];
  harness?: string;
  contextTokens?: number;
  summarize?: (transcript: string) => Promise<string>;
  onRemoteDelete?: (conversationId: string) => Promise<void>;
}

function joinMessages(messages: Array<{ role: string; content: string }>): string {
  return messages.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
}

/** Single, clearly delimited transcript used to seed a fresh conversation (§7.5). */
export function seedTranscript(turns: StoredTurn[]): string {
  const body = turns
    .map((t) => `[${t.role}]\n${t.content}`)
    .join("\n\n");
  return `<conversation_so_far>\n${body}\n</conversation_so_far>\n\nContinue the conversation from where it left off. Do not repeat the transcript.`;
}

export class SessionServiceImpl implements SessionManager {
  private readonly ignore: RegExp[];
  private readonly ttlMs: number;
  private readonly maxPerAccount: number;
  private readonly opts: SessionManagerOptions;

  constructor(opts: SessionManagerOptions = {}) {
    this.opts = opts;
    this.ttlMs = (opts.ttlMinutes ?? 120) * 60_000;
    this.maxPerAccount = opts.maxPerAccount ?? 8;
    this.ignore = [];
    for (const p of opts.hashIgnore ?? []) {
      try { this.ignore.push(new RegExp(p, "g")); } catch { /* skip invalid */ }
    }
  }

  async resolve(
    prepared: PreparedRequest,
    accountId: string,
    capabilities?: ProviderCapabilities,
  ): Promise<SessionHandle> {
    await sweepSessions(this.ttlMs, this.maxPerAccount);
    const incoming = (prepared.messages ?? []).map((m) => ({ role: m.role, content: m.content }));
    const incomingChain = hashChain(incoming, this.ignore);
    const state = await getSessionState();

    let best: StoredSession | undefined;
    let bestK = 0;
    for (const s of Object.values(state.sessions)) {
      if (s.provider !== prepared.providerId || s.accountId !== accountId || s.status !== "ACTIVE") continue;
      const k = commonPrefixLength(s.turns.map((t) => t.cumulativeHash), incomingChain);
      if (k > bestK || (k === bestK && best && s.lastUsed > best.lastUsed)) { best = s; bestK = k; }
    }

    const messageTree = Boolean(capabilities?.messageTree);
    const n = incoming.length;
    const storedLen = best?.turns.length ?? 0;
    let action: SessionHandle["action"];
    let conversationId: string;
    let remoteConversationId: string | undefined;
    let parentMessageId: string | undefined;
    let sendFrom = 0;
    let outboundMessages = incoming;

    const validRemoteId = (id: string | undefined): string | undefined =>
      id && !id.startsWith("conv_") ? id : undefined;

    if (!best || bestK === 0) {
      action = "NEW";
      conversationId = `conv_${randomUUID()}`;
    } else if (bestK === n && bestK === storedLen) {
      // Identical history: nothing new to send, but keep the conversation live.
      action = "CONTINUE";
      conversationId = best.conversationId;
      remoteConversationId = validRemoteId(best.remoteConversationId);
      parentMessageId = best.lastRemoteMessageId;
      sendFrom = n;
      outboundMessages = [];
    } else if (bestK === n && bestK < storedLen) {
      // Truncated history — retry / revert. Re-send the last user turn so the
      // provider regenerates its reply (or seed a fresh conversation).
      action = messageTree ? "FORK" : "REPLAY-TAIL";
      conversationId = messageTree ? best.conversationId : `conv_${randomUUID()}`;
      parentMessageId = best.turns[Math.max(0, bestK - 2)]?.remoteMessageId;
      sendFrom = Math.max(0, bestK - 1);
      if (messageTree) {
        outboundMessages = incoming.slice(sendFrom);
      } else {
        const seed = { role: "user" as const, content: seedTranscript(best.turns.slice(0, bestK)) };
        outboundMessages = [seed];
      }
    } else if (bestK === storedLen && bestK < n) {
      action = "CONTINUE";
      conversationId = best.conversationId;
      remoteConversationId = validRemoteId(best.remoteConversationId);
      parentMessageId = best.lastRemoteMessageId;
      sendFrom = bestK;
      outboundMessages = incoming.slice(bestK);
    } else if (messageTree) {
      action = "FORK";
      conversationId = best.conversationId;
      parentMessageId = best.turns[bestK - 1]?.remoteMessageId;
      sendFrom = bestK;
      outboundMessages = incoming.slice(bestK);
    } else if (bestK < n / 2) {
      action = "NEW";
      conversationId = `conv_${randomUUID()}`;
      sendFrom = 0;
      outboundMessages = incoming;
    } else {
      action = "REPLAY-TAIL";
      conversationId = `conv_${randomUUID()}`;
      sendFrom = bestK;
      const seed = { role: "user" as const, content: seedTranscript(best.turns.slice(0, bestK)) };
      outboundMessages = [seed, ...incoming.slice(bestK)];
    }

    const prefixTurns = best && (action === "CONTINUE" || action === "FORK" || action === "REPLAY-TAIL")
      ? best.turns.slice(0, bestK)
      : [];

    const sessionId = action === "NEW" || action === "REPLAY-TAIL"
      ? `s_${randomUUID()}`
      : best!.id;

    await mutateState((state: SessionState) => {
      const existing = state.sessions[sessionId];
      const base: StoredSession = existing ?? {
        id: sessionId,
        provider: prepared.providerId,
        accountId,
        conversationId,
        lastUsed: Date.now(),
        status: "ACTIVE",
        label: `[aibridge] ${this.opts.harness ?? "openai"} ${sessionId.slice(-6)}`,
        turns: [],
        prefixHash: GENESIS_HASH,
        tokenEstimate: 0,
      };
      base.conversationId = conversationId;
      base.lastRemoteMessageId = parentMessageId;
      base.lastUsed = Date.now();
      if (action === "NEW" || action === "REPLAY-TAIL" || action === "FORK") {
        base.remoteConversationId = undefined;
        base.turns = prefixTurns;
        base.prefixHash = prefixTurns.at(-1)?.cumulativeHash ?? GENESIS_HASH;
      }
      state.sessions[sessionId] = base;
    });

    return {
      sessionId,
      providerId: prepared.providerId,
      accountId,
      conversationId,
      ...(remoteConversationId ? { remoteConversationId } : {}),
      parentMessageId,
      action,
      outbound: {
        text: joinMessages(outboundMessages),
        messages: outboundMessages.map((m) => ({ role: m.role, content: m.content })) as NonNullable<OutboundMessage["messages"]>,
      },
      turns: prefixTurns.map((t) => ({
        idx: t.idx,
        role: t.role as "system" | "user" | "assistant" | "tool",
        contentHash: t.contentHash,
        cumulativeHash: t.cumulativeHash,
        remoteMessageId: t.remoteMessageId,
      })),
    };
  }

  async commit(session: SessionHandle, result: CommitResult): Promise<void> {
    await mutateState((state: SessionState) => {
      const s = state.sessions[session.sessionId];
      if (!s) return;
      let prev = s.prefixHash || GENESIS_HASH;
      for (const turn of result.turns) {
        const content = turn.content;
        const hash = cumulativeHash(prev, `${turn.role}\u0000${content}`, this.ignore);
        prev = hash;
        const stored: StoredTurn = {
          idx: turn.idx,
          role: turn.role,
          content,
          contentHash: canonicalize(content, this.ignore),
          cumulativeHash: hash,
        };
        if (turn.remoteMessageId) stored.remoteMessageId = turn.remoteMessageId;
        s.turns.push(stored);
      }
      s.prefixHash = prev;
      s.lastUsed = Date.now();
      if (result.remoteConversationId && !result.remoteConversationId.startsWith("conv_")) {
        s.remoteConversationId = result.remoteConversationId;
      }
      if (result.lastRemoteMessageId !== undefined && result.lastRemoteMessageId !== "") {
        s.lastRemoteMessageId = result.lastRemoteMessageId;
      }
      s.tokenEstimate = estimateTokensFromChars(s.turns.reduce((n, t) => n + t.content.length, 0));
    });

    await this.maybeCompact(session.sessionId);
    await sweepSessions(this.ttlMs, this.maxPerAccount);
  }

  /** Bridge-level compaction when a session approaches the context window (§7.4). */
  async maybeCompact(sessionId: string): Promise<boolean> {
    const state = await getSessionState();
    const s = state.sessions[sessionId];
    if (!s) return false;
    const limit = Math.floor((this.opts.contextTokens ?? 32_000) * 0.8);
    if (s.tokenEstimate < limit || s.turns.length < 6) return false;
    const keep = Math.max(2, Math.floor(s.turns.length / 3));
    const old = s.turns.slice(0, -keep);
    const transcript = old.map((t) => `[${t.role}]\n${t.content}`).join("\n\n");
    const summary = this.opts.summarize
      ? await this.opts.summarize(transcript)
      : `<conversation_so_far>\n${transcript}\n</conversation_so_far>`;
    await mutateState((st: SessionState) => {
      const target = st.sessions[sessionId];
      if (!target) return;
      const seed: StoredTurn = {
        idx: 0,
        role: "user",
        content: `${summary}\n\nContinue from the summary above.`,
        contentHash: canonicalize(summary, this.ignore),
        cumulativeHash: GENESIS_HASH,
      };
      const tail = target.turns.slice(-keep).map((t, i) => ({ ...t, idx: i + 1 }));
      let prev = GENESIS_HASH;
      seed.cumulativeHash = cumulativeHash(prev, `user\u0000${seed.content}`, this.ignore);
      prev = seed.cumulativeHash;
      for (const t of tail) {
        prev = cumulativeHash(prev, `${t.role}\u0000${t.content}`, this.ignore);
        t.cumulativeHash = prev;
      }
      target.turns = [seed, ...tail];
      target.prefixHash = prev;
      target.tokenEstimate = estimateTokensFromChars([seed, ...tail].reduce((n, t) => n + t.content.length, 0));
    });
    return true;
  }

  async close(): Promise<void> {
    const state = await getSessionState();
    if (!this.opts.keepRemoteHistory && this.opts.onRemoteDelete) {
      for (const s of Object.values(state.sessions)) {
        await this.opts.onRemoteDelete(s.conversationId).catch(() => {});
      }
    }
  }
}

export function createSessionManager(opts: SessionManagerOptions = {}): SessionManager {
  return new SessionServiceImpl(opts);
}
