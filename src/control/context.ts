/** Shared daemon context passed to the control API and the OpenAI layer. */
import type { FastifyInstance } from "fastify";
import type { BridgeConfig } from "../config/schema.js";
import type { EventBus } from "./events.js";
import type { TaskManager } from "./tasks.js";
import type { McpManager } from "./mcp.js";
import type { AuthManager } from "../auth/manager.js";
import type { Router } from "../core/service-interfaces.js";
import type { SessionManager } from "../core/service-interfaces.js";
import type { LogRecord } from "../observability/logger.js";
import type { PipelineServices } from "../core/service-interfaces.js";

export interface OrchestratorRunRecord {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  model: string;
  startedAt: number;
  finishedAt?: number;
  dag: {
    nodes: Array<{ id: string; label: string; provider?: string; status: string; latencyMs?: number }>;
    edges: Array<{ from: string; to: string }>;
  };
  error?: string;
}

export interface RequestHistoryEntry {
  at: number;
  provider: string;
  model: string;
  status: number;
  latencyMs: number;
  ok: boolean;
  tokensEst: number;
  stream: boolean;
}

export const MAX_REQUEST_HISTORY = 500;

export function recordRequestHistory(ctx: Pick<DaemonContext, "requestHistory">, entry: RequestHistoryEntry): void {
  ctx.requestHistory.push(entry);
  if (ctx.requestHistory.length > MAX_REQUEST_HISTORY) {
    ctx.requestHistory.splice(0, ctx.requestHistory.length - MAX_REQUEST_HISTORY);
  }
}

export interface DaemonContext {
  config: BridgeConfig;
  eventBus: EventBus;
  auth: AuthManager;
  router: Router;
  sessions: SessionManager;
  services: PipelineServices;
  runs: Map<string, OrchestratorRunRecord>;
  logs: LogRecord[];
  requestHistory: RequestHistoryEntry[];
  workspaceRoot: string;
  taskManager: TaskManager;
  mcpManager: McpManager;
  sessionToken: string;
  startedAt: number;
  fastify?: FastifyInstance;
  configPath?: string;
}

/** Strip credential material before sending account state to a UI. */
export function publicAccount(account: { accountId: string; providerId: string; state: string; reason?: string; lastChecked: number }): Record<string, unknown> {
  return {
    id: account.accountId,
    provider: account.providerId,
    state: account.state,
    reason: account.reason,
    lastChecked: account.lastChecked,
    hasCredential: true,
  };
}
