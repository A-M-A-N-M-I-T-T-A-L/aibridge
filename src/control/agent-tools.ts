/**
 * Workspace-scoped PC file editing & task tools for the dashboard AI Chat
 * and /api/agent/* control routes.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { terminateProcessTree, type TaskManager } from "./tasks.js";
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
const DEFAULT_GLOB_RESULTS = 200;
const MAX_GLOB_RESULTS = 1000;
const MAX_INFO_LINE_COUNT_BYTES = 2 * 1024 * 1024;
const MAX_BINARY_WRITE_BYTES = 10 * 1024 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MAX_COMMAND_TIMEOUT_MS = 120_000;
const ENV_PROBE_TIMEOUT_MS = 5_000;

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
  replaceAll = true,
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

  let replacements: number;
  let nextContent: string;
  if (replaceAll) {
    const parts = oldContent.split(target);
    replacements = parts.length - 1;
    if (replacements === 0) {
      throw new AgentToolError(`target text not found in '${relPath}'`, 400);
    }
    nextContent = parts.join(replacement);
  } else {
    const idx = oldContent.indexOf(target);
    if (idx === -1) {
      throw new AgentToolError(`target text not found in '${relPath}'`, 400);
    }
    replacements = 1;
    nextContent = oldContent.slice(0, idx) + replacement + oldContent.slice(idx + target.length);
  }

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

function escapeRegExpChar(ch: string): string {
  return /[.+^$()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** Convert a simple POSIX glob (`*`, `**`, `?`, `{a,b}`) into an anchored RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const norm = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (ch === "{") {
      const close = norm.indexOf("}", i + 1);
      if (close > i) {
        const alts = norm
          .slice(i + 1, close)
          .split(",")
          .map((part) => part.split("").map(escapeRegExpChar).join(""));
        re += `(?:${alts.join("|")})`;
        i = close;
      } else {
        re += "\\{";
      }
    } else {
      re += escapeRegExpChar(ch);
    }
  }
  re += "$";
  return new RegExp(re, process.platform === "win32" ? "i" : "");
}

export async function globWorkspaceFiles(
  root: string,
  pattern: string,
  relPath = "",
  maxResults = DEFAULT_GLOB_RESULTS,
): Promise<{ path: string; pattern: string; matches: FileEntry[]; truncated: boolean }> {
  if (typeof pattern !== "string" || !pattern.trim()) {
    throw new AgentToolError("pattern is required", 400);
  }
  const absStart = resolveSafePath(root, relPath);
  const limit = Math.max(1, Math.min(MAX_GLOB_RESULTS, Number.isFinite(maxResults) ? Math.floor(maxResults) : DEFAULT_GLOB_RESULTS));
  const allowedSkipDirs = isExplicitlyTargetedSkipDir(root, relPath);
  for (const seg of pattern.replace(/\\/g, "/").split("/")) {
    if (SKIP_DIRS.has(seg)) allowedSkipDirs.add(seg);
  }
  const regex = globToRegExp(pattern);

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(absStart);
  } catch {
    throw new AgentToolError(`path '${relPath || "."}' does not exist`, 404);
  }
  if (!stat.isDirectory()) {
    throw new AgentToolError(`path '${relPath || "."}' is not a directory`, 400);
  }

  const matches: FileEntry[] = [];
  let truncated = false;

  const walk = async (dir: string): Promise<void> => {
    if (matches.length >= limit) { truncated = true; return; }
    let dirents: fs.Dirent[];
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (matches.length >= limit) { truncated = true; return; }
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
      const relToStart = path.relative(absStart, absChild).split(path.sep).join("/");
      const isDir = childStat.isDirectory();
      if (regex.test(relToStart)) {
        matches.push({
          path: toRelPosix(root, absChild),
          name: d.name,
          type: isDir ? "dir" : "file",
          size: isDir ? 0 : childStat.size,
          mtimeMs: childStat.mtimeMs,
        });
      }
      if (isDir) await walk(absChild);
    }
  };

  await walk(absStart);
  return { path: toRelPosix(root, absStart), pattern, matches, truncated };
}

export async function getWorkspaceFileInfo(
  root: string,
  relPath: string,
): Promise<{
  path: string;
  exists: boolean;
  type?: "file" | "dir" | "symlink" | "other";
  size?: number;
  mtimeMs?: number;
  extension?: string;
  isBinary?: boolean;
  lineCount?: number;
}> {
  if (!relPath) throw new AgentToolError("path is required", 400);
  const abs = resolveSafePath(root, relPath);
  const rel = toRelPosix(root, abs);
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { path: rel, exists: false };
    }
    throw new AgentToolError(`cannot stat '${relPath}': ${(err as Error).message}`, 400);
  }

  const type = stat.isFile()
    ? "file"
    : stat.isDirectory()
      ? "dir"
      : stat.isSymbolicLink()
        ? "symlink"
        : "other";
  const info: {
    path: string;
    exists: boolean;
    type: "file" | "dir" | "symlink" | "other";
    size: number;
    mtimeMs: number;
    extension: string;
    isBinary?: boolean;
    lineCount?: number;
  } = {
    path: rel,
    exists: true,
    type,
    size: type === "dir" ? 0 : stat.size,
    mtimeMs: stat.mtimeMs,
    extension: type === "file" ? path.extname(abs).toLowerCase() : "",
  };

  if (type === "file") {
    try {
      if (stat.size <= MAX_INFO_LINE_COUNT_BYTES) {
        const buf = await fsp.readFile(abs);
        const binary = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
        info.isBinary = binary;
        if (!binary) {
          info.lineCount = buf.length === 0 ? 0 : buf.toString("utf8").split(/\r?\n/).length;
        }
      } else {
        const fh = await fsp.open(abs, "r");
        try {
          const head = Buffer.alloc(4096);
          const { bytesRead } = await fh.read(head, 0, 4096, 0);
          info.isBinary = head.subarray(0, bytesRead).includes(0);
        } finally {
          await fh.close();
        }
      }
    } catch {
      /* metadata-only fallback */
    }
  }

  return info;
}

export async function createWorkspaceDirectory(
  root: string,
  relPath: string,
): Promise<{ ok: true; path: string; created: boolean }> {
  if (!relPath) throw new AgentToolError("path is required", 400);
  const abs = resolveSafePath(root, relPath);
  const existed = fs.existsSync(abs);
  await fsp.mkdir(abs, { recursive: true });
  resolveSafePath(root, relPath);
  return { ok: true, path: toRelPosix(root, abs), created: !existed };
}

export async function deleteWorkspacePath(
  root: string,
  relPath: string,
  recursive = false,
): Promise<{ ok: true; path: string; type: string; deleted: true }> {
  if (!relPath) throw new AgentToolError("path is required", 400);
  const absRoot = path.resolve(root);
  const abs = resolveSafePath(root, relPath);
  if (abs === absRoot) throw new AgentToolError("refusing to delete workspace root", 400);

  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AgentToolError(`path '${relPath}' not found`, 404);
    }
    throw new AgentToolError(`cannot delete '${relPath}': ${(err as Error).message}`, 400);
  }

  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    if (recursive) {
      await fsp.rm(abs, { recursive: true, force: false });
    } else {
      try {
        await fsp.rmdir(abs);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOTEMPTY" || code === "EEXIST") {
          throw new AgentToolError(`directory '${relPath}' is not empty; pass recursive: true to delete it`, 400);
        }
        throw new AgentToolError(`failed to delete directory '${relPath}': ${(err as Error).message}`, 400);
      }
    }
    return { ok: true, path: toRelPosix(root, abs), type: "dir", deleted: true };
  }

  await fsp.unlink(abs);
  return { ok: true, path: toRelPosix(root, abs), type: stat.isSymbolicLink() ? "symlink" : "file", deleted: true };
}

async function copyDirSafe(absRoot: string, srcDir: string, dstDir: string): Promise<void> {
  await fsp.mkdir(dstDir, { recursive: true });
  const dirents = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const d of dirents) {
    if (isSecretSegment(d.name)) continue;
    const srcChild = path.join(srcDir, d.name);
    const dstChild = path.join(dstDir, d.name);
    const relSrc = path.relative(absRoot, srcChild);
    if (relSrc && hasSecretSegment(relSrc)) continue;
    let st: fs.Stats;
    try {
      st = await fsp.lstat(srcChild);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      await copyDirSafe(absRoot, srcChild, dstChild);
    } else if (st.isFile()) {
      await fsp.copyFile(srcChild, dstChild);
    }
  }
}

export async function copyWorkspacePath(
  root: string,
  sourceRel: string,
  destRel: string,
  overwrite = false,
): Promise<{ ok: true; source: string; destination: string; type: "file" | "dir"; copied: true }> {
  if (!sourceRel || !destRel) throw new AgentToolError("source and destination are required", 400);
  const absRoot = path.resolve(root);
  const absSrc = resolveSafePath(root, sourceRel);
  const absDst = resolveSafePath(root, destRel);
  if (absSrc === absRoot) throw new AgentToolError("refusing to copy workspace root", 400);
  if (absDst === absRoot) throw new AgentToolError("refusing to overwrite workspace root", 400);
  if (absSrc === absDst) throw new AgentToolError("source and destination are identical", 400);

  let srcStat: fs.Stats;
  try {
    srcStat = await fsp.lstat(absSrc);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AgentToolError(`source '${sourceRel}' not found`, 404);
    }
    throw new AgentToolError(`cannot access '${sourceRel}': ${(err as Error).message}`, 400);
  }
  if (srcStat.isSymbolicLink()) throw new AgentToolError("copying symlinks is not supported", 400);

  if (srcStat.isDirectory() && !escapesRoot(absSrc, absDst)) {
    throw new AgentToolError("cannot copy a directory into itself", 400);
  }

  let dstExists = false;
  try {
    await fsp.lstat(absDst);
    dstExists = true;
  } catch {
    dstExists = false;
  }
  if (dstExists && !overwrite) {
    throw new AgentToolError(`destination '${destRel}' already exists; pass overwrite: true to replace it`, 409);
  }

  await fsp.mkdir(path.dirname(absDst), { recursive: true });
  resolveSafePath(root, destRel);

  if (srcStat.isDirectory()) {
    if (dstExists && overwrite) await fsp.rm(absDst, { recursive: true, force: true });
    await copyDirSafe(absRoot, absSrc, absDst);
    return { ok: true, source: toRelPosix(root, absSrc), destination: toRelPosix(root, absDst), type: "dir", copied: true };
  }

  await fsp.copyFile(absSrc, absDst);
  return { ok: true, source: toRelPosix(root, absSrc), destination: toRelPosix(root, absDst), type: "file", copied: true };
}

export async function moveWorkspacePath(
  root: string,
  sourceRel: string,
  destRel: string,
  overwrite = false,
): Promise<{ ok: true; source: string; destination: string; moved: boolean }> {
  if (!sourceRel || !destRel) throw new AgentToolError("source and destination are required", 400);
  const absRoot = path.resolve(root);
  const absSrc = resolveSafePath(root, sourceRel);
  const absDst = resolveSafePath(root, destRel);
  if (absSrc === absRoot) throw new AgentToolError("refusing to move workspace root", 400);
  if (absDst === absRoot) throw new AgentToolError("refusing to overwrite workspace root", 400);
  if (absSrc === absDst) {
    return { ok: true, source: toRelPosix(root, absSrc), destination: toRelPosix(root, absDst), moved: false };
  }

  let srcStat: fs.Stats;
  try {
    srcStat = await fsp.lstat(absSrc);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AgentToolError(`source '${sourceRel}' not found`, 404);
    }
    throw new AgentToolError(`cannot access '${sourceRel}': ${(err as Error).message}`, 400);
  }
  if (srcStat.isDirectory() && !escapesRoot(absSrc, absDst)) {
    throw new AgentToolError("cannot move a directory into itself", 400);
  }

  let dstExists = false;
  try {
    await fsp.lstat(absDst);
    dstExists = true;
  } catch {
    dstExists = false;
  }
  if (dstExists && !overwrite) {
    throw new AgentToolError(`destination '${destRel}' already exists; pass overwrite: true to replace it`, 409);
  }

  await fsp.mkdir(path.dirname(absDst), { recursive: true });
  resolveSafePath(root, destRel);

  if (dstExists && overwrite) {
    await fsp.rm(absDst, { recursive: true, force: true });
  }
  try {
    await fsp.rename(absSrc, absDst);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      await copyWorkspacePath(root, sourceRel, destRel, overwrite);
      await deleteWorkspacePath(root, sourceRel, true);
    } else {
      throw new AgentToolError(`failed to move '${sourceRel}' to '${destRel}': ${(err as Error).message}`, 400);
    }
  }
  return { ok: true, source: toRelPosix(root, absSrc), destination: toRelPosix(root, absDst), moved: true };
}

export async function writeWorkspaceBinaryFile(
  root: string,
  relPath: string,
  base64Input: string,
): Promise<{ ok: true; path: string; bytes: number; created: boolean }> {
  if (!relPath) throw new AgentToolError("path is required", 400);
  if (typeof base64Input !== "string") throw new AgentToolError("base64 must be a string", 400);
  const abs = resolveSafePath(root, relPath);

  const stripped = base64Input.replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, "");
  if (stripped.length % 4 !== 0 || (stripped.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(stripped))) {
    throw new AgentToolError("invalid base64 content", 400);
  }
  const buf = Buffer.from(stripped, "base64");
  if (buf.length > MAX_BINARY_WRITE_BYTES) {
    throw new AgentToolError(`binary payload exceeds ${MAX_BINARY_WRITE_BYTES} bytes`, 413);
  }

  let created = true;
  try {
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) throw new AgentToolError(`'${relPath}' is a directory`, 400);
    created = false;
  } catch (err) {
    if (err instanceof AgentToolError) throw err;
  }

  await fsp.mkdir(path.dirname(abs), { recursive: true });
  resolveSafePath(root, relPath);
  await fsp.writeFile(abs, buf);
  return { ok: true, path: toRelPosix(root, abs), bytes: buf.length, created };
}

export type ShellChoice = "auto" | "powershell" | "cmd" | "bash" | "sh";

function resolveShellInvocation(shellOpt?: string): { exe: string; argsPrefix: string[]; shell: string } {
  const isWin = process.platform === "win32";
  const choice = (shellOpt || "auto").toLowerCase();
  switch (choice) {
    case "auto":
      return isWin
        ? { exe: "powershell.exe", argsPrefix: ["-NoProfile", "-NonInteractive", "-Command"], shell: "powershell" }
        : { exe: "sh", argsPrefix: ["-c"], shell: "sh" };
    case "powershell":
      return {
        exe: isWin ? "powershell.exe" : "pwsh",
        argsPrefix: ["-NoProfile", "-NonInteractive", "-Command"],
        shell: "powershell",
      };
    case "cmd":
      if (!isWin) throw new AgentToolError("cmd shell is only available on Windows", 400);
      return { exe: "cmd.exe", argsPrefix: ["/d", "/s", "/c"], shell: "cmd" };
    case "bash":
      return { exe: "bash", argsPrefix: ["-c"], shell: "bash" };
    case "sh":
      return { exe: "sh", argsPrefix: ["-c"], shell: "sh" };
    default:
      throw new AgentToolError(`unsupported shell '${shellOpt}'`, 400);
  }
}

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  elapsedMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  shell: string;
  cwd: string;
}

export async function runWorkspaceCommand(
  root: string,
  command: string,
  opts: { cwd?: string; timeoutMs?: number; shell?: string } = {},
): Promise<CommandResult> {
  if (typeof command !== "string" || !command.trim()) {
    throw new AgentToolError("command is required", 400);
  }
  const cwdRel = typeof opts.cwd === "string" ? opts.cwd : "";
  const absCwd = resolveSafePath(root, cwdRel);
  let st: fs.Stats;
  try {
    st = await fsp.stat(absCwd);
  } catch {
    throw new AgentToolError(`cwd '${cwdRel || "."}' does not exist`, 404);
  }
  if (!st.isDirectory()) throw new AgentToolError(`cwd '${cwdRel || "."}' is not a directory`, 400);

  const rawTimeout = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
    ? Math.floor(opts.timeoutMs)
    : DEFAULT_COMMAND_TIMEOUT_MS;
  const timeoutMs = Math.max(1000, Math.min(MAX_COMMAND_TIMEOUT_MS, rawTimeout));
  const invocation = resolveShellInvocation(opts.shell);
  const startedAt = Date.now();

  return await new Promise<CommandResult>((resolve) => {
    let stdoutBuf: Buffer = Buffer.alloc(0);
    let stderrBuf: Buffer = Buffer.alloc(0);
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;

    const appendTail = (current: Buffer, chunk: Buffer): Buffer => {
      if (!chunk.length) return current;
      const merged = Buffer.concat([current, chunk]);
      if (merged.length > MAX_COMMAND_OUTPUT_BYTES) {
        truncated = true;
        return merged.subarray(merged.length - MAX_COMMAND_OUTPUT_BYTES);
      }
      return merged;
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve({
        ok: !timedOut && exitCode === 0,
        exitCode,
        timedOut,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        stdout: stdoutBuf.toString("utf8"),
        stderr: stderrBuf.toString("utf8"),
        truncated,
        shell: invocation.shell,
        cwd: toRelPosix(root, absCwd),
      });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.exe, [...invocation.argsPrefix, command], {
        cwd: absCwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          PYTHONUTF8: "1",
          PYTHONIOENCODING: "utf-8",
        },
      });
    } catch (err) {
      stderrBuf = appendTail(stderrBuf, Buffer.from(`${(err as Error).message}\n`, "utf8"));
      finish(null);
      return;
    }

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateProcessTree(child, () => settled);
      forceTimer = setTimeout(() => finish(null), 2500);
      forceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf = appendTail(stdoutBuf, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf = appendTail(stderrBuf, chunk);
    });
    child.on("error", (err) => {
      stderrBuf = appendTail(stderrBuf, Buffer.from(`${err.message}\n`, "utf8"));
      finish(null);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

function probeRuntime(
  exe: string,
  args: string[],
  timeoutMs = ENV_PROBE_TIMEOUT_MS,
): Promise<{ available: boolean; version?: string }> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { available: boolean; version?: string }) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(exe, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      finish({ available: false });
      return;
    }
    timer = setTimeout(() => {
      terminateProcessTree(child, () => done);
      finish({ available: false });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (c: Buffer) => { if (out.length < 1024) out += c.toString("utf8"); });
    child.stderr?.on("data", (c: Buffer) => { if (err.length < 1024) err += c.toString("utf8"); });
    child.on("error", () => finish({ available: false }));
    child.on("close", (code) => {
      if (code === 0) {
        const line = (out || err).trim().split(/\r?\n/)[0]?.trim();
        finish({ available: true, ...(line ? { version: line } : {}) });
      } else {
        finish({ available: false });
      }
    });
  });
}

const PYTHON_DOC_PACKAGES = [
  "openpyxl",
  "pandas",
  "xlsxwriter",
  "reportlab",
  "pypdf",
  "fitz",
  "docx",
  "pptx",
  "matplotlib",
  "PIL",
] as const;

export async function checkWorkspaceEnvironment(root: string): Promise<{
  platform: string;
  arch: string;
  defaultShell: string;
  cwd: string;
  runtimes: Record<string, { available: boolean; version?: string }>;
  pythonCommand: string | null;
  pythonPackages: Record<string, boolean>;
}> {
  const isWin = process.platform === "win32";
  const entries = await Promise.all([
    probeRuntime("node", ["--version"]).then((r) => ["node", r] as const),
    (isWin
      ? probeRuntime("cmd.exe", ["/d", "/s", "/c", "npm", "--version"])
      : probeRuntime("npm", ["--version"])
    ).then((r) => ["npm", r] as const),
    probeRuntime("python", ["--version"]).then((r) => ["python", r] as const),
    probeRuntime("python3", ["--version"]).then((r) => ["python3", r] as const),
    ...(isWin ? [probeRuntime("py", ["--version"]).then((r) => ["py", r] as const)] : []),
    probeRuntime("git", ["--version"]).then((r) => ["git", r] as const),
    ...(isWin
      ? [probeRuntime("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"]).then((r) => ["powershell", r] as const)]
      : [probeRuntime("bash", ["--version"]).then((r) => ["bash", r] as const)]),
    probeRuntime("pandoc", ["--version"]).then((r) => ["pandoc", r] as const),
    probeRuntime("soffice", ["--version"]).then((r) => ["libreoffice", r] as const),
    probeRuntime("ffmpeg", ["-version"]).then((r) => ["ffmpeg", r] as const),
  ]);
  const runtimes = Object.fromEntries(entries);
  const pythonCommand = runtimes.python?.available
    ? "python"
    : runtimes.python3?.available
      ? "python3"
      : runtimes.py?.available
        ? "py"
        : null;

  const pythonPackages: Record<string, boolean> = {};
  if (pythonCommand) {
    const script = [
      "import importlib.util, json",
      `mods = ${JSON.stringify(PYTHON_DOC_PACKAGES)}`,
      "print(json.dumps({m: importlib.util.find_spec(m) is not None for m in mods}))",
    ].join("; ");
    const probe = await probeRuntime(pythonCommand, ["-c", script]);
    if (probe.available && probe.version) {
      try {
        const parsed = JSON.parse(probe.version) as Record<string, boolean>;
        for (const pkg of PYTHON_DOC_PACKAGES) {
          pythonPackages[pkg] = parsed[pkg] === true;
        }
      } catch {
        /* ignore malformed probe output */
      }
    }
  }

  return {
    platform: process.platform,
    arch: process.arch,
    defaultShell: isWin ? "powershell" : "sh",
    cwd: path.resolve(root),
    runtimes,
    pythonCommand,
    pythonPackages,
  };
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
      description: "Replace exact text in an existing workspace file. Returns replacement count and diff preview.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the workspace." },
          target: { type: "string", description: "Exact existing text to replace." },
          replacement: { type: "string", description: "Replacement text." },
          replaceAll: { type: "boolean", description: "Replace all matches (default true) or only the first match (false)." },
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
      name: "glob_files",
      description: "Find files matching a glob pattern (e.g. '**/*.xlsx', 'src/*.ts'). Skips node_modules, .git, and dist unless targeted.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern using *, **, ?, or {a,b}." },
          path: { type: "string", description: "Optional base directory relative to workspace." },
          maxResults: { type: "number", description: "Maximum matches (1–1000, default 200)." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "file_info",
      description: "Inspect metadata for a workspace path (exists, type, size, mtime, extension, isBinary, lineCount). Safe for binary files like .xlsx/.pdf.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path inside the workspace." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "create_directory",
      description: "Create a directory (and missing parents) inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative directory path to create." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "delete_file",
      description: "Delete a file or directory inside the workspace. Pass recursive=true for non-empty directories.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path to delete." },
          recursive: { type: "boolean", description: "Allow deleting non-empty directories (default false)." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "move_file",
      description: "Move or rename a file or directory inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", description: "Existing relative source path." },
          destination: { type: "string", description: "Relative destination path." },
          overwrite: { type: "boolean", description: "Replace destination if it exists (default false)." },
        },
        required: ["source", "destination"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "copy_file",
      description: "Copy a file or directory inside the workspace (skips secrets and symlinks).",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", description: "Existing relative source path." },
          destination: { type: "string", description: "Relative destination path." },
          overwrite: { type: "boolean", description: "Replace destination if it exists (default false)." },
        },
        required: ["source", "destination"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "write_binary_file",
      description: "Write a binary file inside the workspace from base64 data (max 10 MB).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the workspace." },
          base64: { type: "string", description: "Base64-encoded bytes (optional data: URL prefix stripped)." },
        },
        required: ["path", "base64"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "run_command",
      description: "Run a shell/PowerShell command synchronously inside the workspace and return stdout, stderr, exitCode, and elapsedMs. Use for scripts, Python/Node, generating Excel/PDF/DOCX files, builds, and tests.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute (PowerShell on Windows by default, sh on POSIX)." },
          cwd: { type: "string", description: "Optional relative working directory inside the workspace." },
          timeoutMs: { type: "number", description: "Timeout in ms (1000–120000, default 30000)." },
          shell: { type: "string", enum: ["auto", "powershell", "cmd", "bash", "sh"], description: "Shell override (default auto)." },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "check_environment",
      description: "Check available runtimes (node, python, git, powershell, libreoffice, pandoc, ffmpeg) and Python document libraries (openpyxl, pandas, reportlab, pypdf, docx, pptx, matplotlib, PIL).",
      parameters: {
        type: "object",
        properties: {},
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
  {
    type: "function" as const,
    function: {
      name: "list_tasks",
      description: "List running and recent background tasks.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "send_task_input",
      description: "Send stdin text to a running background task.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "Task identifier returned by run_task." },
          input: { type: "string", description: "Text to write to task stdin (include '\\n' if needed)." },
        },
        required: ["taskId", "input"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "kill_task",
      description: "Stop a running background task by its taskId.",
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
  glob_files: { category: "fs", label: "Glob Files", requiresApproval: false },
  file_info: { category: "fs", label: "File Info", requiresApproval: false },
  create_directory: { category: "fs", label: "Create Directory", requiresApproval: false },
  delete_file: { category: "fs", label: "Delete File", requiresApproval: true },
  move_file: { category: "fs", label: "Move File", requiresApproval: true },
  copy_file: { category: "fs", label: "Copy File", requiresApproval: true },
  write_binary_file: { category: "fs", label: "Write Binary", requiresApproval: true },
  run_command: { category: "task", label: "Run Command", requiresApproval: true },
  check_environment: { category: "task", label: "Check Environment", requiresApproval: false },
  run_task: { category: "task", label: "Run Task", requiresApproval: true },
  get_task_status: { category: "task", label: "Task Status", requiresApproval: false },
  list_tasks: { category: "task", label: "List Tasks", requiresApproval: false },
  send_task_input: { category: "task", label: "Send Task Input", requiresApproval: true },
  kill_task: { category: "task", label: "Kill Task", requiresApproval: true },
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
        args.replaceAll === undefined ? true : Boolean(args.replaceAll),
      );
    case "search_files":
      return searchWorkspaceFiles(
        ctx.workspaceRoot,
        String(args.query ?? ""),
        typeof args.path === "string" ? args.path : "",
      );
    case "glob_files":
      return globWorkspaceFiles(
        ctx.workspaceRoot,
        String(args.pattern ?? ""),
        typeof args.path === "string" ? args.path : "",
        typeof args.maxResults === "number" ? args.maxResults : DEFAULT_GLOB_RESULTS,
      );
    case "file_info":
      return getWorkspaceFileInfo(ctx.workspaceRoot, String(args.path ?? ""));
    case "create_directory":
      return createWorkspaceDirectory(ctx.workspaceRoot, String(args.path ?? ""));
    case "delete_file":
      return deleteWorkspacePath(
        ctx.workspaceRoot,
        String(args.path ?? ""),
        args.recursive === true,
      );
    case "move_file":
      return moveWorkspacePath(
        ctx.workspaceRoot,
        String(args.source ?? ""),
        String(args.destination ?? ""),
        args.overwrite === true,
      );
    case "copy_file":
      return copyWorkspacePath(
        ctx.workspaceRoot,
        String(args.source ?? ""),
        String(args.destination ?? ""),
        args.overwrite === true,
      );
    case "write_binary_file":
      return writeWorkspaceBinaryFile(
        ctx.workspaceRoot,
        String(args.path ?? ""),
        typeof args.base64 === "string" ? args.base64 : "",
      );
    case "run_command":
      return runWorkspaceCommand(
        ctx.workspaceRoot,
        typeof args.command === "string" ? args.command : "",
        {
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
          shell: typeof args.shell === "string" ? args.shell : undefined,
        },
      );
    case "check_environment":
      return checkWorkspaceEnvironment(ctx.workspaceRoot);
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
    case "list_tasks":
      return { tasks: ctx.taskManager.list().slice(0, 50) };
    case "send_task_input": {
      const taskId = typeof args.taskId === "string" ? args.taskId : "";
      if (!taskId) throw new AgentToolError("taskId is required", 400);
      if (typeof args.input !== "string") throw new AgentToolError("input must be a string", 400);
      const res = ctx.taskManager.sendInput(taskId, args.input);
      if (!res.ok) throw new AgentToolError(res.error ?? "failed to send input", res.status ?? 400);
      return { ok: true, taskId, bytes: Buffer.byteLength(args.input, "utf8") };
    }
    case "kill_task": {
      const taskId = typeof args.taskId === "string" ? args.taskId : "";
      if (!taskId) throw new AgentToolError("taskId is required", 400);
      const killed = ctx.taskManager.kill(taskId);
      if (!killed) throw new AgentToolError(`unknown task '${taskId}'`, 404);
      return { ok: true, taskId: killed.id, status: killed.status };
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
