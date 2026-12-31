/**
 * Multi-project registry and persistent chat threads stored under ~/.aibridge:
 *   - projects.json (atomic 0o600 writes)
 *   - chats.json    (atomic 0o600 writes)
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { sessionHome } from "../core/config.js";
import { AgentToolError } from "./agent-tools.js";

export interface ProjectRecord {
  id: string;
  name: string;
  root: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface ChatMessageRecord {
  id: string;
  role: string;
  content: string;
  images?: unknown[];
  attachments?: unknown[];
  reasoning?: string;
  routedTo?: string;
  toolCalls?: unknown[];
  timing?: Record<string, unknown>;
  createdAt: number;
}

export interface ChatRecord {
  id: string;
  projectId: string | null;
  title: string;
  model: string;
  reasoningEffort: string;
  messages: ChatMessageRecord[];
  createdAt: number;
  updatedAt: number;
}

const fileLocks = new Map<string, Promise<unknown>>();

/** Serialize read-modify-write operations per file path to avoid clobbering. */
export async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const prev = fileLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  fileLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (fileLocks.get(key) === next) fileLocks.delete(key);
  }
}

/** Atomic JSON write with 0o600 permissions (write temp file + rename). */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const text = JSON.stringify(data, null, 2) + "\n";
  try {
    await fsp.writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await fsp.readFile(file, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    return fallback;
  }
}

export function projectsFile(): string {
  return path.join(sessionHome(), "projects.json");
}

export function chatsFile(): string {
  return path.join(sessionHome(), "chats.json");
}

async function readProjectsList(): Promise<ProjectRecord[]> {
  const data = await readJsonFile<unknown>(projectsFile(), []);
  return Array.isArray(data) ? (data as ProjectRecord[]) : [];
}

async function readChatsList(): Promise<ChatRecord[]> {
  const data = await readJsonFile<unknown>(chatsFile(), []);
  return Array.isArray(data) ? (data as ChatRecord[]) : [];
}

async function validateDirectory(rawRoot: string): Promise<string> {
  if (typeof rawRoot !== "string" || !rawRoot.trim()) {
    throw new AgentToolError("root directory path is required", 400);
  }
  const resolved = path.resolve(rawRoot.trim());
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolved);
  } catch {
    throw new AgentToolError(`directory '${resolved}' does not exist`, 404);
  }
  if (!stat.isDirectory()) {
    throw new AgentToolError(`'${resolved}' is not a directory`, 400);
  }
  return resolved;
}

// ── Projects CRUD ───────────────────────────────────────────────────────────

export async function listProjects(): Promise<ProjectRecord[]> {
  const items = await readProjectsList();
  return [...items].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

export async function getProject(id: string): Promise<ProjectRecord | undefined> {
  const items = await readProjectsList();
  return items.find((p) => p.id === id);
}

export async function resolveProjectScope(
  projectId: string | null | undefined,
  fallbackRoot: string,
): Promise<{ project: ProjectRecord | null; root: string }> {
  const trimmed = typeof projectId === "string" ? projectId.trim() : "";
  if (!trimmed || trimmed === "null" || trimmed === "global") {
    return { project: null, root: fallbackRoot };
  }
  const project = await getProject(trimmed);
  if (!project) {
    throw new AgentToolError(`unknown project '${trimmed}'`, 404);
  }
  return { project, root: project.root };
}

export async function createProject(input: { name?: unknown; root?: unknown }): Promise<ProjectRecord> {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new AgentToolError("project name is required", 400);
  const root = await validateDirectory(String(input.root ?? ""));
  const now = Date.now();
  const record: ProjectRecord = {
    id: `proj_${randomBytes(6).toString("hex")}`,
    name,
    root,
    createdAt: now,
    lastUsedAt: now,
  };
  const file = projectsFile();
  await withFileLock(file, async () => {
    const items = await readProjectsList();
    items.push(record);
    await writeJsonAtomic(file, items);
  });
  return record;
}

export async function updateProject(
  id: string,
  input: { name?: unknown; root?: unknown },
): Promise<ProjectRecord | undefined> {
  const nextRoot = input.root !== undefined ? await validateDirectory(String(input.root ?? "")) : undefined;
  let nextName: string | undefined;
  if (input.name !== undefined) {
    if (typeof input.name !== "string" || !input.name.trim()) {
      throw new AgentToolError("project name must be a non-empty string", 400);
    }
    nextName = input.name.trim();
  }
  const file = projectsFile();
  return withFileLock(file, async () => {
    const items = await readProjectsList();
    const idx = items.findIndex((p) => p.id === id);
    if (idx < 0) return undefined;
    const cur = items[idx]!;
    const updated: ProjectRecord = {
      ...cur,
      ...(nextName !== undefined ? { name: nextName } : {}),
      ...(nextRoot !== undefined ? { root: nextRoot } : {}),
      lastUsedAt: Date.now(),
    };
    items[idx] = updated;
    await writeJsonAtomic(file, items);
    return updated;
  });
}

export async function deleteProject(id: string): Promise<boolean> {
  const file = projectsFile();
  const removed = await withFileLock(file, async () => {
    const items = await readProjectsList();
    const next = items.filter((p) => p.id !== id);
    if (next.length === items.length) return false;
    await writeJsonAtomic(file, next);
    return true;
  });
  if (removed) {
    const cFile = chatsFile();
    await withFileLock(cFile, async () => {
      const chats = await readChatsList();
      let changed = false;
      const next = chats.map((c) => {
        if (c.projectId === id) {
          changed = true;
          return { ...c, projectId: null };
        }
        return c;
      });
      if (changed) await writeJsonAtomic(cFile, next);
    });
  }
  return removed;
}

// ── Chats CRUD ──────────────────────────────────────────────────────────────

function normalizeMessages(raw: unknown): ChatMessageRecord[] {
  if (!Array.isArray(raw)) throw new AgentToolError("messages must be an array", 400);
  const now = Date.now();
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new AgentToolError(`messages[${idx}] must be an object`, 400);
    }
    const m = item as Record<string, unknown>;
    const role = typeof m.role === "string" && m.role.trim() ? m.role.trim() : "user";
    const content = typeof m.content === "string" ? m.content : String(m.content ?? "");
    const rec: ChatMessageRecord = {
      id: typeof m.id === "string" && m.id.trim() ? m.id.trim() : `msg_${randomBytes(6).toString("hex")}`,
      role,
      content,
      createdAt: typeof m.createdAt === "number" && Number.isFinite(m.createdAt) ? m.createdAt : now,
    };
    if (Array.isArray(m.images)) rec.images = m.images;
    if (Array.isArray(m.attachments)) rec.attachments = m.attachments;
    if (typeof m.reasoning === "string") rec.reasoning = m.reasoning;
    if (typeof m.routedTo === "string") rec.routedTo = m.routedTo;
    if (Array.isArray(m.toolCalls)) rec.toolCalls = m.toolCalls;
    if (m.timing && typeof m.timing === "object" && !Array.isArray(m.timing)) {
      rec.timing = m.timing as Record<string, unknown>;
    }
    return rec;
  });
}

function normalizeProjectId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw new AgentToolError("projectId must be a string or null", 400);
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null" || trimmed === "global") return null;
  return trimmed;
}

export async function listChats(projectId?: string | null): Promise<ChatRecord[]> {
  const items = await readChatsList();
  let filtered = items;
  if (projectId !== undefined) {
    const trimmed = typeof projectId === "string" ? projectId.trim() : "";
    if (projectId === null || trimmed === "null" || trimmed === "global") {
      filtered = items.filter((c) => c.projectId === null);
    } else if (trimmed.length > 0) {
      filtered = items.filter((c) => c.projectId === trimmed);
    }
  }
  return [...filtered].sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getChat(id: string): Promise<ChatRecord | undefined> {
  const items = await readChatsList();
  return items.find((c) => c.id === id);
}

export async function createChat(input: {
  title?: unknown;
  projectId?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
}): Promise<ChatRecord> {
  const now = Date.now();
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : "New chat";
  const projectId = normalizeProjectId(input.projectId);
  const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : "auto";
  const reasoningEffort =
    typeof input.reasoningEffort === "string" && input.reasoningEffort.trim()
      ? input.reasoningEffort.trim()
      : "auto";
  const record: ChatRecord = {
    id: `chat_${randomBytes(6).toString("hex")}`,
    projectId,
    title,
    model,
    reasoningEffort,
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
  const file = chatsFile();
  await withFileLock(file, async () => {
    const items = await readChatsList();
    items.push(record);
    await writeJsonAtomic(file, items);
  });
  return record;
}

export async function updateChat(
  id: string,
  input: {
    title?: unknown;
    projectId?: unknown;
    model?: unknown;
    reasoningEffort?: unknown;
    messages?: unknown;
  },
): Promise<ChatRecord | undefined> {
  const nextMessages = input.messages !== undefined ? normalizeMessages(input.messages) : undefined;
  const nextProjectId = input.projectId !== undefined ? normalizeProjectId(input.projectId) : undefined;
  const file = chatsFile();
  return withFileLock(file, async () => {
    const items = await readChatsList();
    const idx = items.findIndex((c) => c.id === id);
    if (idx < 0) return undefined;
    const cur = items[idx]!;
    const updated: ChatRecord = {
      ...cur,
      ...(typeof input.title === "string" && input.title.trim() ? { title: input.title.trim() } : {}),
      ...(nextProjectId !== undefined ? { projectId: nextProjectId } : {}),
      ...(typeof input.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
      ...(typeof input.reasoningEffort === "string" && input.reasoningEffort.trim()
        ? { reasoningEffort: input.reasoningEffort.trim() }
        : {}),
      ...(nextMessages !== undefined ? { messages: nextMessages } : {}),
      updatedAt: Date.now(),
    };
    items[idx] = updated;
    await writeJsonAtomic(file, items);
    return updated;
  });
}

export async function deleteChat(id: string): Promise<boolean> {
  const file = chatsFile();
  return withFileLock(file, async () => {
    const items = await readChatsList();
    const next = items.filter((c) => c.id !== id);
    if (next.length === items.length) return false;
    await writeJsonAtomic(file, next);
    return true;
  });
}
