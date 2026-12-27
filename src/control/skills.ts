/**
 * Skill discovery and management:
 *   - global custom (editable):  ~/.aibridge/skills/<slug>/SKILL.md
 *   - project custom (editable): <projectRoot>/.aibridge/skills/<slug>/SKILL.md
 *   - system (read-only):        ~/.agents/skills/<slug>/SKILL.md
 *                                (override path via AIBRIDGE_SYSTEM_SKILLS_DIR for tests)
 *   - enable/disable state:      ~/.aibridge/skills-state.json
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sessionHome } from "../core/config.js";
import { AgentToolError } from "./agent-tools.js";
import { readJsonFile, withFileLock, writeJsonAtomic } from "./projects.js";

export type SkillScope = "global" | "project" | "system";

export interface SkillRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  scope: SkillScope;
  projectId: string | null;
  path: string;
  enabled: boolean;
  editable: boolean;
  body?: string;
}

interface SkillsStateFile {
  states: Record<string, boolean>;
}

export function globalSkillsDir(): string {
  return path.join(sessionHome(), "skills");
}

export function projectSkillsDir(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), ".aibridge", "skills");
}

export function systemSkillsDir(): string {
  const override = process.env["AIBRIDGE_SYSTEM_SKILLS_DIR"]?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".agents", "skills");
}

export function skillsStateFile(): string {
  return path.join(sessionHome(), "skills-state.json");
}

async function readSkillsState(): Promise<SkillsStateFile> {
  const raw = await readJsonFile<unknown>(skillsStateFile(), { states: {} });
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { states?: unknown };
    if (obj.states && typeof obj.states === "object" && !Array.isArray(obj.states)) {
      const states: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(obj.states as Record<string, unknown>)) {
        if (typeof v === "boolean") states[k] = v;
      }
      return { states };
    }
  }
  return { states: {} };
}

function unquoteYaml(val: string): string {
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) as string; } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/** Parse YAML frontmatter (`name` and `description`) from SKILL.md without external deps. */
export function parseSkillMarkdown(raw: string): { name: string; description: string; body: string } {
  const text = raw.replace(/^\uFEFF/, "");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { name: "", description: "", body: text.trimStart() };
  }
  const front = match[1]!;
  const body = text.slice(match[0].length).replace(/^\r?\n/, "").replace(/\s*$/, "");
  const lines = front.split(/\r?\n/);

  const meta: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const rest = kv[2]!.trim();

    if (/^[>|][-+]?$/.test(rest)) {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      let baseIndent = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!;
        if (!next.trim()) {
          blockLines.push("");
          i = j;
          continue;
        }
        const indent = next.length - next.trimStart().length;
        if (indent === 0) break;
        if (baseIndent < 0) baseIndent = indent;
        blockLines.push(next.slice(Math.min(baseIndent, indent)));
        i = j;
      }
      meta[key] = folded
        ? blockLines
            .join("\n")
            .replace(/([^\n])\n([^\n])/g, "$1 $2")
            .trim()
        : blockLines.join("\n").trim();
    } else {
      meta[key] = unquoteYaml(rest);
    }
  }

  return {
    name: meta.name ?? "",
    description: meta.description ?? "",
    body,
  };
}

export function renderSkillMarkdown(name: string, description: string, content: string): string {
  const safeName = JSON.stringify(name.trim());
  const safeDesc = JSON.stringify(description.trim());
  const trimmedBody = content.replace(/^\r?\n/, "").replace(/\s*$/, "");
  return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${trimmedBody}\n`;
}

export function slugifySkill(input: string): string {
  const slug = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!slug || slug === "." || slug === "..") {
    throw new AgentToolError("skill slug must contain letters or numbers", 400);
  }
  return slug;
}

function escapesDir(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function makeSkillId(scope: SkillScope, slug: string, projectId: string | null): string {
  if (scope === "project" && projectId) return `project:${projectId}:${slug}`;
  return `${scope}:${slug}`;
}

async function scanSkillsRoot(
  rootDir: string,
  scope: SkillScope,
  projectId: string | null,
  editable: boolean,
  states: Record<string, boolean>,
  includeBody: boolean,
): Promise<SkillRecord[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: SkillRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const slug = entry.name;
    if (slug.startsWith(".") || slug.includes("..")) continue;
    const skillDir = path.join(rootDir, slug);
    const mdPath = path.join(skillDir, "SKILL.md");
    if (escapesDir(rootDir, mdPath)) continue;
    let raw: string;
    try {
      raw = await fsp.readFile(mdPath, "utf8");
    } catch {
      continue;
    }
    const parsed = parseSkillMarkdown(raw);
    const id = makeSkillId(scope, slug, projectId);
    const defaultEnabled = scope !== "system";
    const enabled = states[id] !== undefined ? states[id]! : defaultEnabled;
    results.push({
      id,
      slug,
      name: parsed.name || slug,
      description: parsed.description || "",
      scope,
      projectId: scope === "project" ? projectId : null,
      path: mdPath,
      enabled,
      editable,
      ...(includeBody ? { body: parsed.body } : {}),
    });
  }
  return results;
}

export interface SkillScopeOptions {
  projectId?: string | null;
  projectRoot?: string | null;
  includeBody?: boolean;
}

export async function listSkills(opts: SkillScopeOptions = {}): Promise<SkillRecord[]> {
  const state = await readSkillsState();
  const includeBody = Boolean(opts.includeBody);
  const projectId = typeof opts.projectId === "string" && opts.projectId.trim() ? opts.projectId.trim() : null;
  const projectRoot = typeof opts.projectRoot === "string" && opts.projectRoot.trim() ? opts.projectRoot.trim() : null;

  const lists = await Promise.all([
    projectId && projectRoot
      ? scanSkillsRoot(projectSkillsDir(projectRoot), "project", projectId, true, state.states, includeBody)
      : Promise.resolve([]),
    scanSkillsRoot(globalSkillsDir(), "global", null, true, state.states, includeBody),
    scanSkillsRoot(systemSkillsDir(), "system", null, false, state.states, includeBody),
  ]);

  const order: Record<SkillScope, number> = { project: 0, global: 1, system: 2 };
  return lists.flat().sort((a, b) => {
    if (order[a.scope] !== order[b.scope]) return order[a.scope] - order[b.scope];
    return a.name.localeCompare(b.name);
  });
}

export async function listEnabledSkills(opts: SkillScopeOptions = {}): Promise<SkillRecord[]> {
  const all = await listSkills({ ...opts, includeBody: false });
  return all.filter((s) => s.enabled);
}

export async function getSkill(idOrSlug: string, opts: SkillScopeOptions = {}): Promise<SkillRecord | undefined> {
  const target = idOrSlug.trim();
  if (!target) return undefined;
  const all = await listSkills({ ...opts, includeBody: true });
  return all.find((s) => s.id === target) ?? all.find((s) => s.slug === target);
}

export async function createSkill(input: {
  slug?: unknown;
  name?: unknown;
  description?: unknown;
  content?: unknown;
  scope?: unknown;
  projectId?: unknown;
  projectRoot?: string | null;
}): Promise<SkillRecord> {
  const scope = typeof input.scope === "string" ? input.scope.trim().toLowerCase() : "global";
  if (scope !== "global" && scope !== "project") {
    throw new AgentToolError("scope must be 'global' or 'project'", 400);
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new AgentToolError("skill name is required", 400);
  const description = typeof input.description === "string" ? input.description.trim() : "";
  const content = typeof input.content === "string" ? input.content : "";
  const slug = slugifySkill(typeof input.slug === "string" && input.slug.trim() ? input.slug : name);

  let baseDir: string;
  let projectId: string | null = null;
  if (scope === "project") {
    projectId = typeof input.projectId === "string" && input.projectId.trim() ? input.projectId.trim() : null;
    if (!projectId || !input.projectRoot) {
      throw new AgentToolError("projectId and valid project root are required for project skill", 400);
    }
    baseDir = projectSkillsDir(input.projectRoot);
  } else {
    baseDir = globalSkillsDir();
  }

  const skillDir = path.join(baseDir, slug);
  const mdPath = path.join(skillDir, "SKILL.md");
  if (escapesDir(baseDir, mdPath)) {
    throw new AgentToolError("invalid skill slug", 400);
  }
  try {
    await fsp.access(mdPath);
    throw new AgentToolError(`skill '${slug}' already exists in ${scope} scope`, 409);
  } catch (err) {
    if (err instanceof AgentToolError) throw err;
  }

  await fsp.mkdir(skillDir, { recursive: true });
  await fsp.writeFile(mdPath, renderSkillMarkdown(name, description, content), "utf8");

  const id = makeSkillId(scope, slug, projectId);
  const stateFile = skillsStateFile();
  await withFileLock(stateFile, async () => {
    const state = await readSkillsState();
    state.states[id] = true;
    await writeJsonAtomic(stateFile, state);
  });

  return {
    id,
    slug,
    name,
    description,
    scope,
    projectId,
    path: mdPath,
    enabled: true,
    editable: true,
    body: content.replace(/^\r?\n/, "").replace(/\s*$/, ""),
  };
}

export async function updateSkill(
  id: string,
  input: {
    name?: unknown;
    description?: unknown;
    content?: unknown;
    enabled?: unknown;
    projectId?: string | null;
    projectRoot?: string | null;
  },
): Promise<SkillRecord | undefined> {
  const existing = await getSkill(id, { projectId: input.projectId, projectRoot: input.projectRoot });
  if (!existing) return undefined;

  const wantsContentEdit =
    input.name !== undefined || input.description !== undefined || input.content !== undefined;
  if (wantsContentEdit && !existing.editable) {
    throw new AgentToolError("system skills are read-only", 403);
  }

  let nextName = existing.name;
  let nextDesc = existing.description;
  let nextBody = existing.body ?? "";

  if (wantsContentEdit) {
    if (input.name !== undefined) {
      if (typeof input.name !== "string" || !input.name.trim()) {
        throw new AgentToolError("skill name must be a non-empty string", 400);
      }
      nextName = input.name.trim();
    }
    if (input.description !== undefined) {
      nextDesc = typeof input.description === "string" ? input.description.trim() : "";
    }
    if (input.content !== undefined) {
      nextBody = typeof input.content === "string" ? input.content.replace(/^\r?\n/, "").replace(/\s*$/, "") : "";
    }
    await fsp.writeFile(existing.path, renderSkillMarkdown(nextName, nextDesc, nextBody), "utf8");
  }

  let nextEnabled = existing.enabled;
  if (typeof input.enabled === "boolean") {
    nextEnabled = input.enabled;
    const stateFile = skillsStateFile();
    await withFileLock(stateFile, async () => {
      const state = await readSkillsState();
      state.states[existing.id] = nextEnabled;
      await writeJsonAtomic(stateFile, state);
    });
  }

  return {
    ...existing,
    name: nextName,
    description: nextDesc,
    body: nextBody,
    enabled: nextEnabled,
  };
}

export async function deleteSkill(
  id: string,
  opts: SkillScopeOptions = {},
): Promise<boolean> {
  const existing = await getSkill(id, opts);
  if (!existing) return false;
  if (!existing.editable) {
    throw new AgentToolError("system skills are read-only", 403);
  }
  const skillDir = path.dirname(existing.path);
  await fsp.rm(skillDir, { recursive: true, force: true });
  const stateFile = skillsStateFile();
  await withFileLock(stateFile, async () => {
    const state = await readSkillsState();
    if (existing.id in state.states) {
      delete state.states[existing.id];
      await writeJsonAtomic(stateFile, state);
    }
  });
  return true;
}
