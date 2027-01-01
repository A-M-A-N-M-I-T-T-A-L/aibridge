import type {
  ApiKeySummary,
  BridgeConfig,
  ChatMessageRecord,
  ChatRecord,
  ContextPreviewResponse,
  FileEntry,
  FullSessionRecord,
  KeyExpiryOption,
  LogEntry,
  LoginResult,
  TokenImportResult,
  McpScope,
  McpServerState,
  McpTransport,
  MemoryRecord,
  MemoryScope,
  OpenAIToolDef,
  OverviewResponse,
  ProjectRecord,
  ProviderInfo,
  SearchMatch,
  SessionSummary,
  SkillRecord,
  TaskSummary,
  ToolMeta,
} from "./types";

declare global {
  interface Window {
    __AIBRIDGE_TOKEN__?: string;
    __AIBRIDGE_API__?: string;
  }
}

export function getControlToken(): string {
  if (typeof window === "undefined") return "";
  if (window.__AIBRIDGE_TOKEN__) return window.__AIBRIDGE_TOKEN__;
  try {
    const params = new URLSearchParams(window.location.search);
    const t = params.get("token");
    if (t) {
      sessionStorage.setItem("aibridge-token", t);
      return t;
    }
    return sessionStorage.getItem("aibridge-token") ?? "";
  } catch {
    return "";
  }
}

export function getApiBase(): string {
  if (typeof window === "undefined") return "";
  return window.__AIBRIDGE_API__ ?? "";
}

export function getWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const base = getApiBase();
  const host = base ? new URL(base).host : window.location.host;
  const token = encodeURIComponent(getControlToken());
  return `${proto}//${host}/events?token=${token}`;
}

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const token = getControlToken();
  if (token) headers.set("x-aibridge-token", token);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await fetch(`${getApiBase()}${path}`, { ...init, headers });
  const text = await res.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!res.ok) {
    const errField = (data as { error?: string | { message?: string } })?.error;
    const msg =
      typeof errField === "string"
        ? errField
        : errField?.message ?? `HTTP ${res.status}`;
    throw new ApiError(msg, res.status, data);
  }
  return data as T;
}

function withProject(params: URLSearchParams, projectId?: string | null): URLSearchParams {
  if (projectId && projectId !== "global") params.set("projectId", projectId);
  return params;
}

export const api = {
  overview: () => req<OverviewResponse>("/api/overview"),
  providers: () => req<{ providers: ProviderInfo[] }>("/api/providers"),
  testProvider: (id: string) =>
    req<{ ok: boolean; reason?: string }>(`/api/providers/${encodeURIComponent(id)}/test`, {
      method: "POST",
    }),
  loginProvider: async (id: string): Promise<LoginResult> => {
    const headers = new Headers({ "content-type": "application/json" });
    const token = getControlToken();
    if (token) headers.set("x-aibridge-token", token);
    const res = await fetch(`${getApiBase()}/api/providers/${encodeURIComponent(id)}/login`, {
      method: "POST",
      headers,
    });
    const data = (await res.json().catch(() => ({}))) as LoginResult;
    if (!res.ok && data.ok === undefined) {
      return {
        ok: false,
        error: data.error ?? `HTTP ${res.status}`,
        relaunchCommand: data.relaunchCommand,
      };
    }
    return data;
  },
  deleteProviderSession: (id: string) =>
    req<{ ok: boolean }>(`/api/providers/${encodeURIComponent(id)}/session`, {
      method: "DELETE",
    }),
  importProviderToken: (
    id: string,
    input: { token?: string; cookie?: string; save?: boolean; testChat?: boolean },
  ) =>
    req<TokenImportResult>(`/api/providers/${encodeURIComponent(id)}/token`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // Projects
  projects: () => req<{ projects: ProjectRecord[]; activeWorkspaceRoot: string }>("/api/projects"),
  createProject: (input: { name: string; root: string }) =>
    req<{ project: ProjectRecord }>("/api/projects", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateProject: (id: string, input: { name?: string; root?: string }) =>
    req<{ project: ProjectRecord }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteProject: (id: string) =>
    req<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Persistent Chats
  chats: (projectId?: string | null) => {
    const q = new URLSearchParams();
    if (projectId !== undefined) {
      q.set("projectId", projectId === null ? "global" : projectId);
    }
    const qs = q.toString();
    return req<{ chats: ChatRecord[] }>(`/api/chats${qs ? `?${qs}` : ""}`);
  },
  chat: (id: string) => req<{ chat: ChatRecord }>(`/api/chats/${encodeURIComponent(id)}`),
  createChat: (input: {
    title?: string;
    projectId?: string | null;
    model?: string;
    reasoningEffort?: string;
  }) =>
    req<{ chat: ChatRecord }>("/api/chats", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateChat: (
    id: string,
    input: {
      title?: string;
      projectId?: string | null;
      model?: string;
      reasoningEffort?: string;
      messages?: ChatMessageRecord[];
    },
  ) =>
    req<{ chat: ChatRecord }>(`/api/chats/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteChat: (id: string) =>
    req<{ ok: boolean }>(`/api/chats/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Memory
  memories: (filter?: {
    scope?: MemoryScope;
    projectId?: string | null;
    q?: string;
    includeGlobal?: boolean;
  }) => {
    const q = new URLSearchParams();
    if (filter?.scope) q.set("scope", filter.scope);
    if (filter?.projectId && filter.projectId !== "global") q.set("projectId", filter.projectId);
    if (filter?.q?.trim()) q.set("q", filter.q.trim());
    if (filter?.includeGlobal) q.set("includeGlobal", "true");
    const qs = q.toString();
    return req<{ memories: MemoryRecord[] }>(`/api/memory${qs ? `?${qs}` : ""}`);
  },
  createMemory: (input: {
    scope: MemoryScope;
    projectId?: string | null;
    title?: string;
    content: string;
    tags?: string[];
  }) =>
    req<{ memory: MemoryRecord }>("/api/memory", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateMemory: (
    id: string,
    input: {
      scope?: MemoryScope;
      projectId?: string | null;
      title?: string;
      content?: string;
      tags?: string[];
    },
  ) =>
    req<{ memory: MemoryRecord }>(`/api/memory/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteMemory: (id: string) =>
    req<{ ok: boolean }>(`/api/memory/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Skills
  skills: (projectId?: string | null) => {
    const q = withProject(new URLSearchParams(), projectId);
    const qs = q.toString();
    return req<{ skills: SkillRecord[] }>(`/api/skills${qs ? `?${qs}` : ""}`);
  },
  skill: (id: string, projectId?: string | null) => {
    const q = withProject(new URLSearchParams(), projectId);
    const qs = q.toString();
    return req<{ skill: SkillRecord }>(`/api/skills/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`);
  },
  createSkill: (input: {
    slug?: string;
    name: string;
    description: string;
    content: string;
    scope: "global" | "project";
    projectId?: string | null;
  }) =>
    req<{ skill: SkillRecord }>("/api/skills", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateSkill: (
    id: string,
    input: {
      name?: string;
      description?: string;
      content?: string;
      enabled?: boolean;
      projectId?: string | null;
    },
  ) =>
    req<{ skill: SkillRecord }>(`/api/skills/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteSkill: (id: string, projectId?: string | null) => {
    const q = withProject(new URLSearchParams(), projectId);
    const qs = q.toString();
    return req<{ ok: boolean }>(`/api/skills/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`, {
      method: "DELETE",
    });
  },

  // MCP
  mcpServers: () => req<{ servers: McpServerState[] }>("/api/mcp"),
  createMcpServer: (input: {
    name: string;
    transport: McpTransport;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    scope: McpScope;
    projectId?: string | null;
    enabled?: boolean;
  }) =>
    req<{ server: McpServerState }>("/api/mcp", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateMcpServer: (
    id: string,
    input: {
      name?: string;
      transport?: McpTransport;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      headers?: Record<string, string>;
      scope?: McpScope;
      projectId?: string | null;
      enabled?: boolean;
    },
  ) =>
    req<{ server: McpServerState }>(`/api/mcp/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteMcpServer: (id: string) =>
    req<{ ok: boolean }>(`/api/mcp/${encodeURIComponent(id)}`, { method: "DELETE" }),
  connectMcpServer: (id: string) =>
    req<{ server: McpServerState }>(`/api/mcp/${encodeURIComponent(id)}/connect`, {
      method: "POST",
    }),
  disconnectMcpServer: (id: string) =>
    req<{ server: McpServerState }>(`/api/mcp/${encodeURIComponent(id)}/disconnect`, {
      method: "POST",
    }),
  callMcpTool: (id: string, tool: string, args: Record<string, unknown>) =>
    req<{ result: unknown }>(`/api/mcp/${encodeURIComponent(id)}/call`, {
      method: "POST",
      body: JSON.stringify({ tool, arguments: args }),
    }),

  // Context Preview
  contextPreview: (projectId?: string | null) => {
    const q = withProject(new URLSearchParams(), projectId);
    const qs = q.toString();
    return req<ContextPreviewResponse>(`/api/context-preview${qs ? `?${qs}` : ""}`);
  },

  // Stateful Sessions / Logs / Metrics
  sessions: () => req<{ sessions: SessionSummary[] }>("/api/sessions"),
  session: (id: string) =>
    req<{ session: FullSessionRecord }>(`/api/sessions/${encodeURIComponent(id)}`),
  deleteSession: (id: string) =>
    req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),

  config: () => req<{ config: BridgeConfig; path: string }>("/api/config"),
  saveConfig: (config: BridgeConfig) =>
    req<{ ok: boolean; config: BridgeConfig }>("/api/config", {
      method: "PUT",
      body: JSON.stringify(config),
    }),

  // API Keys
  keys: () => req<{ keys: ApiKeySummary[] }>("/api/keys"),
  createKey: (input: { label?: string; expiresIn?: KeyExpiryOption; expiresAt?: number | null } = {}) =>
    req<{ key: string; record: ApiKeySummary }>("/api/keys", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteKey: (id: string) =>
    req<{ ok: boolean }>(`/api/keys/${encodeURIComponent(id)}`, { method: "DELETE" }),

  logs: (level?: string, limit = 200) => {
    const q = new URLSearchParams({ limit: String(limit) });
    if (level) q.set("level", level);
    return req<{ logs: LogEntry[] }>(`/api/logs?${q.toString()}`);
  },
  metrics: () => req<Record<string, unknown>>("/api/metrics"),

  // Workspace & Agent Tools
  workspace: () => req<{ root: string }>("/api/workspace"),
  setWorkspace: (root: string) =>
    req<{ root: string }>("/api/workspace", {
      method: "PUT",
      body: JSON.stringify({ root }),
    }),
  files: (path = "", depth = 2, projectId?: string | null) => {
    const q = withProject(new URLSearchParams({ path, depth: String(depth) }), projectId);
    return req<{ entries?: FileEntry[]; files?: FileEntry[]; root?: string }>(
      `/api/agent/files?${q.toString()}`,
    );
  },
  readFile: (path: string, projectId?: string | null) => {
    const q = withProject(new URLSearchParams({ path }), projectId);
    return req<{ path: string; content: string; size?: number }>(
      `/api/agent/file?${q.toString()}`,
    );
  },
  writeFile: (path: string, content: string, projectId?: string | null) =>
    req<{ ok: boolean; path: string; bytes?: number; created?: boolean; diffPreview?: string }>(
      "/api/agent/file",
      {
        method: "PUT",
        body: JSON.stringify({
          path,
          content,
          ...(projectId && projectId !== "global" ? { projectId } : {}),
        }),
      },
    ),
  searchFiles: (query: string, path = "", projectId?: string | null) => {
    const q = withProject(new URLSearchParams({ q: query }), projectId);
    if (path) q.set("path", path);
    return req<{ matches?: SearchMatch[] }>(`/api/agent/search?${q.toString()}`);
  },
  agentTools: (projectId?: string | null) => {
    const q = withProject(new URLSearchParams(), projectId);
    const qs = q.toString();
    return req<{ tools: OpenAIToolDef[]; toolMeta?: ToolMeta[] }>(
      `/api/agent/tools${qs ? `?${qs}` : ""}`,
    );
  },
  runAgentTool: (name: string, args: Record<string, unknown>, projectId?: string | null) =>
    req<Record<string, unknown>>("/api/agent/tool", {
      method: "POST",
      body: JSON.stringify({
        name,
        arguments: args,
        ...(projectId && projectId !== "global" ? { projectId } : {}),
      }),
    }),

  asrStatus: (language = "en") =>
    req<{
      engine: "tinyasr";
      available: boolean;
      downloaded: boolean;
      model: string;
      language: string;
      cacheDir: string;
      downloading: boolean;
      error?: string;
    }>(`/api/asr/status?language=${encodeURIComponent(language)}`),
  transcribe: (audioBase64: string, sampleRate = 16000, language = "en") =>
    req<{ ok: boolean; text: string; elapsedMs: number; model: string; language: string }>(
      "/api/transcribe",
      {
        method: "POST",
        body: JSON.stringify({ audioBase64, sampleRate, language }),
      },
    ),

  // Tasks
  tasks: () => req<{ tasks: TaskSummary[] }>("/api/tasks"),
  task: (id: string) =>
    req<{ task?: TaskSummary } & TaskSummary>(`/api/tasks/${encodeURIComponent(id)}`),
  startTask: (
    command: string,
    opts?: { cwd?: string; label?: string; projectId?: string | null },
  ) =>
    req<{ task?: TaskSummary } & TaskSummary>("/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        command,
        ...(opts?.cwd ? { cwd: opts.cwd } : {}),
        ...(opts?.label ? { label: opts.label } : {}),
        ...(opts?.projectId && opts.projectId !== "global" ? { projectId: opts.projectId } : {}),
      }),
    }),
  killTask: (id: string) =>
    req<{ ok: boolean; task?: TaskSummary }>(`/api/tasks/${encodeURIComponent(id)}/kill`, {
      method: "POST",
    }),
  sendTaskInput: (id: string, input: string) =>
    req<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(id)}/input`, {
      method: "POST",
      body: JSON.stringify({ input }),
    }),
};
