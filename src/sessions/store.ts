/** Persistent state for stateful sessions (§7.1). Stored alongside credentials. */
import fs from "node:fs/promises";
import path from "node:path";
import { sessionHome } from "../core/config.js";

export interface StoredTurn {
  idx: number;
  role: string;
  content: string;
  contentHash: string;
  cumulativeHash: string;
  remoteMessageId?: string;
}

export interface StoredSession {
  id: string;
  provider: string;
  accountId: string;
  conversationId: string;
  remoteConversationId?: string;
  lastRemoteMessageId?: string;
  prefixHash: string;
  tokenEstimate: number;
  lastUsed: number;
  status: "ACTIVE" | "CLOSED" | "DEGRADED";
  label: string;
  turns: StoredTurn[];
}

export interface SessionState {
  version: 2;
  sessions: Record<string, StoredSession>;
}

export function sessionStateFile(): string {
  return path.join(sessionHome(), "sessions-state.json");
}

let writeChain: Promise<unknown> = Promise.resolve();

async function readState(file: string): Promise<SessionState> {
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(raw) as SessionState;
    if (parsed?.version === 2 && parsed.sessions) return parsed;
    return { version: 2, sessions: {} };
  } catch {
    return { version: 2, sessions: {} };
  }
}

async function writeState(state: SessionState, file: string): Promise<void> {
  writeChain = writeChain.then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, file);
  });
  await writeChain;
}

/** Serialize a mutation against concurrent requests in the same process. */
export async function mutateState<T>(fn: (state: SessionState) => T | Promise<T>, file = sessionStateFile()): Promise<T> {
  let result!: T;
  writeChain = writeChain.then(async () => {
    const state = await readState(file);
    result = await fn(state);
    await writeStateUnlocked(state, file);
  });
  await writeChain;
  return result;
}

async function writeStateUnlocked(state: SessionState, file: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function getSessionState(file = sessionStateFile()): Promise<SessionState> {
  return readState(file);
}

export async function saveSessionState(state: SessionState, file = sessionStateFile()): Promise<void> {
  await writeState(state, file);
}

/** Drop sessions idle beyond `ttlMs`, keeping at most `max` per account (LRU). */
export async function sweepSessions(ttlMs: number, maxPerAccount: number, file = sessionStateFile()): Promise<number> {
  return mutateState((state) => {
    const now = Date.now();
    let removed = 0;
    for (const [id, s] of Object.entries(state.sessions)) {
      if (now - s.lastUsed > ttlMs) { delete state.sessions[id]; removed++; }
    }
    const byAccount = new Map<string, StoredSession[]>();
    for (const s of Object.values(state.sessions)) {
      const key = `${s.provider}:${s.accountId}`;
      byAccount.set(key, [...(byAccount.get(key) ?? []), s]);
    }
    for (const list of byAccount.values()) {
      list.sort((a, b) => b.lastUsed - a.lastUsed);
      for (const s of list.slice(maxPerAccount)) { delete state.sessions[s.id]; removed++; }
    }
    return removed;
  }, file);
}

/** Delete all state for one provider (used on logout). */
export async function removeSessionsForProvider(providerId: string, file = sessionStateFile()): Promise<number> {
  return mutateState((state) => {
    let n = 0;
    for (const [id, s] of Object.entries(state.sessions)) {
      if (s.provider === providerId) { delete state.sessions[id]; n++; }
    }
    return n;
  }, file);
}
