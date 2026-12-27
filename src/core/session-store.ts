import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AuthData } from "./types.js";
import { sessionsFile } from "./config.js";

interface StoreFile {
  version: 1;
  sessions: Record<string, AuthData>;
}

/** One-time migration from the legacy `~/.websession` store (pre-rename names). */
async function migrateLegacy(): Promise<StoreFile | null> {
  // Only meaningful when the default home is in use — env overrides win.
  if (process.env["AIBRIDGE_HOME"] || process.env["WEBSESSION_HOME"]) return null;
  const legacy = path.join(os.homedir(), ".websession", "sessions.json");
  try {
    const raw = await fs.readFile(legacy, "utf8");
    const parsed = JSON.parse(raw) as StoreFile;
    if (parsed?.version === 1 && parsed.sessions && Object.keys(parsed.sessions).length) {
      await writeStore(parsed); // copies into ~/.aibridge
      return parsed;
    }
  } catch {
    /* nothing to migrate */
  }
  return null;
}

async function readStore(): Promise<StoreFile> {
  try {
    const raw = await fs.readFile(sessionsFile(), "utf8");
    const parsed = JSON.parse(raw) as StoreFile;
    if (parsed?.version === 1 && parsed.sessions) return { version: 1, sessions: parsed.sessions };
    return { version: 1, sessions: {} };
  } catch {
    return (await migrateLegacy()) ?? { version: 1, sessions: {} };
  }
}

async function writeStore(store: StoreFile): Promise<void> {
  const file = sessionsFile();
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const payload = JSON.stringify(store, null, 2);
  try {
    await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, file);
    await fs.chmod(file, 0o600).catch(() => {});
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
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
