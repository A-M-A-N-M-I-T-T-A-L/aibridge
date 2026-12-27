export type PageId = "overview" | "chat" | "files" | "tasks" | "sessions" | "settings";

export type ThemeMode = "light" | "dark" | "system";

export interface ProviderInfo {
  id: string;
  name: string;
  models: string[];
  defaultModel?: string;
  beta: boolean;
  anonymous: boolean;
  capabilities?: Record<string, unknown>;
  loginUrl: string;
  saved: boolean;
  capturedAt?: string;
  hasToken?: boolean;
  origin?: string;
  accountState?: string;
  requests: number;
  errors: number;
}

export interface ActivityEvent {
  type: string;
  at: number;
  providerId?: string;
  requestId?: string;
  data?: Record<string, unknown>;
}

export interface TimelineBucket {
  bucket: string;
  requests: number;
  errors: number;
  avgLatencyMs: number;
  tokens: number;
}

export interface ByProviderMetric {
  provider: string;
  requests: number;
  errors: number;
  tokens: number;
  avgLatencyMs: number;
}

export interface OverviewResponse {
  uptimeMs: number;
  counts: {
    total: number;
    live: number;
    beta: number;
    saved: number;
    valid: number;
    expired: number;
    anonymous: number;
    activeTasks: number;
    sessions: number;
    requests: number;
    errors: number;
  };
  providers: ProviderInfo[];
  recentActivity: ActivityEvent[];
  chart: {
    timeline: TimelineBucket[];
    byProvider: ByProviderMetric[];
  };
  workspaceRoot: string;
  cdpPort: number | null;
}

export interface LoginResult {
  ok: boolean;
  mode?: "cdp" | "anonymous" | "browser";
  cookieCount?: number;
  port?: number;
  error?: string;
  relaunchCommand?: string;
}

export interface SessionSummary {
  id: string;
  provider: string;
  accountId?: string;
  label: string;
  turns: number;
  tokens: number;
  lastUsed: number;
  status: string;
  action?: string;
}

export interface SessionDetail extends SessionSummary {
  turnsList?: Array<{ role: string; content: string; at?: number }>;
  turns: number;
}

export interface FullSessionRecord {
  id: string;
  provider: string;
  accountId?: string;
  label: string;
  turns: Array<{ role: string; content: string; createdAt?: number }>;
  tokenEstimate?: number;
  lastUsed: number;
  status: string;
}

export interface LogEntry {
  time: string;
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  requestId?: string;
  [key: string]: unknown;
}

export interface TaskSummary {
  id: string;
  command: string;
  cwd: string;
  label: string;
  status: "running" | "exited" | "killed" | "error";
  pid?: number;
  exitCode: number | null;
  startedAt: number;
  finishedAt?: number;
  elapsedMs?: number;
  outputBytes?: number;
  output?: string;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "directory";
  size?: number;
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface OpenAIToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface BridgeConfig {
  server: {
    host: string;
    port: number;
    apiKeys: string[];
  };
  [key: string]: unknown;
}

export type ProviderStatusKind = "ready" | "beta" | "expired" | "anon" | "signin";

export interface ToolExecutionRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: "pending-approval" | "running" | "done" | "denied" | "error";
  result?: Record<string, unknown>;
  error?: string;
  taskId?: string;
  createdAt: number;
}
