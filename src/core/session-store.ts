import fs from "node:fs/promises";
import path from "node:path";
import type { AuthData } from "./types.js";
import { sessionsFile } from "./config.js";

interface StoreFile {
  version: 1;
  sessions: Record<string, AuthData>;
}

async function readStore(): Promise<StoreFile> {
  try {
    const raw = await fs.readFile(sessionsFile(), "utf8");
    const parsed = JSON.parse(raw) as StoreFile;
    if (parsed?.version === 1 && parsed.sessions) return { version: 1, sessions: parsed.sessions };
    return { version: 1, sessions: {} };
  } catch {
    return { version: 1, sessions: {} };
  }
}

async function writeStore(store: StoreFile): Promise<void> {
  const file = sessionsFile();
  await fs.mkdir(file.slice(0, file.lastIndexOf(path.sep || "/")), { recursive: true });
  await fs.writeFile(file, JSON.stringify(store, null, 2), "utf8");
}

/** Get the saved session for a provider (or null). */
export async function loadSession(providerId: string): Promise<AuthData | null> {
  const store = await readStore();
  return store.sessions[providerId] ?? null;
}

/** Persist a captured session. */
export async function saveSession(auth: AuthData): Promise<void> {
  const store = await readStore();
  store.sessions[auth.provider] = auth;
  await writeStore(store);
}

/** Drop a session (logout or invalidation). */
export async function removeSession(providerId: string): Promise<void> {
  const store = await readStore();
  if (store.sessions[providerId]) {
    delete store.sessions[providerId];
    await writeStore(store);
  }
}

/** Provider ids that currently have a saved session. */
export async function listSessions(): Promise<string[]> {
  const store = await readStore();
  return Object.keys(store.sessions).sort();
}

export interface StoreRecord {
  provider: string;
  capturedAt: string;
  hasToken: boolean;
  origin: string;
}

/** Quick overview without exposing secrets. */
export async function sessionOverview(): Promise<StoreRecord[]> {
  const store = await readStore();
  return Object.entries(store.sessions).map(([provider, auth]) => ({
    provider,
    capturedAt: auth.capturedAt,
    hasToken: Boolean(auth.token),
    origin: auth.origin,
  }));
}
