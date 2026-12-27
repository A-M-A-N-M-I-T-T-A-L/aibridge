import type {
  BridgeConfig,
  FileEntry,
  FullSessionRecord,
  LogEntry,
  LoginResult,
  OpenAIToolDef,
  OverviewResponse,
  ProviderInfo,
  SearchMatch,
  SessionSummary,
  TaskSummary,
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
    const msg =
      (data as { error?: string | { message?: string } })?.error &&
      typeof (data as { error?: unknown }).error === "string"
        ? ((data as { error: string }).error)
        : (data as { error?: { message?: string } })?.error?.message ??
          `HTTP ${res.status}`;
    throw new ApiError(msg, res.status, data);
  }
  return data as T;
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
      return { ok: false, error: data.error ?? `HTTP ${res.status}`, relaunchCommand: data.relaunchCommand };
    }
    return data;
  },
  deleteProviderSession: (id: string) =>
    req<{ ok: boolean }>(`/api/providers/${encodeURIComponent(id)}/session`, {
      method: "DELETE",
    }),

  sessions: () => req<{ sessions: SessionSummary[] }>("/api/sessions"),
  session: (id: string) => req<{ session: FullSessionRecord }>(`/api/sessions/${encodeURIComponent(id)}`),
  deleteSession: (id: string) =>
    req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),

  config: () => req<{ config: BridgeConfig; path: string }>("/api/config"),
  saveConfig: (config: BridgeConfig) =>
    req<{ ok: boolean; config: BridgeConfig }>("/api/config", {
      method: "PUT",
      body: JSON.stringify(config),
    }),
  createKey: () => req<{ key: string }>("/api/keys", { method: "POST" }),
  logs: (level?: string, limit = 200) => {
    const q = new URLSearchParams({ limit: String(limit) });
    if (level) q.set("level", level);
    return req<{ logs: LogEntry[] }>(`/api/logs?${q.toString()}`);
  },
  metrics: () => req<Record<string, unknown>>("/api/metrics"),

  workspace: () => req<{ root: string }>("/api/workspace"),
  setWorkspace: (root: string) =>
    req<{ root: string }>("/api/workspace", {
      method: "PUT",
      body: JSON.stringify({ root }),
    }),
  files: (path = "", depth = 2) => {
    const q = new URLSearchParams({ path, depth: String(depth) });
    return req<{ entries?: FileEntry[]; files?: FileEntry[]; root?: string }>(
      `/api/agent/files?${q.toString()}`,
    );
  },
  readFile: (path: string) =>
    req<{ path: string; content: string; size?: number }>(
      `/api/agent/file?path=${encodeURIComponent(path)}`,
    ),
  writeFile: (path: string, content: string) =>
    req<{ ok: boolean; path: string; bytes?: number; created?: boolean; diffPreview?: string }>(
      "/api/agent/file",
      {
        method: "PUT",
        body: JSON.stringify({ path, content }),
      },
    ),
  searchFiles: (query: string, path = "") => {
    const q = new URLSearchParams({ q: query });
    if (path) q.set("path", path);
    return req<{ matches?: SearchMatch[] }>(`/api/agent/search?${q.toString()}`);
  },
  agentTools: () => req<{ tools: OpenAIToolDef[] }>("/api/agent/tools"),
  runAgentTool: (name: string, args: Record<string, unknown>) =>
    req<Record<string, unknown>>("/api/agent/tool", {
      method: "POST",
      body: JSON.stringify({ name, arguments: args }),
    }),

  tasks: () => req<{ tasks: TaskSummary[] }>("/api/tasks"),
  task: (id: string) => req<{ task?: TaskSummary } & TaskSummary>(`/api/tasks/${encodeURIComponent(id)}`),
  startTask: (command: string, opts?: { cwd?: string; label?: string }) =>
    req<{ task?: TaskSummary } & TaskSummary>("/api/tasks", {
      method: "POST",
      body: JSON.stringify({ command, ...opts }),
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
