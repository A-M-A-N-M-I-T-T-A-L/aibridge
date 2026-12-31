export type PageId =
  | "overview"
  | "chat"
  | "files"
  | "tasks"
  | "memory"
  | "skills"
  | "mcp"
  | "sessions"
  | "settings";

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

export interface TokenImportResult {
  ok: boolean;
  validated: boolean;
  saved: boolean;
  expiresAt?: number;
  reason?: string;
  error?: string;
  chatOk?: boolean;
  chatDetail?: string;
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

export interface ApiKeyRecord {
  id: string;
  key: string;
  label: string;
  createdAt: number;
  expiresAt: number | null;
}

export type KeyExpiryOption = "1h" | "24h" | "7d" | "30d" | "90d" | "1y" | "indefinite";

export interface ApiKeySummary {
  id: string;
  label: string;
  preview: string;
  createdAt: number | null;
  expiresAt: number | null;
  expired: boolean;
  legacy: boolean;
}

export interface BridgeConfig {
  server: {
    host: string;
    port: number;
    apiKeys: string[];
    apiKeyRecords?: ApiKeyRecord[];
  };
  [key: string]: unknown;
}

export type ProviderStatusKind = "ready" | "beta" | "expired" | "anon" | "signin";

export interface ProjectRecord {
  id: string;
  name: string;
  root: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface ChatImageAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  dataUrl: string;
}

export interface ChatFileAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  content: string;
}

export interface ChatMessageTiming {
  streamStartTime: number;
  firstTokenTime?: number;
  totalStreamTime?: number;
  tokenCount?: number;
  tokensPerSecond?: number;
  totalChunks: number;
  toolCallCount: number;
}

export interface ChatMessageRecord {
  id: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: ChatImageAttachment[];
  attachments?: ChatFileAttachment[];
  reasoning?: string;
  routedTo?: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    result?: unknown;
    isError?: boolean;
  }>;
  timing?: ChatMessageTiming;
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

export type McpTransport = "stdio" | "http";
export type McpScope = "global" | "project";
export type McpStatus = "connected" | "disconnected" | "error" | "disabled";

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerState {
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

export interface ContextPreviewResponse {
  project: ProjectRecord | null;
  memories: MemoryRecord[];
  enabledSkills: SkillRecord[];
  mcpTools: ExposedMcpTool[];
}
