/**
 * Persistent global and project-scoped memory store (~/.aibridge/memory.json).
 */
import path from "node:path";
import { randomBytes } from "node:crypto";
import { sessionHome } from "../core/config.js";
import { AgentToolError } from "./agent-tools.js";
import { readJsonFile, withFileLock, writeJsonAtomic } from "./projects.js";

export type MemoryScope = "global" | "project";

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  projectId: string | null;
  title: string;
  content: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
}

export function memoryFile(): string {
  return path.join(sessionHome(), "memory.json");
}

async function readMemories(): Promise<MemoryRecord[]> {
  const data = await readJsonFile<unknown>(memoryFile(), []);
  return Array.isArray(data) ? (data as MemoryRecord[]) : [];
}

function normalizeTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    const tag = String(item).trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

function deriveTitle(title: unknown, content: string): string {
  if (typeof title === "string" && title.trim()) return title.trim().slice(0, 120);
  const firstLine = content.split(/\r?\n/).find((l) => l.trim()) ?? "Memory";
  return firstLine.trim().slice(0, 60);
}

function matchesQuery(m: MemoryRecord, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  if (m.title.toLowerCase().includes(needle)) return true;
  if (m.content.toLowerCase().includes(needle)) return true;
  return m.tags.some((t) => t.toLowerCase().includes(needle));
}

export interface ListMemoriesFilter {
  scope?: string | null;
  projectId?: string | null;
  q?: string | null;
  includeGlobal?: boolean;
}

export async function listMemories(filter: ListMemoriesFilter = {}): Promise<MemoryRecord[]> {
  const items = await readMemories();
  const scope = typeof filter.scope === "string" ? filter.scope.trim().toLowerCase() : "";
  const projectId = typeof filter.projectId === "string" ? filter.projectId.trim() : "";
  const q = typeof filter.q === "string" ? filter.q : "";

  const out = items.filter((m) => {
    if (scope === "global") {
      if (m.scope !== "global") return false;
    } else if (scope === "project") {
      if (m.scope !== "project") return false;
      if (projectId && m.projectId !== projectId) return false;
    } else if (projectId && projectId !== "null" && projectId !== "global") {
      if (filter.includeGlobal) {
        if (!(m.scope === "global" || (m.scope === "project" && m.projectId === projectId))) return false;
      } else if (!(m.scope === "project" && m.projectId === projectId)) {
        return false;
      }
    }
    return matchesQuery(m, q);
  });

  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Return global memories plus project-specific memories when a projectId is active. */
export async function getEffectiveMemories(projectId: string | null | undefined, q = ""): Promise<MemoryRecord[]> {
  const trimmed = typeof projectId === "string" ? projectId.trim() : "";
  const hasProject = Boolean(trimmed && trimmed !== "null" && trimmed !== "global");
  const items = await readMemories();
  return items
    .filter((m) => {
      const inScope = m.scope === "global" || (hasProject && m.scope === "project" && m.projectId === trimmed);
      return inScope && matchesQuery(m, q);
    })
    .sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === "global" ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
}

export async function createMemory(input: {
  scope?: unknown;
  projectId?: unknown;
  title?: unknown;
  content?: unknown;
  tags?: unknown;
}): Promise<MemoryRecord> {
  const rawScope = typeof input.scope === "string" ? input.scope.trim().toLowerCase() : "global";
  if (rawScope !== "global" && rawScope !== "project") {
    throw new AgentToolError("scope must be 'global' or 'project'", 400);
  }
  const content = typeof input.content === "string" ? input.content.trim() : "";
  if (!content) throw new AgentToolError("memory content is required", 400);

  let projectId: string | null = null;
  if (rawScope === "project") {
    const pid = typeof input.projectId === "string" ? input.projectId.trim() : "";
    if (!pid || pid === "null" || pid === "global") {
      throw new AgentToolError("projectId is required for project-scoped memory", 400);
    }
    projectId = pid;
  }

  const now = Date.now();
  const record: MemoryRecord = {
    id: `mem_${randomBytes(6).toString("hex")}`,
    scope: rawScope,
    projectId,
    title: deriveTitle(input.title, content),
    content,
    tags: normalizeTags(input.tags),
    createdAt: now,
    updatedAt: now,
  };

  const file = memoryFile();
  await withFileLock(file, async () => {
    const items = await readMemories();
    items.push(record);
    await writeJsonAtomic(file, items);
  });
  return record;
}

export async function updateMemory(
  id: string,
  input: {
    title?: unknown;
    content?: unknown;
    tags?: unknown;
    scope?: unknown;
    projectId?: unknown;
  },
): Promise<MemoryRecord | undefined> {
  const file = memoryFile();
  return withFileLock(file, async () => {
    const items = await readMemories();
    const idx = items.findIndex((m) => m.id === id);
    if (idx < 0) return undefined;
    const cur = items[idx]!;

    const nextScope =
      input.scope !== undefined ? String(input.scope).trim().toLowerCase() : cur.scope;
    if (nextScope !== "global" && nextScope !== "project") {
      throw new AgentToolError("scope must be 'global' or 'project'", 400);
    }

    let nextProjectId: string | null = null;
    if (nextScope === "project") {
      const candidate = input.projectId !== undefined ? input.projectId : cur.projectId;
      const pid = typeof candidate === "string" ? candidate.trim() : "";
      if (!pid || pid === "null" || pid === "global") {
        throw new AgentToolError("projectId is required for project-scoped memory", 400);
      }
      nextProjectId = pid;
    }

    const nextContent =
      input.content !== undefined
        ? (() => {
            if (typeof input.content !== "string" || !input.content.trim()) {
              throw new AgentToolError("memory content must be a non-empty string", 400);
            }
            return input.content.trim();
          })()
        : cur.content;

    const nextTitle =
      input.title !== undefined ? deriveTitle(input.title, nextContent) : cur.title;

    const updated: MemoryRecord = {
      ...cur,
      scope: nextScope,
      projectId: nextProjectId,
      title: nextTitle,
      content: nextContent,
      tags: input.tags !== undefined ? normalizeTags(input.tags) : cur.tags,
      updatedAt: Date.now(),
    };
    items[idx] = updated;
    await writeJsonAtomic(file, items);
    return updated;
  });
}

export async function deleteMemory(id: string): Promise<boolean> {
  const file = memoryFile();
  return withFileLock(file, async () => {
    const items = await readMemories();
    const next = items.filter((m) => m.id !== id);
    if (next.length === items.length) return false;
    await writeJsonAtomic(file, next);
    return true;
  });
}
