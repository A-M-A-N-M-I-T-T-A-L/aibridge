/**
 * Workspace-scoped PC file editing & task tools for the dashboard AI Chat
 * and /api/agent/* control routes.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { TaskManager } from "./tasks.js";
import type { McpManager } from "./mcp.js";
import { createMemory, deleteMemory, getEffectiveMemories, listMemories } from "./memory.js";
import { getSkill, listSkills } from "./skills.js";

export class AgentToolError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
    this.name = "AgentToolError";
  }
}

const SECRET_SEGMENTS = new Set([
  ".aibridge",
  "sessions.json",
  "vault.json",
  "vault.key",
  ".ssh",
  ".gnupg",
  "id_rsa",
  "id_ed25519",
]);

const SKIP_DIRS = new Set(["node_modules", ".git", "dist"]);
const MAX_READ_BYTES = 200 * 1024;
const MAX_SEARCH_MATCHES = 100;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 1000;

function isSecretSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (SECRET_SEGMENTS.has(lower)) return true;
  if (lower.startsWith("id_rsa.") || lower.startsWith("id_ed25519.")) return true;
  return false;
}

function hasSecretSegment(relPath: string): boolean {
  return relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => isSecretSegment(seg));
}

function escapesRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function nearestExistingPath(target: string): string | null {
  let cur = target;
  for (;;) {
    try {
      fs.lstatSync(cur);
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
}

/**
 * Resolve `relPath` strictly inside `root`, rejecting directory traversal
 * and blocked sensitive credential paths with HTTP 403.
 */
export function resolveSafePath(root: string, relPath = ""): string {
  if (typeof relPath !== "string") throw new AgentToolError("path must be a string", 400);
  if (relPath.includes("\0")) throw new AgentToolError("invalid path", 400);
  if (hasSecretSegment(relPath)) {
    throw new AgentToolError(`access to sensitive path '${relPath}' is blocked`, 403);
  }

  const absRoot = path.resolve(root);
  const absTarget = path.resolve(absRoot, relPath || ".");
  if (escapesRoot(absRoot, absTarget)) {
    throw new AgentToolError(`path '${relPath}' escapes workspace root`, 403);
  }

  const relFromRoot = path.relative(absRoot, absTarget);
  if (relFromRoot && hasSecretSegment(relFromRoot)) {
    throw new AgentToolError(`access to sensitive path '${relFromRoot}' is blocked`, 403);
  }

  // Symlink escape defense when root and an ancestor exist on disk.
  if (fs.existsSync(absRoot)) {
    const existing = nearestExistingPath(absTarget);
    if (existing) {
      try {
        const realRoot = fs.realpathSync(absRoot);
        const realExisting = fs.realpathSync(existing);
        if (escapesRoot(realRoot, realExisting)) {
          throw new AgentToolError(`path '${relPath}' escapes workspace root via symlink`, 403);
        }
        const realRel = path.relative(realRoot, realExisting);
        if (realRel && hasSecretSegment(realRel)) {
          throw new AgentToolError(`access to sensitive path '${realRel}' is blocked`, 403);
        }
      } catch (err) {
        if (err instanceof AgentToolError) throw err;
      }
    }
  }

  return absTarget;
}

function toRelPosix(root: string, absPath: string): string {
  const rel = path.relative(path.resolve(root), absPath);
  if (!rel) return ".";
  return rel.split(path.sep).join("/");
}

/** Compact line-based diff preview suitable for chat confirmation cards. */
export function buildDiffPreview(oldText: string, newText: string, maxLines = 80): string {
  if (oldText === newText) return "(no changes)";
  const oldLines = oldText.length ? oldText.split(/\r?\n/) : [];
  const newLines = newText.length ? newText.split(/\r?\n/) : [];

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }

  const out: string[] = [];
  const ctxStart = Math.max(0, prefix - 2);
  for (let i = ctxStart; i < prefix; i++) out.push(` ${oldLines[i]}`);
  for (let i = prefix; i <= oldEnd; i++) out.push(`-${oldLines[i]}`);
  for (let i = prefix; i <= newEnd; i++) out.push(`+${newLines[i]}`);
  const ctxEnd = Math.min(oldLines.length, oldEnd + 3);
  for (let i = oldEnd + 1; i < ctxEnd; i++) out.push(` ${oldLines[i]}`);

  if (out.length > maxLines) {
    return [...out.slice(0, maxLines), `... (${out.length - maxLines} more line(s))`].join("\n");
  }
  return out.join("\n");
}

function isExplicitlyTargetedSkipDir(root: string, relPath: string): Set<string> {
  const allow = new Set<string>();
  const norm = toRelPosix(root, path.resolve(root, relPath || "."));
  if (norm === ".") return allow;
  for (const seg of norm.split("/")) {
    if (SKIP_DIRS.has(seg)) allow.add(seg);
  }
  return allow;
}

export interface FileEntry {
  path: string;
  name: string;
  type: "file" | "dir";
  size: number;
  mtimeMs: number;
}

export async function listWorkspaceFiles(
  root: string,
  relPath = "",
  depth = 3,
): Promise<{ root: string; path: string; entries: FileEntry[]; truncated: boolean }> {
  const absStart = resolveSafePath(root, relPath);
  const maxDepth = Math.max(1, Math.min(10, Number.isFinite(depth) ? Math.floor(depth) : 3));
  const allowedSkipDirs = isExplicitlyTargetedSkipDir(root, relPath);

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(absStart);
  } catch {
    throw new AgentToolError(`path '${relPath || "."}' does not exist`, 404);
  }
  if (!stat.isDirectory()) {
    return {
      root: path.resolve(root),
      path: toRelPosix(root, absStart),
      entries: [{
        path: toRelPosix(root, absStart),
        name: path.basename(absStart),
        type: "file",
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      }],
      truncated: false,
    };
  }

  const entries: FileEntry[] = [];
  let truncated = false;

  const walk = async (dir: string, currentDepth: number): Promise<void> => {
    if (entries.length >= MAX_LIST_ENTRIES) { truncated = true; return; }
    let dirents: fs.Dirent[];
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1;
      const bd = b.isDirectory() ? 0 : 1;
      return ad !== bd ? ad - bd : a.name.localeCompare(b.name);
    });
    for (const d of dirents) {
      if (entries.length >= MAX_LIST_ENTRIES) { truncated = true; return; }
      if (isSecretSegment(d.name)) continue;
      if (d.isDirectory() && SKIP_DIRS.has(d.name) && !allowedSkipDirs.has(d.name)) continue;
      const absChild = path.join(dir, d.name);
      let childStat: fs.Stats;
      try {
        childStat = await fsp.lstat(absChild);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) continue;
      const isDir = childStat.isDirectory();
      entries.push({
        path: toRelPosix(root, absChild),
        name: d.name,
        type: isDir ? "dir" : "file",
        size: isDir ? 0 : childStat.size,
        mtimeMs: childStat.mtimeMs,
      });
      if (isDir && currentDepth < maxDepth) {
        await walk(absChild, currentDepth + 1);
      }
    }
  };

  await walk(absStart, 1);
  return { root: path.resolve(root), path: toRelPosix(root, absStart), entries, truncated };
}

export async function readWorkspaceFile(
  root: string,
  relPath: string,
  startLine?: number,
  endLine?: number,
): Promise<{
  path: string;
  content: string;
  size: number;
  totalLines: number;
  truncated: boolean;
  startLine?: number;
  endLine?: number;
}> {
  if (!relPath) throw new AgentToolError("path is required", 400);
  const abs = resolveSafePath(root, relPath);
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(abs);
  } catch {
    throw new AgentToolError(`file '${relPath}' not found`, 404);
  }
  if (!stat.isFile()) throw new AgentToolError(`'${relPath}' is not a file`, 400);

  let rawBuf: Buffer;
  let byteTruncated = false;
  if (stat.size > MAX_READ_BYTES && startLine === undefined && endLine === undefined) {
    const fh = await fsp.open(abs, "r");
    try {
      rawBuf = Buffer.alloc(MAX_READ_BYTES);
      const { bytesRead } = await fh.read(rawBuf, 0, MAX_READ_BYTES, 0);
      rawBuf = rawBuf.subarray(0, bytesRead);
      byteTruncated = true;
    } finally {
      await fh.close();
    }
  } else {
    rawBuf = await fsp.readFile(abs);
  }

  let text = rawBuf.toString("utf8");
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  let lineTruncated = false;

  if (startLine !== undefined || endLine !== undefined) {
    const s = Math.max(1, Math.floor(startLine ?? 1));
    const e = Math.min(totalLines, Math.max(s, Math.floor(endLine ?? totalLines)));
    text = lines.slice(s - 1, e).join("\n");
    if (Buffer.byteLength(text, "utf8") > MAX_READ_BYTES) {
      text = Buffer.from(text, "utf8").subarray(0, MAX_READ_BYTES).toString("utf8");
      lineTruncated = true;
    }
    return {
      path: toRelPosix(root, abs),
      content: text,
      size: stat.size,
      totalLines,
      truncated: byteTruncated || lineTruncated,
      startLine: s,
      endLine: e,
    };
  }

  return {
    path: toRelPosix(root, abs),
    content: text,
    size: stat.size,
    totalLines,
    truncated: byteTruncated,
  };
}

export async function writeWorkspaceFile(
  root: string,
  relPath: string,
  content: string,
): Promise<{ ok: true; path: string; bytes: number; created: boolean; diffPreview: string }> {
  if (!relPath) throw new AgentToolError("path is required", 400);
  if (typeof content !== "string") throw new AgentToolError("content must be a string", 400);
  const abs = resolveSafePath(root, relPath);
  let created = true;
  let oldContent = "";
  try {
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) throw new AgentToolError(`'${relPath}' is a directory`, 400);
    created = false;
    oldContent = await fsp.readFile(abs, "utf8");
  } catch (err) {
    if (err instanceof AgentToolError) throw err;
  }

  await fsp.mkdir(path.dirname(abs), { recursive: true });
  // Re-check symlink escape after parent directory creation.
  resolveSafePath(root, relPath);
  await fsp.writeFile(abs, content, "utf8");
  return {
    ok: true,
    path: toRelPosix(root, abs),
    bytes: Buffer.byteLength(content, "utf8"),
    created,
    diffPreview: buildDiffPreview(oldContent, content),
  };
}

export async function editWorkspaceFile(
  root: string,
  relPath: string,
  target: string,
  replacement: string,
): Promise<{ ok: true; path: string; replacements: number; diffPreview: string }> {
  if (!relPath) throw new AgentToolError("path is required", 400);
  if (typeof target !== "string" || !target.length) {
    throw new AgentToolError("target must be a non-empty string", 400);
  }
  if (typeof replacement !== "string") {
    throw new AgentToolError("replacement must be a string", 400);
  }
  const abs = resolveSafePath(root, relPath);
  let oldContent: string;
  try {
    oldContent = await fsp.readFile(abs, "utf8");
  } catch {
    throw new AgentToolError(`file '${relPath}' not found`, 404);
  }

  const parts = oldContent.split(target);
  const replacements = parts.length - 1;
  if (replacements === 0) {
    throw new AgentToolError(`target text not found in '${relPath}'`, 400);
  }
  const nextContent = parts.join(replacement);
  await fsp.writeFile(abs, nextContent, "utf8");
  return {
    ok: true,
    path: toRelPosix(root, abs),
    replacements,
    diffPreview: buildDiffPreview(oldContent, nextContent),
  };
}

export interface SearchMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export async function searchWorkspaceFiles(
  root: string,
  query: string,
  relPath = "",
): Promise<{ query: string; path: string; matches: SearchMatch[]; truncated: boolean }> {
  if (typeof query !== "string" || !query.trim()) {
    throw new AgentToolError("query is required", 400);
  }
  const needle = query.toLowerCase();
  const absStart = resolveSafePath(root, relPath);
  const allowedSkipDirs = isExplicitlyTargetedSkipDir(root, relPath);

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(absStart);
  } catch {
    throw new AgentToolError(`path '${relPath || "."}' does not exist`, 404);
  }

  const matches: SearchMatch[] = [];
  let truncated = false;

  const scanFile = async (absFile: string): Promise<void> => {
    if (matches.length >= MAX_SEARCH_MATCHES) { truncated = true; return; }
    let fileStat: fs.Stats;
    try {
      fileStat = await fsp.stat(absFile);
    } catch {
      return;
    }
    if (!fileStat.isFile() || fileStat.size > MAX_SEARCH_FILE_BYTES) return;
    let buf: Buffer;
    try {
      buf = await fsp.readFile(absFile);
    } catch {
      return;
    }
    // Skip likely binary files.
    if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) return;
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    const rel = toRelPosix(root, absFile);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const idx = line.toLowerCase().indexOf(needle);
      if (idx === -1) continue;
      matches.push({
        path: rel,
        line: i + 1,
        column: idx + 1,
        text: line.length > 240 ? `${line.slice(0, 240)}...` : line,
      });
      if (matches.length >= MAX_SEARCH_MATCHES) {
        truncated = true;
        return;
      }
    }
  };

  const walk = async (dir: string): Promise<void> => {
    if (matches.length >= MAX_SEARCH_MATCHES) { truncated = true; return; }
    let dirents: fs.Dirent[];
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (matches.length >= MAX_SEARCH_MATCHES) { truncated = true; return; }
      if (isSecretSegment(d.name)) continue;
      if (d.isDirectory() && SKIP_DIRS.has(d.name) && !allowedSkipDirs.has(d.name)) continue;
      const absChild = path.join(dir, d.name);
      let childStat: fs.Stats;
      try {
        childStat = await fsp.lstat(absChild);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) continue;
      if (childStat.isDirectory()) await walk(absChild);
      else if (childStat.isFile()) await scanFile(absChild);
    }
  };

  if (stat.isDirectory()) await walk(absStart);
  else if (stat.isFile()) await scanFile(absStart);

  return { query, path: toRelPosix(root, absStart), matches, truncated };
}

export const AGENT_TOOL_DEFS = [
  {
    type: "function" as const,
    function: {
      name: "list_files",
      description: "List files and directories inside the workspace. Skips node_modules, .git, and dist unless explicitly targeted.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path inside the workspace (defaults to '.')." },
          depth: { type: "number", description: "Maximum recursion depth (1–10, default 3)." },
        },
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_file",
      description: "Read a UTF-8 file inside the workspace (capped at ~200 KB). Supports optional 1-indexed line range.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the workspace." },
          startLine: { type: "number", description: "Optional 1-indexed start line (inclusive)." },
          endLine: { type: "number", description: "Optional 1-indexed end line (inclusive)." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "write_file",
      description: "Create or overwrite a file inside the workspace, creating parent directories as needed. Returns a diff preview.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the workspace." },
          content: { type: "string", description: "Full file contents to write." },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "edit_file",
      description: "Replace exact text occurrences in an existing file inside the workspace. Returns replacement count and diff preview.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the workspace." },
          target: { type: "string", description: "Exact existing text to replace." },
          replacement: { type: "string", description: "Replacement text." },
        },
        required: ["path", "target", "replacement"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "search_files",
      description: "Case-insensitive substring search across text files in the workspace (capped at 100 matches).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Text to search for." },
          path: { type: "string", description: "Optional relative directory or file to scope search." },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "run_task",
      description: "Start a long-running shell command as a background task inside the workspace. Returns taskId to monitor with get_task_status.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run." },
          cwd: { type: "string", description: "Optional relative working directory inside the workspace." },
          label: { type: "string", description: "Optional human-readable label for the task." },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_task_status",
      description: "Check status, exit code, elapsed time, and recent output of a background task.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "Task identifier returned by run_task." },
        },
        required: ["taskId"],
      },
    },
  },
];

export const EXTENSIBILITY_TOOL_DEFS = [
  {
    type: "function" as const,
    function: {
      name: "memory_list",
      description: "List persistent memories (global and active project scope by default). Supports optional scope and search query.",
      parameters: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["global", "project"], description: "Optional scope filter." },
          projectId: { type: "string", description: "Optional project id override." },
          query: { type: "string", description: "Optional case-insensitive substring filter." },
        },
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "memory_save",
      description: "Save a durable note or preference into persistent memory (global or project scope).",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short title for the memory." },
          content: { type: "string", description: "Memory content to persist." },
          scope: { type: "string", enum: ["global", "project"], description: "Defaults to 'project' when a project is active, else 'global'." },
          projectId: { type: "string", description: "Optional project id when saving a project-scoped memory." },
          tags: { type: "array", items: { type: "string" }, description: "Optional tags for searchability." },
        },
        required: ["content"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "memory_delete",
      description: "Delete a persistent memory record by its id.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Memory id returned by memory_list or memory_save." },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "skill_list",
      description: "List available SKILL.md instructions across active project, global, and system scopes.",
      parameters: {
        type: "object",
        properties: {
          projectId: { type: "string", description: "Optional project id override." },
          enabledOnly: { type: "boolean", description: "When true, return only enabled skills." },
        },
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "skill_read",
      description: "Read the full SKILL.md instructions for a skill by id or slug.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Skill id (e.g. global:my-skill or system:foo)." },
          slug: { type: "string", description: "Skill slug fallback if id is omitted." },
          projectId: { type: "string", description: "Optional project id override." },
        },
      },
    },
  },
];

export type ToolCategory = "fs" | "task" | "memory" | "skill" | "mcp";

export interface OpenAIToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolMeta {
  name: string;
  category: ToolCategory;
  label: string;
  description: string;
  requiresApproval: boolean;
  serverId?: string;
  serverName?: string;
  originalName?: string;
}

const BUILTIN_META: Record<string, { category: ToolCategory; label: string; requiresApproval: boolean }> = {
  list_files: { category: "fs", label: "List Files", requiresApproval: false },
  read_file: { category: "fs", label: "Read File", requiresApproval: false },
  write_file: { category: "fs", label: "Write File", requiresApproval: true },
  edit_file: { category: "fs", label: "Edit File", requiresApproval: true },
  search_files: { category: "fs", label: "Search Files", requiresApproval: false },
  run_task: { category: "task", label: "Run Task", requiresApproval: true },
  get_task_status: { category: "task", label: "Task Status", requiresApproval: false },
  memory_list: { category: "memory", label: "List Memory", requiresApproval: false },
  memory_save: { category: "memory", label: "Save Memory", requiresApproval: false },
  memory_delete: { category: "memory", label: "Delete Memory", requiresApproval: true },
  skill_list: { category: "skill", label: "List Skills", requiresApproval: false },
  skill_read: { category: "skill", label: "Read Skill", requiresApproval: false },
};

/** Build the complete OpenAI tool catalog (fs + task + memory + skill + connected MCP tools). */
export function buildAgentToolCatalog(opts: {
  projectId?: string | null;
  mcpManager?: McpManager;
} = {}): { tools: OpenAIToolDef[]; toolMeta: ToolMeta[] } {
  const tools: OpenAIToolDef[] = [...AGENT_TOOL_DEFS, ...EXTENSIBILITY_TOOL_DEFS];
  const toolMeta: ToolMeta[] = tools.map((t) => {
    const info = BUILTIN_META[t.function.name] ?? {
      category: "fs" as ToolCategory,
      label: t.function.name,
      requiresApproval: false,
    };
    return {
      name: t.function.name,
      category: info.category,
      label: info.label,
      description: t.function.description,
      requiresApproval: info.requiresApproval,
    };
  });

  if (opts.mcpManager) {
    for (const m of opts.mcpManager.listExposedTools(opts.projectId)) {
      const desc = m.description ? `[MCP: ${m.serverName}] ${m.description}` : `[MCP: ${m.serverName}] ${m.toolName}`;
      tools.push({
        type: "function",
        function: {
          name: m.exposedName,
          description: desc,
          parameters: m.inputSchema,
        },
      });
      toolMeta.push({
        name: m.exposedName,
        category: "mcp",
        label: `${m.serverName}: ${m.toolName}`,
        description: m.description,
        requiresApproval: true,
        serverId: m.serverId,
        serverName: m.serverName,
        originalName: m.toolName,
      });
    }
  }

  return { tools, toolMeta };
}

export interface AgentToolContext {
  workspaceRoot: string;
  taskManager: TaskManager;
  projectId?: string | null;
  projectRoot?: string | null;
  mcpManager?: McpManager;
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      throw new Error("arguments must be a JSON object");
    } catch (err) {
      throw new AgentToolError(`invalid tool arguments JSON: ${(err as Error).message}`, 400);
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  throw new AgentToolError("arguments must be an object", 400);
}

export async function executeAgentTool(
  name: string,
  rawArgs: unknown,
  ctx: AgentToolContext,
): Promise<unknown> {
  const args = parseArgs(rawArgs);
  switch (name) {
    case "list_files":
      return listWorkspaceFiles(
        ctx.workspaceRoot,
        typeof args.path === "string" ? args.path : "",
        typeof args.depth === "number" ? args.depth : 3,
      );
    case "read_file":
      return readWorkspaceFile(
        ctx.workspaceRoot,
        String(args.path ?? ""),
        typeof args.startLine === "number" ? args.startLine : undefined,
        typeof args.endLine === "number" ? args.endLine : undefined,
      );
    case "write_file":
      return writeWorkspaceFile(
        ctx.workspaceRoot,
        String(args.path ?? ""),
        typeof args.content === "string" ? args.content : String(args.content ?? ""),
      );
    case "edit_file":
      return editWorkspaceFile(
        ctx.workspaceRoot,
        String(args.path ?? ""),
        String(args.target ?? ""),
        typeof args.replacement === "string" ? args.replacement : String(args.replacement ?? ""),
      );
    case "search_files":
      return searchWorkspaceFiles(
        ctx.workspaceRoot,
        String(args.query ?? ""),
        typeof args.path === "string" ? args.path : "",
      );
    case "run_task": {
      const command = typeof args.command === "string" ? args.command : "";
      if (!command.trim()) throw new AgentToolError("command is required", 400);
      const cwdRel = typeof args.cwd === "string" ? args.cwd : "";
      const absCwd = resolveSafePath(ctx.workspaceRoot, cwdRel);
      let st: fs.Stats;
      try {
        st = await fsp.stat(absCwd);
      } catch {
        throw new AgentToolError(`cwd '${cwdRel || "."}' does not exist`, 404);
      }
      if (!st.isDirectory()) throw new AgentToolError(`cwd '${cwdRel || "."}' is not a directory`, 400);
      const task = ctx.taskManager.start({
        command,
        cwd: absCwd,
        label: typeof args.label === "string" ? args.label : undefined,
      });
      return {
        taskId: task.id,
        status: task.status,
        command: task.command,
        cwd: task.cwd,
        label: task.label,
      };
    }
    case "get_task_status": {
      const taskId = typeof args.taskId === "string" ? args.taskId : "";
      if (!taskId) throw new AgentToolError("taskId is required", 400);
      const detail = ctx.taskManager.getTail(taskId, 8192);
      if (!detail) throw new AgentToolError(`unknown task '${taskId}'`, 404);
      return {
        taskId: detail.id,
        status: detail.status,
        exitCode: detail.exitCode ?? null,
        elapsedMs: detail.elapsedMs,
        output: detail.output,
        truncated: detail.truncated,
        command: detail.command,
        label: detail.label,
        cwd: detail.cwd,
      };
    }
    case "memory_list": {
      const scope = typeof args.scope === "string" && args.scope.trim() ? args.scope.trim() : undefined;
      const pid = typeof args.projectId === "string" && args.projectId.trim()
        ? args.projectId.trim()
        : ctx.projectId ?? null;
      const q = typeof args.query === "string" ? args.query : "";
      const memories = scope
        ? await listMemories({ scope, projectId: pid, q })
        : await getEffectiveMemories(pid, q);
      return { memories };
    }
    case "memory_save": {
      const pid = typeof args.projectId === "string" && args.projectId.trim()
        ? args.projectId.trim()
        : ctx.projectId ?? null;
      const scope = typeof args.scope === "string" && args.scope.trim()
        ? args.scope.trim()
        : pid
          ? "project"
          : "global";
      const memory = await createMemory({
        scope,
        projectId: scope === "project" ? pid : null,
        title: args.title,
        content: args.content,
        tags: args.tags,
      });
      return { memory };
    }
    case "memory_delete": {
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) throw new AgentToolError("memory id is required", 400);
      const deleted = await deleteMemory(id);
      if (!deleted) throw new AgentToolError(`unknown memory '${id}'`, 404);
      return { ok: true, id };
    }
    case "skill_list": {
      const pid = typeof args.projectId === "string" && args.projectId.trim()
        ? args.projectId.trim()
        : ctx.projectId ?? null;
      const all = await listSkills({
        projectId: pid,
        projectRoot: pid ? (ctx.projectRoot ?? ctx.workspaceRoot) : null,
        includeBody: false,
      });
      const skills = args.enabledOnly === true ? all.filter((s) => s.enabled) : all;
      return { skills };
    }
    case "skill_read": {
      const idOrSlug = typeof args.id === "string" && args.id.trim()
        ? args.id.trim()
        : typeof args.slug === "string"
          ? args.slug.trim()
          : "";
      if (!idOrSlug) throw new AgentToolError("skill id or slug is required", 400);
      const pid = typeof args.projectId === "string" && args.projectId.trim()
        ? args.projectId.trim()
        : ctx.projectId ?? null;
      const skill = await getSkill(idOrSlug, {
        projectId: pid,
        projectRoot: pid ? (ctx.projectRoot ?? ctx.workspaceRoot) : null,
      });
      if (!skill) throw new AgentToolError(`unknown skill '${idOrSlug}'`, 404);
      return { skill };
    }
    default: {
      if (name.startsWith("mcp__") && ctx.mcpManager) {
        return ctx.mcpManager.callExposedTool(name, args, ctx.projectId);
      }
      throw new AgentToolError(`unknown tool '${name}'`, 404);
    }
  }
}
