/**
 * Lightweight dependency-free MCP JSON-RPC 2.0 client manager supporting:
 *   - stdio transport (newline-delimited JSON-RPC over child process pipes)
 *   - http transport  (JSON-RPC POST accepting JSON or SSE `data:` responses)
 * Config persisted at ~/.aibridge/mcp.json (atomic 0o600 writes).
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { sessionHome } from "../core/config.js";
import type { EventBus } from "./events.js";
import { AgentToolError } from "./agent-tools.js";
import { readJsonFile, withFileLock, writeJsonAtomic } from "./projects.js";

export type McpTransport = "stdio" | "http";
export type McpScope = "global" | "project";
export type McpStatus = "connected" | "disconnected" | "error" | "disabled";

export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  scope: McpScope;
  projectId: string | null;
  enabled: boolean;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerState extends McpServerConfig {
  status: McpStatus;
  error?: string;
  tools: McpToolInfo[];
  lastConnectedAt?: number;
  stderrTail?: string;
}

export interface ExposedMcpTool {
  exposedName: string;
  serverId: string;
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_STDERR_BYTES = 8192;
const MAX_TOOL_LIST_PAGES = 10;

export function mcpConfigFile(): string {
  return path.join(sessionHome(), "mcp.json");
}

function sanitizeSegment(raw: string, maxLen = 40): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  return (cleaned || "server").slice(0, maxLen);
}

function sanitizeToolSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned || "tool";
}

export function formatMcpToolName(serverId: string, toolName: string): string {
  return `mcp__${sanitizeSegment(serverId)}__${sanitizeToolSegment(toolName)}`;
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new AgentToolError("args must be an array of strings", 400);
  return raw.map((x) => String(x));
}

function normalizeStringMap(raw: unknown, label: string): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentToolError(`${label} must be an object mapping strings to strings`, 400);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] = String(v ?? "");
  }
  return out;
}

function validateServerFields(cfg: McpServerConfig): void {
  if (!cfg.name.trim()) throw new AgentToolError("MCP server name is required", 400);
  if (cfg.transport !== "stdio" && cfg.transport !== "http") {
    throw new AgentToolError("transport must be 'stdio' or 'http'", 400);
  }
  if (cfg.scope !== "global" && cfg.scope !== "project") {
    throw new AgentToolError("scope must be 'global' or 'project'", 400);
  }
  if (cfg.scope === "project" && !cfg.projectId) {
    throw new AgentToolError("projectId is required for project-scoped MCP server", 400);
  }
  if (cfg.transport === "stdio" && !cfg.command?.trim()) {
    throw new AgentToolError("command is required for stdio MCP server", 400);
  }
  if (cfg.transport === "http") {
    const rawUrl = cfg.url?.trim() ?? "";
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new AgentToolError("valid http(s) url is required for http MCP server", 400);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AgentToolError("MCP http url must use http:// or https://", 400);
    }
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

class StdioMcpConnection {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private buffer = "";
  private stderrBuf = Buffer.alloc(0);
  private closed = false;
  private readonly onUnexpectedClose: (reason: string) => void;

  constructor(cfg: McpServerConfig, onUnexpectedClose: (reason: string) => void) {
    this.onUnexpectedClose = onUnexpectedClose;
    this.child = spawn(cfg.command!, cfg.args ?? [], {
      env: { ...process.env, ...(cfg.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.child.stdin?.on("error", () => { /* ignore EPIPE */ });
    this.child.stdout?.on("data", (chunk: Buffer) => this.handleStdout(chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => this.appendStderr(chunk));
    this.child.on("error", (err) => {
      this.appendStderr(Buffer.from(`${err.message}\n`, "utf8"));
      this.failAll(`process error: ${err.message}`);
    });
    this.child.on("close", (code, signal) => {
      const reason = `process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      const wasClosed = this.closed;
      this.failAll(reason);
      if (!wasClosed) this.onUnexpectedClose(reason);
    });
  }

  stderrTail(): string {
    return this.stderrBuf.toString("utf8");
  }

  private appendStderr(chunk: Buffer): void {
    let next = Buffer.concat([this.stderrBuf, chunk]);
    if (next.length > MAX_STDERR_BYTES) next = next.subarray(next.length - MAX_STDERR_BYTES);
    this.stderrBuf = next;
  }

  private handleStdout(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    for (;;) {
      const idx = this.buffer.indexOf("\n");
      if (idx < 0) break;
      const line = this.buffer.slice(0, idx).replace(/\r$/, "").trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        this.appendStderr(Buffer.from(`[non-json stdout] ${line.slice(0, 240)}\n`, "utf8"));
        continue;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || `JSON-RPC error ${msg.error.code ?? ""}`.trim()));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  }

  private failAll(reason: string): void {
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return Promise.reject(new Error("MCP stdio connection is closed"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin!.write(payload, "utf8");
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err as Error);
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) return;
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params) msg.params = params;
    try {
      this.child.stdin.write(JSON.stringify(msg) + "\n", "utf8");
    } catch {
      /* ignore write errors on closing pipe */
    }
  }

  async close(): Promise<void> {
    if (this.closed && this.child.exitCode !== null) return;
    this.closed = true;
    this.failAll("MCP server disconnected");
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
        resolve();
      }, 1500);
      timer.unref?.();
      this.child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      try { this.child.kill(); } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

function parseSseJsonRpc(body: string, expectedId: number): RpcResponse | undefined {
  let lastParsed: RpcResponse | undefined;
  const blocks = body.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const joined = dataLines.join("\n").trim();
    if (!joined || joined === "[DONE]") continue;
    try {
      const obj = JSON.parse(joined) as RpcResponse;
      lastParsed = obj;
      if (obj.id === expectedId) return obj;
    } catch {
      /* ignore malformed SSE frame */
    }
  }
  return lastParsed;
}

class HttpMcpConnection {
  private nextId = 1;
  private sessionId: string | undefined;

  constructor(private readonly cfg: McpServerConfig) {}

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.cfg.headers ?? {}),
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    return headers;
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const resp = await fetch(this.cfg.url!, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: ctrl.signal,
      });
      const sid = resp.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`HTTP ${resp.status}${text ? `: ${text.slice(0, 240)}` : ""}`);
      }
      const ctype = (resp.headers.get("content-type") ?? "").toLowerCase();
      const text = await resp.text();
      if (!text.trim()) return undefined;
      const rpc = ctype.includes("text/event-stream")
        ? parseSseJsonRpc(text, id)
        : (JSON.parse(text) as RpcResponse);
      if (!rpc) throw new Error("empty MCP HTTP response");
      if (rpc.error) throw new Error(rpc.error.message || `JSON-RPC error ${rpc.error.code ?? ""}`.trim());
      return rpc.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async notify(method: string, params?: Record<string, unknown>, timeoutMs = 5_000): Promise<void> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
      if (params) msg.params = params;
      await fetch(this.cfg.url!, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(msg),
        signal: ctrl.signal,
      });
    } catch {
      /* notifications are best-effort */
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    this.sessionId = undefined;
  }
}

interface RuntimeEntry {
  config: McpServerConfig;
  status: McpStatus;
  error?: string;
  tools: McpToolInfo[];
  lastConnectedAt?: number;
  stdio?: StdioMcpConnection;
  http?: HttpMcpConnection;
}

export interface McpManagerOptions {
  eventBus?: EventBus;
  timeoutMs?: number;
}

export class McpManager {
  private readonly entries = new Map<string, RuntimeEntry>();
  private readonly eventBus?: EventBus;
  private readonly timeoutMs: number;

  constructor(opts: McpManagerOptions = {}) {
    this.eventBus = opts.eventBus;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  private emit(type: string, data: Record<string, unknown>): void {
    this.eventBus?.publish({
      type: type as import("../core/architecture-types.js").ControlEvent["type"],
      at: Date.now(),
      data,
    });
  }

  private toState(e: RuntimeEntry): McpServerState {
    const stderr = e.stdio?.stderrTail();
    return {
      ...e.config,
      status: e.status,
      ...(e.error ? { error: e.error } : {}),
      tools: e.tools,
      ...(e.lastConnectedAt !== undefined ? { lastConnectedAt: e.lastConnectedAt } : {}),
      ...(stderr ? { stderrTail: stderr } : {}),
    };
  }

  private async persist(): Promise<void> {
    const file = mcpConfigFile();
    await withFileLock(file, async () => {
      const configs = [...this.entries.values()].map((e) => e.config);
      await writeJsonAtomic(file, configs);
    });
  }

  async init(): Promise<void> {
    const raw = await readJsonFile<unknown>(mcpConfigFile(), []);
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const cfg = item as McpServerConfig;
      if (typeof cfg.id !== "string" || !cfg.id.trim()) continue;
      this.entries.set(cfg.id, {
        config: {
          ...cfg,
          scope: cfg.scope === "project" ? "project" : "global",
          projectId: cfg.scope === "project" && cfg.projectId ? cfg.projectId : null,
          enabled: cfg.enabled !== false,
        },
        status: cfg.enabled === false ? "disabled" : "disconnected",
        tools: [],
      });
    }
  }

  list(): McpServerState[] {
    return [...this.entries.values()].map((e) => this.toState(e));
  }

  get(id: string): McpServerState | undefined {
    const e = this.entries.get(id);
    return e ? this.toState(e) : undefined;
  }

  listExposedTools(projectId?: string | null): ExposedMcpTool[] {
    const pid = typeof projectId === "string" && projectId.trim() && projectId !== "null" && projectId !== "global"
      ? projectId.trim()
      : null;
    const out: ExposedMcpTool[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.config.enabled || entry.status !== "connected") continue;
      if (entry.config.scope === "project" && entry.config.projectId !== pid) continue;
      for (const tool of entry.tools) {
        out.push({
          exposedName: formatMcpToolName(entry.config.id, tool.name),
          serverId: entry.config.id,
          serverName: entry.config.name,
          toolName: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
      }
    }
    return out;
  }

  async add(input: Record<string, unknown>): Promise<McpServerState> {
    const scope = input.scope === "project" ? "project" : "global";
    const projectId = scope === "project" && typeof input.projectId === "string" && input.projectId.trim()
      ? input.projectId.trim()
      : null;
    const transport: McpTransport = input.transport === "http" ? "http" : "stdio";
    const cfg: McpServerConfig = {
      id: typeof input.id === "string" && input.id.trim()
        ? sanitizeSegment(input.id.trim(), 48)
        : `mcp_${randomBytes(5).toString("hex")}`,
      name: typeof input.name === "string" ? input.name.trim() : "",
      transport,
      ...(transport === "stdio"
        ? {
            command: typeof input.command === "string" ? input.command.trim() : "",
            args: normalizeStringArray(input.args) ?? [],
            ...(input.env !== undefined ? { env: normalizeStringMap(input.env, "env") } : {}),
          }
        : {
            url: typeof input.url === "string" ? input.url.trim() : "",
            ...(input.headers !== undefined ? { headers: normalizeStringMap(input.headers, "headers") } : {}),
          }),
      scope,
      projectId,
      enabled: input.enabled !== false,
    };
    validateServerFields(cfg);
    if (this.entries.has(cfg.id)) {
      throw new AgentToolError(`MCP server '${cfg.id}' already exists`, 409);
    }

    const entry: RuntimeEntry = {
      config: cfg,
      status: cfg.enabled ? "disconnected" : "disabled",
      tools: [],
    };
    this.entries.set(cfg.id, entry);
    await this.persist();
    if (cfg.enabled) {
      await this.connect(cfg.id).catch(() => { /* error captured on entry state */ });
    }
    return this.toState(entry);
  }

  async update(id: string, input: Record<string, unknown>): Promise<McpServerState | undefined> {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    const cur = entry.config;
    const transport: McpTransport =
      input.transport === "http" ? "http" : input.transport === "stdio" ? "stdio" : cur.transport;
    const scope: McpScope =
      input.scope === "project" ? "project" : input.scope === "global" ? "global" : cur.scope;
    const projectId = scope === "project"
      ? (input.projectId !== undefined
          ? (typeof input.projectId === "string" && input.projectId.trim() ? input.projectId.trim() : null)
          : cur.projectId)
      : null;

    const next: McpServerConfig = {
      id: cur.id,
      name: typeof input.name === "string" ? input.name.trim() : cur.name,
      transport,
      scope,
      projectId,
      enabled: typeof input.enabled === "boolean" ? input.enabled : cur.enabled,
      ...(transport === "stdio"
        ? {
            command: typeof input.command === "string" ? input.command.trim() : cur.command,
            args: input.args !== undefined ? normalizeStringArray(input.args) ?? [] : cur.args ?? [],
            ...(input.env !== undefined
              ? { env: normalizeStringMap(input.env, "env") }
              : cur.env
                ? { env: cur.env }
                : {}),
          }
        : {
            url: typeof input.url === "string" ? input.url.trim() : cur.url,
            ...(input.headers !== undefined
              ? { headers: normalizeStringMap(input.headers, "headers") }
              : cur.headers
                ? { headers: cur.headers }
                : {}),
          }),
    };
    validateServerFields(next);

    await this.disconnect(id);
    entry.config = next;
    await this.persist();
    if (next.enabled) {
      await this.connect(id).catch(() => { /* error stored on entry */ });
    } else {
      entry.status = "disabled";
      entry.error = undefined;
      entry.tools = [];
    }
    return this.toState(entry);
  }

  async remove(id: string): Promise<boolean> {
    if (!this.entries.has(id)) return false;
    await this.disconnect(id);
    this.entries.delete(id);
    await this.persist();
    return true;
  }

  private async fetchAllTools(
    send: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  ): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
      const res = (await send("tools/list", cursor ? { cursor } : {})) as {
        tools?: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }>;
        nextCursor?: string;
      } | undefined;
      for (const t of res?.tools ?? []) {
        if (!t || typeof t.name !== "string" || !t.name.trim()) continue;
        tools.push({
          name: t.name.trim(),
          description: typeof t.description === "string" ? t.description : "",
          inputSchema:
            t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)
              ? t.inputSchema
              : { type: "object", properties: {} },
        });
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return tools;
  }

  async connect(id: string): Promise<McpServerState> {
    const entry = this.entries.get(id);
    if (!entry) throw new AgentToolError(`unknown MCP server '${id}'`, 404);
    await this.disconnect(id);

    const cfg = entry.config;
    try {
      const initParams = {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "aibridge", version: "1.0.0" },
      };

      if (cfg.transport === "stdio") {
        const conn = new StdioMcpConnection(cfg, (reason) => {
          if (entry.stdio !== conn) return;
          entry.stdio = undefined;
          entry.status = entry.config.enabled ? "error" : "disabled";
          entry.error = reason;
          entry.tools = [];
        });
        entry.stdio = conn;
        await conn.request("initialize", initParams, this.timeoutMs);
        conn.notify("notifications/initialized");
        entry.tools = await this.fetchAllTools((m, p) => conn.request(m, p, this.timeoutMs));
      } else {
        const conn = new HttpMcpConnection(cfg);
        entry.http = conn;
        await conn.request("initialize", initParams, this.timeoutMs);
        await conn.notify("notifications/initialized");
        entry.tools = await this.fetchAllTools((m, p) => conn.request(m, p, this.timeoutMs));
      }

      entry.status = "connected";
      entry.error = undefined;
      entry.lastConnectedAt = Date.now();
      this.emit("mcp.connected", { serverId: id, name: cfg.name, toolCount: entry.tools.length });
      return this.toState(entry);
    } catch (err) {
      const msg = (err as Error).message || String(err);
      await entry.stdio?.close();
      await entry.http?.close();
      entry.stdio = undefined;
      entry.http = undefined;
      entry.status = "error";
      entry.error = msg;
      entry.tools = [];
      this.emit("mcp.error", { serverId: id, name: cfg.name, error: msg });
      throw new AgentToolError(`failed to connect MCP server '${cfg.name}': ${msg}`, 502);
    }
  }

  async disconnect(id: string): Promise<McpServerState | undefined> {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    const stdio = entry.stdio;
    const http = entry.http;
    entry.stdio = undefined;
    entry.http = undefined;
    await stdio?.close();
    await http?.close();
    entry.tools = [];
    entry.status = entry.config.enabled ? "disconnected" : "disabled";
    if (!entry.config.enabled) entry.error = undefined;
    return this.toState(entry);
  }

  async callTool(
    id: string,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    const entry = this.entries.get(id);
    if (!entry) throw new AgentToolError(`unknown MCP server '${id}'`, 404);
    if (!toolName.trim()) throw new AgentToolError("tool name is required", 400);
    if (entry.status !== "connected" || (!entry.stdio && !entry.http)) {
      throw new AgentToolError(`MCP server '${entry.config.name}' is not connected`, 409);
    }
    try {
      const params = { name: toolName, arguments: args };
      if (entry.stdio) return await entry.stdio.request("tools/call", params, this.timeoutMs);
      return await entry.http!.request("tools/call", params, this.timeoutMs);
    } catch (err) {
      throw new AgentToolError(`MCP tool '${toolName}' failed: ${(err as Error).message}`, 502);
    }
  }

  async callExposedTool(
    exposedName: string,
    args: Record<string, unknown> = {},
    projectId?: string | null,
  ): Promise<unknown> {
    const match = this.listExposedTools(projectId).find((t) => t.exposedName === exposedName);
    if (!match) {
      throw new AgentToolError(`unknown or disconnected MCP tool '${exposedName}'`, 404);
    }
    return this.callTool(match.serverId, match.toolName, args);
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.entries.keys()].map((id) => this.disconnect(id)));
  }
}
