/**
 * Control plane REST + WebSocket API (§14.2). Both the TUI and the web
 * dashboard are thin clients over these routes.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebSocketServer, type WebSocket } from "ws";
import { providers, getProvider, listProviders } from "../core/registry.js";
import { capabilitiesFor, authToCredential } from "../providers/adapter-bridge.js";
import { loadSession, removeSession, saveSession, listSessions, sessionOverview, type StoreRecord } from "../core/session-store.js";
import { getSessionState, mutateState, removeSessionsForProvider } from "../sessions/store.js";
import { getBlob, listBlobs, readBlobBytes } from "../media/blob-store.js";
import { metrics } from "../observability/metrics.js";
import {
  parseConfig,
  saveConfig,
  configFile,
  normalizeConfigInput,
  createApiKeyRecord,
  listApiKeySummaries,
  deleteApiKey,
  type KeyExpiryOption,
} from "../config/index.js";
import { interactiveLogin } from "../core/login.js";
import { parseCookieString } from "../core/cookies.js";
import { findCdpPort, relaunchCommand } from "../core/chrome-cookies.js";
import { captureFromRunningBrowser } from "../core/browser-capture.js";
import { setCopilotPromptSink } from "../providers/copilot.js";
import { parseQwenCredentialToken } from "../providers/qwen.js";
import { BridgeError, mapToBridgeError } from "../observability/errors.js";
import { publicAccount, type DaemonContext } from "./context.js";
import { DASHBOARD_HTML } from "./dashboard.js";
import {
  AgentToolError,
  buildAgentToolCatalog,
  executeAgentTool,
  listWorkspaceFiles,
  readWorkspaceFile,
  resolveSafePath,
  searchWorkspaceFiles,
  writeWorkspaceFile,
} from "./agent-tools.js";
import { TinyAsrService } from "./asr.js";
import {
  createChat,
  createProject,
  deleteChat,
  deleteProject,
  getChat,
  listChats,
  listProjects,
  resolveProjectScope,
  updateChat,
  updateProject,
} from "./projects.js";
import {
  createMemory,
  deleteMemory,
  getEffectiveMemories,
  listMemories,
  updateMemory,
} from "./memory.js";
import {
  createSkill,
  deleteSkill,
  getSkill,
  listEnabledSkills,
  listSkills,
  updateSkill,
} from "./skills.js";

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return true;
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 && trimmed.slice(0, end + 1) === "[::1]";
  }
  if (trimmed === "::1") return true;
  const h = trimmed.split(":")[0]!;
  return h === "localhost" || h === "127.0.0.1";
}

/** Control API: per-session token + loopback host check (defends DNS rebinding). */
function guard(ctx: DaemonContext) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!isLoopbackHost(req.hostname)) {
      reply.code(403).send({ error: "control API is loopback-only" });
      return;
    }
    const token = (req.headers["x-aibridge-token"] as string | undefined) ?? (req.query as { token?: string })?.token;
    if (token !== ctx.sessionToken) {
      reply.code(401).send({ error: "invalid control token" });
    }
  };
}

function errorBody(reply: FastifyReply, err: unknown): FastifyReply {
  const e = mapToBridgeError(err);
  return reply.code(e.status).send(e.toOpenAI());
}

const VALID_KEY_EXPIRIES = new Set<KeyExpiryOption>(["1h", "24h", "7d", "30d", "90d", "1y", "indefinite"]);

function agentErrorBody(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AgentToolError) {
    return reply.code(err.status).send({ error: err.message });
  }
  return errorBody(reply, err);
}

const MIME_TYPES: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
  ".html": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function findUiDistDir(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "ui"),
    path.resolve(here, "..", "ui"),
    path.resolve(here, "..", "..", "dist", "ui"),
    path.resolve(process.cwd(), "dist", "ui"),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, "index.html"))) return dir;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function injectUiBootstrap(html: string, token: string): string {
  const script = `<script>window.__AIBRIDGE_TOKEN__=${JSON.stringify(token).replace(/</g, "\\u003c")};window.__AIBRIDGE_API__="";</script>`;
  return html.includes("</head>") ? html.replace("</head>", `${script}</head>`) : `${script}${html}`;
}

function escapesDir(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

const STATE_PRIORITY: Record<string, number> = {
  ACTIVE: 7,
  REFRESHING: 6,
  CAPTURING: 5,
  CHALLENGED: 4,
  DEGRADED: 3,
  EXPIRED: 2,
  DISABLED: 1,
};

async function buildProviderRows(ctx: DaemonContext) {
  let overview: StoreRecord[] = [];
  try {
    overview = await sessionOverview();
  } catch {
    overview = [];
  }
  const savedMap = new Map(overview.map((rec) => [rec.provider, rec]));

  const bestAccount = new Map<string, { state: string }>();
  for (const acc of ctx.auth.list()) {
    const cur = bestAccount.get(acc.providerId);
    if (!cur || (STATE_PRIORITY[acc.state] ?? 0) > (STATE_PRIORITY[cur.state] ?? 0)) {
      bestAccount.set(acc.providerId, { state: acc.state });
    }
  }

  const reqCounts = new Map<string, { requests: number; errors: number }>();
  for (const entry of ctx.requestHistory) {
    const cur = reqCounts.get(entry.provider) ?? { requests: 0, errors: 0 };
    cur.requests += 1;
    if (!entry.ok) cur.errors += 1;
    reqCounts.set(entry.provider, cur);
  }

  return listProviders().map((p) => {
    const ov = savedMap.get(p.id);
    const saved = Boolean(ov);
    const acct = bestAccount.get(p.id);
    const counts = reqCounts.get(p.id) ?? { requests: 0, errors: 0 };
    const accountState = acct?.state ?? (p.anonymous ? "ANONYMOUS" : saved ? "SAVED" : "UNCONFIGURED");
    return {
      id: p.id,
      name: p.name,
      models: p.models,
      defaultModel: p.defaultModel,
      beta: Boolean(p.beta),
      anonymous: Boolean(p.anonymous),
      capabilities: capabilitiesFor(p.id),
      loginUrl: p.loginUrl,
      saved,
      capturedAt: ov?.capturedAt ?? null,
      hasToken: Boolean(ov?.hasToken),
      origin: ov?.origin ?? "",
      accountState,
      requests: counts.requests,
      errors: counts.errors,
    };
  });
}

function buildCharts(ctx: DaemonContext) {
  const byBucket = new Map<string, { bucket: string; ts: number; requests: number; errors: number; latencySum: number; tokens: number }>();
  const byProv = new Map<string, { provider: string; requests: number; errors: number; latencySum: number; tokens: number }>();

  for (const entry of ctx.requestHistory) {
    const minuteTs = Math.floor(entry.at / 60_000) * 60_000;
    const d = new Date(minuteTs);
    const bucket = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const b = byBucket.get(bucket) ?? { bucket, ts: minuteTs, requests: 0, errors: 0, latencySum: 0, tokens: 0 };
    b.requests += 1;
    if (!entry.ok) b.errors += 1;
    b.latencySum += entry.latencyMs;
    b.tokens += entry.tokensEst;
    byBucket.set(bucket, b);

    const p = byProv.get(entry.provider) ?? { provider: entry.provider, requests: 0, errors: 0, latencySum: 0, tokens: 0 };
    p.requests += 1;
    if (!entry.ok) p.errors += 1;
    p.latencySum += entry.latencyMs;
    p.tokens += entry.tokensEst;
    byProv.set(entry.provider, p);
  }

  const timeline = [...byBucket.values()]
    .sort((a, b) => a.ts - b.ts)
    .slice(-24)
    .map((b) => ({
      bucket: b.bucket,
      requests: b.requests,
      errors: b.errors,
      avgLatencyMs: b.requests ? Math.round(b.latencySum / b.requests) : 0,
      tokens: b.tokens,
    }));

  const byProvider = [...byProv.values()]
    .sort((a, b) => b.requests - a.requests)
    .map((p) => ({
      provider: p.provider,
      requests: p.requests,
      errors: p.errors,
      tokens: p.tokens,
      avgLatencyMs: p.requests ? Math.round(p.latencySum / p.requests) : 0,
    }));

  return { timeline, byProvider };
}

let cachedCdp: { checkedAt: number; port: number | null } | null = null;
async function probeCdpPortCached(): Promise<number | null> {
  if (cachedCdp && Date.now() - cachedCdp.checkedAt < 10_000) return cachedCdp.port;
  const port = (await findCdpPort().catch(() => undefined)) ?? null;
  cachedCdp = { checkedAt: Date.now(), port };
  return port;
}

export interface ControlApiHandle {
  close(): void;
  clients: number;
}

/** Register all /api/*, /files/:id, /ui and the /events WebSocket. */
export function registerControlApi(
  fastify: FastifyInstance,
  ctx: DaemonContext,
  opts: { noUi?: boolean } = {},
): ControlApiHandle {
  const check = guard(ctx);
  const onEvent = (event: Parameters<DaemonContext["eventBus"]["publish"]>[0]) => ctx.eventBus.publish(event);

  if (!opts.noUi) {
    const serveIndex = async (_req: FastifyRequest, reply: FastifyReply) => {
      const uiDir = findUiDistDir();
      if (uiDir) {
        try {
          const html = await fsp.readFile(path.join(uiDir, "index.html"), "utf8");
          reply.header("cache-control", "no-store");
          reply.type("text/html; charset=utf-8");
          return injectUiBootstrap(html, ctx.sessionToken);
        } catch {
          /* fall back to legacy dashboard HTML */
        }
      }
      reply.type("text/html; charset=utf-8");
      return DASHBOARD_HTML(ctx.sessionToken);
    };

    fastify.get("/ui", serveIndex);
    fastify.get("/ui/", serveIndex);
    fastify.get("/ui/*", async (req, reply) => {
      const uiDir = findUiDistDir();
      if (!uiDir) return reply.code(404).send({ error: "UI bundle not built" });

      const rawWildcard = (req.params as { "*": string })["*"] ?? "";
      let relPath: string;
      try {
        relPath = decodeURIComponent(rawWildcard);
      } catch {
        return reply.code(400).send({ error: "invalid path" });
      }
      if (relPath.includes("\0") || relPath.startsWith("/") || relPath.startsWith("\\")) {
        return reply.code(403).send({ error: "forbidden path" });
      }

      const absRoot = path.resolve(uiDir);
      const absTarget = path.resolve(absRoot, relPath || "index.html");
      if (escapesDir(absRoot, absTarget)) {
        return reply.code(403).send({ error: "forbidden path" });
      }

      let stat: fs.Stats | null = null;
      try {
        stat = await fsp.stat(absTarget);
      } catch {
        stat = null;
      }

      if (stat?.isFile()) {
        try {
          const realRoot = fs.realpathSync(absRoot);
          const realTarget = fs.realpathSync(absTarget);
          if (escapesDir(realRoot, realTarget)) {
            return reply.code(403).send({ error: "forbidden path" });
          }
          const ext = path.extname(realTarget).toLowerCase();
          const mime = MIME_TYPES[ext] ?? "application/octet-stream";
          reply.type(mime);
          if (ext === ".html" && path.basename(realTarget).toLowerCase() === "index.html") {
            const html = await fsp.readFile(realTarget, "utf8");
            reply.header("cache-control", "no-store");
            return injectUiBootstrap(html, ctx.sessionToken);
          }
          return reply.send(await fsp.readFile(realTarget));
        } catch {
          return reply.code(404).send({ error: "not found" });
        }
      }

      // SPA fallback for extensionless client-side routes.
      if (!path.extname(relPath)) {
        try {
          const html = await fsp.readFile(path.join(absRoot, "index.html"), "utf8");
          reply.header("cache-control", "no-store");
          reply.type("text/html; charset=utf-8");
          return injectUiBootstrap(html, ctx.sessionToken);
        } catch {
          return reply.code(404).send({ error: "not found" });
        }
      }

      return reply.code(404).send({ error: "not found" });
    });
  }

  fastify.get("/api/session-token", { onRequest: check }, async () => ({ token: ctx.sessionToken }));

  // ── overview ─────────────────────────────────────────────────────────────
  fastify.get("/api/overview", { onRequest: check }, async () => {
    const [providerRows, sessionState, cdpPort] = await Promise.all([
      buildProviderRows(ctx),
      getSessionState(),
      probeCdpPortCached(),
    ]);
    const activeTasks = ctx.taskManager.list().filter((t) => t.status === "running").length;
    const requests = ctx.requestHistory.length;
    const errors = ctx.requestHistory.filter((r) => !r.ok).length;
    return {
      uptimeMs: Date.now() - ctx.startedAt,
      counts: {
        total: providerRows.length,
        live: providerRows.filter((p) => !p.beta).length,
        beta: providerRows.filter((p) => p.beta).length,
        saved: providerRows.filter((p) => p.saved).length,
        valid: providerRows.filter((p) => p.accountState === "ACTIVE").length,
        expired: providerRows.filter(
          (p) => p.accountState === "EXPIRED" || p.accountState === "CHALLENGED" || p.accountState === "DEGRADED",
        ).length,
        anonymous: providerRows.filter((p) => p.anonymous).length,
        activeTasks,
        sessions: Object.keys(sessionState.sessions).length,
        requests,
        errors,
      },
      providers: providerRows,
      recentActivity: ctx.eventBus.recent(25),
      chart: buildCharts(ctx),
      workspaceRoot: ctx.workspaceRoot,
      cdpPort,
    };
  });

  // ── providers ────────────────────────────────────────────────────────────
  fastify.get("/api/providers", { onRequest: check }, async () => ({
    providers: await buildProviderRows(ctx),
  }));
  fastify.get("/api/providers/:id/models", { onRequest: check }, async (req, reply) => {
    const p = getProvider((req.params as { id: string }).id);
    if (!p) return errorBody(reply, new BridgeError("UNKNOWN_MODEL", "unknown provider"));
    return { models: p.models.map((id) => ({ id: `${p.id}/${id}`, name: id })) };
  });
  fastify.post("/api/providers/:id/test", { onRequest: check }, async (req, reply) => {
    const p = getProvider((req.params as { id: string }).id);
    if (!p) return errorBody(reply, new BridgeError("UNKNOWN_MODEL", "unknown provider"));
    const auth = await loadSession(p.id);
    if (!auth) return reply.code(401).send({ ok: false, reason: "no session" });
    const acct = ctx.auth.get(`${p.id}:default`);
    try {
      await p.validate(auth);
      if (acct) {
        acct.state = "ACTIVE";
        acct.reason = undefined;
        acct.lastChecked = Date.now();
      }
      return { ok: true };
    } catch (err) {
      const reason = (err as Error).message;
      if (acct) {
        acct.state = "EXPIRED";
        acct.reason = reason;
        acct.lastChecked = Date.now();
      }
      return { ok: false, reason };
    }
  });
  fastify.post("/api/providers/:id/login", { onRequest: check }, async (req, reply) => {
    const p = getProvider((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ ok: false, error: "unknown provider" });

    if (p.anonymous && p.captureNoBrowser) {
      try {
        const auth = await p.captureNoBrowser();
        await saveSession(auth);
        await ctx.auth.register(authToCredential(auth, `${p.id}:default`), false);
        onEvent({ type: "log", at: Date.now(), providerId: p.id, data: { level: "info", message: "anonymous session ready" } });
        return { ok: true, mode: "anonymous", cookieCount: Object.keys(auth.cookies).length, port: null };
      } catch (err) {
        return reply.code(500).send({ ok: false, error: (err as Error).message });
      }
    }

    const port = await findCdpPort().catch(() => undefined);
    if (!port) {
      cachedCdp = { checkedAt: Date.now(), port: null };
      return reply.code(409).send({
        ok: false,
        error: "No running Chrome/Brave/Edge with remote debugging found on ports 9222–9224.",
        relaunchCommand: relaunchCommand(9222),
      });
    }
    cachedCdp = { checkedAt: Date.now(), port };

    try {
      const res = await captureFromRunningBrowser(p, port);
      await saveSession(res.auth);
      await ctx.auth.register(authToCredential(res.auth, `${p.id}:default`), false);
      onEvent({ type: "log", at: Date.now(), providerId: p.id, data: { level: "info", message: `captured session via CDP (${res.cookieCount} cookies)` } });
      return { ok: true, mode: "cdp", cookieCount: res.cookieCount, port };
    } catch (err) {
      return reply.code(409).send({
        ok: false,
        error: (err as Error).message,
        relaunchCommand: relaunchCommand(port),
      });
    }
  });
  fastify.delete("/api/providers/:id/session", { onRequest: check }, async (req, reply) => {
    const p = getProvider((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ ok: false, error: "unknown provider" });
    await removeSession(p.id);
    const matching = ctx.auth.list().filter((a) => a.providerId === p.id);
    for (const acc of matching) await ctx.auth.remove(acc.accountId);
    onEvent({ type: "log", at: Date.now(), providerId: p.id, data: { level: "info", message: "session removed" } });
    return { ok: true, removedAccounts: matching.length };
  });
  fastify.post("/api/providers/:id/token", { onRequest: check }, async (req, reply) => {
    const p = getProvider((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ ok: false, error: "unknown provider" });
    const body = (req.body ?? {}) as {
      token?: unknown;
      cookie?: unknown;
      save?: unknown;
      testChat?: unknown;
    };
    const rawToken = typeof body.token === "string" ? body.token.trim().replace(/^Bearer\s+/i, "").trim() : "";
    const rawCookie = typeof body.cookie === "string" ? body.cookie.trim() : "";
    const shouldSave = body.save !== false;
    const shouldTestChat = body.testChat === true;

    if (!rawToken && !rawCookie) {
      return reply.code(400).send({ ok: false, error: "Paste a Bearer token (or Cookie header)." });
    }

    const existing = await loadSession(p.id).catch(() => null);
    const mergedCookies: Record<string, string> = {
      ...(existing?.cookies ?? {}),
      ...(rawCookie ? parseCookieString(rawCookie) : {}),
    };

    let token = rawToken || existing?.token || undefined;
    let expiresAt: number | null = null;
    if (p.id === "qwen" && rawToken) {
      const parsed = parseQwenCredentialToken(rawToken);
      if (parsed.accessToken) {
        token = parsed.accessToken;
        mergedCookies["token"] = parsed.accessToken;
      }
      if (parsed.refreshToken) {
        mergedCookies["refresh_token"] = parsed.refreshToken;
      }
    } else if (rawToken && p.id !== "qwen" && !mergedCookies["token"]) {
      token = rawToken;
    }

    // Best-effort JWT exp extraction (never throws, never logs secret)
    if (token && token.split(".").length === 3) {
      try {
        const part = token.split(".")[1]!;
        const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as { exp?: unknown };
        if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
          expiresAt = payload.exp * 1000;
        }
      } catch {
        /* non-standard JWT payload */
      }
    }

    const origin = p.loginUrl ? new URL(p.loginUrl).origin : "";
    const auth = {
      provider: p.id,
      origin,
      cookies: mergedCookies,
      ...(token ? { token } : {}),
      ...(existing?.headers ? { headers: existing.headers } : {}),
      ...(existing?.meta ? { meta: existing.meta } : {}),
      capturedAt: new Date().toISOString(),
    };

    let validated = false;
    let reason: string | undefined;
    try {
      await p.validate(auth);
      validated = true;
    } catch (err) {
      reason = (err as Error).message;
    }

    if (shouldSave) {
      await saveSession(auth);
      await ctx.auth.register(authToCredential(auth, `${p.id}:default`), false);
      const acct = ctx.auth.get(`${p.id}:default`);
      if (acct) {
        acct.state = validated ? "ACTIVE" : "EXPIRED";
        acct.reason = reason;
        acct.lastChecked = Date.now();
      }
      onEvent({
        type: "log",
        at: Date.now(),
        providerId: p.id,
        data: { level: validated ? "info" : "warn", message: validated ? "token saved & verified" : "token saved (validation failed)" },
      });
    }

    let chatOk: boolean | undefined;
    let chatDetail: string | undefined;
    if (shouldTestChat && validated) {
      try {
        let replyText = "";
        for await (const chunk of p.chat(
          auth,
          [{ role: "user", content: "Reply with just: PONG" }],
          { model: p.defaultModel, signal: AbortSignal.timeout(20_000) },
        )) {
          if (chunk.content) replyText += chunk.content;
          if (replyText.length > 200) break;
        }
        chatOk = replyText.trim().length > 0;
        chatDetail = chatOk ? replyText.trim().slice(0, 200) : "Empty reply from upstream.";
      } catch (err) {
        chatOk = false;
        chatDetail = (err as Error).message;
      }
    }

    return {
      ok: validated,
      validated,
      saved: shouldSave,
      ...(expiresAt ? { expiresAt } : {}),
      ...(reason ? { reason } : {}),
      ...(chatOk !== undefined ? { chatOk } : {}),
      ...(chatDetail !== undefined ? { chatDetail } : {}),
    };
  });

  // ── accounts ─────────────────────────────────────────────────────────────
  fastify.get("/api/accounts", { onRequest: check }, async () => ({
    accounts: ctx.auth.list().map(publicAccount),
    router: ctx.router.status?.(),
  }));
  fastify.post("/api/accounts", { onRequest: check }, async (req, reply) => {
    try {
      const body = req.body as { providerId?: string; accountId?: string; cookies?: Record<string, string>; headers?: Record<string, string>; origin?: string } | undefined;
      if (!body || typeof body.providerId !== "string" || !body.providerId.trim()) {
        return reply.code(400).send({ error: "providerId required" });
      }
      const provider = getProvider(body.providerId);
      if (!provider) return reply.code(404).send({ error: "unknown provider" });
      const accountId = body.accountId ?? `${body.providerId}:${Date.now().toString(36)}`;
      const hasCreds = Object.keys(body.cookies ?? {}).length > 0 || Object.keys(body.headers ?? {}).length > 0;
      const auth =
        !hasCreds && provider.captureNoBrowser
          ? await provider.captureNoBrowser()
          : {
              provider: body.providerId,
              origin:
                body.origin ??
                (provider.loginUrl ? new URL(provider.loginUrl).origin : ""),
              cookies: body.cookies ?? {},
              headers: body.headers,
              capturedAt: new Date().toISOString(),
            };
      const cred = authToCredential(auth, accountId);
      const state = await ctx.auth.register(cred);
      return publicAccount(state);
    } catch (err) { return errorBody(reply, err); }
  });
  fastify.delete("/api/accounts/:id", { onRequest: check }, async (req) => {
    const id = (req.params as { id: string }).id;
    await ctx.auth.remove(id);
    return { ok: true };
  });
  fastify.patch("/api/accounts/:id", { onRequest: check }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = req.body as { enabled?: boolean; priority?: number };
    const state = ctx.auth.get(id);
    if (!state) return reply.code(404).send({ error: "unknown account" });
    if (body.enabled === false) ctx.auth.disable(id);
    if (body.enabled === true) ctx.auth.enable(id);
    if (typeof body.priority === "number") (state as { priority?: number }).priority = body.priority;
    return publicAccount(state);
  });
  fastify.post("/api/accounts/:id/login", { onRequest: check }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const state = ctx.auth.get(id) ?? ctx.auth.list().find((a) => a.accountId === id);
    const provider = getProvider(state?.providerId ?? id);
    if (!provider) return reply.code(404).send({ error: "unknown provider" });
    if (provider.anonymous && provider.captureNoBrowser) {
      try {
        const auth = await provider.captureNoBrowser();
        await saveSession(auth);
        await ctx.auth.register(authToCredential(auth, `${provider.id}:default`), false);
        return { ok: true, mode: "anonymous" };
      } catch (err) {
        return errorBody(reply, err);
      }
    }
    if (!process.stdout.isTTY) {
      return reply.code(501).send({ error: "interactive login needs a TTY — use `aibridge login <provider>` or --from-chrome" });
    }
    const lines: string[] = [];
    setCopilotPromptSink((line) => lines.push(line));
    try {
      const auth = await interactiveLogin(provider, { onStep: (m) => lines.push(m) });
      await saveSession(auth);
      await ctx.auth.register(authToCredential(auth, `${provider.id}:default`), false);
      return { ok: true, mode: "browser", lines: lines.slice(-20) };
    } finally {
      setCopilotPromptSink(null);
    }
  });
  fastify.post("/api/accounts/:id/reauth", { onRequest: check }, async (req) => {
    const id = (req.params as { id: string }).id;
    const ok = await ctx.auth.markExpired(id, "user requested re-auth");
    return { ok, state: ctx.auth.get(id)?.state ?? "UNKNOWN" };
  });

  // ── projects & persistent chats ──────────────────────────────────────────
  fastify.get("/api/projects", { onRequest: check }, async () => ({
    projects: await listProjects(),
    activeWorkspaceRoot: ctx.workspaceRoot,
  }));
  fastify.post("/api/projects", { onRequest: check }, async (req, reply) => {
    try {
      const body = (req.body ?? {}) as { name?: unknown; root?: unknown };
      return { project: await createProject(body) };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.put("/api/projects/:id", { onRequest: check }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const body = (req.body ?? {}) as { name?: unknown; root?: unknown };
      const project = await updateProject(id, body);
      if (!project) return reply.code(404).send({ error: "unknown project" });
      return { project };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.delete("/api/projects/:id", { onRequest: check }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const removed = await deleteProject(id);
    if (!removed) return reply.code(404).send({ error: "unknown project" });
    return { ok: true };
  });

  fastify.get("/api/chats", { onRequest: check }, async (req) => {
    const q = req.query as { projectId?: string };
    return { chats: await listChats(q.projectId) };
  });
  fastify.post("/api/chats", { onRequest: check }, async (req, reply) => {
    try {
      const body = (req.body ?? {}) as {
        title?: unknown;
        projectId?: unknown;
        model?: unknown;
        reasoningEffort?: unknown;
      };
      return { chat: await createChat(body) };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.get("/api/chats/:id", { onRequest: check }, async (req, reply) => {
    const chat = await getChat((req.params as { id: string }).id);
    if (!chat) return reply.code(404).send({ error: "unknown chat" });
    return { chat };
  });
  fastify.put("/api/chats/:id", { onRequest: check }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const body = (req.body ?? {}) as {
        title?: unknown;
        projectId?: unknown;
        model?: unknown;
        reasoningEffort?: unknown;
        messages?: unknown;
      };
      const chat = await updateChat(id, body);
      if (!chat) return reply.code(404).send({ error: "unknown chat" });
      return { chat };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.delete("/api/chats/:id", { onRequest: check }, async (req, reply) => {
    const removed = await deleteChat((req.params as { id: string }).id);
    if (!removed) return reply.code(404).send({ error: "unknown chat" });
    return { ok: true };
  });

  // ── memory ───────────────────────────────────────────────────────────────
  fastify.get("/api/memory", { onRequest: check }, async (req) => {
    const q = req.query as { scope?: string; projectId?: string; q?: string; includeGlobal?: string };
    return {
      memories: await listMemories({
        scope: q.scope,
        projectId: q.projectId,
        q: q.q,
        includeGlobal: q.includeGlobal === "true" || q.includeGlobal === "1",
      }),
    };
  });
  fastify.post("/api/memory", { onRequest: check }, async (req, reply) => {
    try {
      const body = (req.body ?? {}) as {
        scope?: unknown;
        projectId?: unknown;
        title?: unknown;
        content?: unknown;
        tags?: unknown;
      };
      return { memory: await createMemory(body) };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.put("/api/memory/:id", { onRequest: check }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const body = (req.body ?? {}) as {
        title?: unknown;
        content?: unknown;
        tags?: unknown;
        scope?: unknown;
        projectId?: unknown;
      };
      const memory = await updateMemory(id, body);
      if (!memory) return reply.code(404).send({ error: "unknown memory" });
      return { memory };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.delete("/api/memory/:id", { onRequest: check }, async (req, reply) => {
    const removed = await deleteMemory((req.params as { id: string }).id);
    if (!removed) return reply.code(404).send({ error: "unknown memory" });
    return { ok: true };
  });

  // ── skills ───────────────────────────────────────────────────────────────
  fastify.get("/api/skills", { onRequest: check }, async (req, reply) => {
    try {
      const q = req.query as { projectId?: string };
      const { project } = await resolveProjectScope(q.projectId, ctx.workspaceRoot);
      const skills = await listSkills({
        projectId: project?.id ?? null,
        projectRoot: project?.root ?? null,
        includeBody: false,
      });
      return { skills };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.get("/api/skills/:id", { onRequest: check }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const q = req.query as { projectId?: string };
      const { project } = await resolveProjectScope(q.projectId, ctx.workspaceRoot);
      const skill = await getSkill(id, {
        projectId: project?.id ?? null,
        projectRoot: project?.root ?? null,
      });
      if (!skill) return reply.code(404).send({ error: "unknown skill" });
      return { skill };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.post("/api/skills", { onRequest: check }, async (req, reply) => {
    try {
      const body = (req.body ?? {}) as {
        slug?: unknown;
        name?: unknown;
        description?: unknown;
        content?: unknown;
        scope?: unknown;
        projectId?: string;
      };
      const isProject = String(body.scope ?? "global").toLowerCase() === "project";
      const { project } = isProject
        ? await resolveProjectScope(body.projectId, ctx.workspaceRoot)
        : { project: null };
      if (isProject && !project) {
        return reply.code(400).send({ error: "projectId is required for project-scoped skill" });
      }
      const skill = await createSkill({
        ...body,
        projectId: project?.id ?? null,
        projectRoot: project?.root ?? null,
      });
      return { skill };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.put("/api/skills/:id", { onRequest: check }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const body = (req.body ?? {}) as {
        name?: unknown;
        description?: unknown;
        content?: unknown;
        enabled?: unknown;
        projectId?: string;
      };
      const { project } = await resolveProjectScope(body.projectId, ctx.workspaceRoot);
      const skill = await updateSkill(id, {
        ...body,
        projectId: project?.id ?? null,
        projectRoot: project?.root ?? null,
      });
      if (!skill) return reply.code(404).send({ error: "unknown skill" });
      return { skill };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.delete("/api/skills/:id", { onRequest: check }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const q = req.query as { projectId?: string };
      const { project } = await resolveProjectScope(q.projectId, ctx.workspaceRoot);
      const removed = await deleteSkill(id, {
        projectId: project?.id ?? null,
        projectRoot: project?.root ?? null,
      });
      if (!removed) return reply.code(404).send({ error: "unknown skill" });
      return { ok: true };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });

  // ── MCP servers ──────────────────────────────────────────────────────────
  fastify.get("/api/mcp", { onRequest: check }, async () => ({
    servers: ctx.mcpManager.list(),
  }));
  fastify.post("/api/mcp", { onRequest: check }, async (req, reply) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const server = await ctx.mcpManager.add(body);
      return { server };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.put("/api/mcp/:id", { onRequest: check }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const server = await ctx.mcpManager.update(id, body);
      if (!server) return reply.code(404).send({ error: "unknown MCP server" });
      return { server };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.delete("/api/mcp/:id", { onRequest: check }, async (req, reply) => {
    const removed = await ctx.mcpManager.remove((req.params as { id: string }).id);
    if (!removed) return reply.code(404).send({ error: "unknown MCP server" });
    return { ok: true };
  });
  fastify.post("/api/mcp/:id/connect", { onRequest: check }, async (req, reply) => {
    try {
      const server = await ctx.mcpManager.connect((req.params as { id: string }).id);
      return { server };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.post("/api/mcp/:id/disconnect", { onRequest: check }, async (req, reply) => {
    const server = await ctx.mcpManager.disconnect((req.params as { id: string }).id);
    if (!server) return reply.code(404).send({ error: "unknown MCP server" });
    return { server };
  });
  fastify.post("/api/mcp/:id/call", { onRequest: check }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const body = (req.body ?? {}) as { tool?: unknown; arguments?: unknown };
      const tool = typeof body.tool === "string" ? body.tool.trim() : "";
      if (!tool) return reply.code(400).send({ error: "tool name is required" });
      const args = body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
        ? (body.arguments as Record<string, unknown>)
        : {};
      const result = await ctx.mcpManager.callTool(id, tool, args);
      return { result };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });

  // ── context preview (memories + enabled skills + connected MCP tools) ────
  fastify.get("/api/context-preview", { onRequest: check }, async (req, reply) => {
    try {
      const q = req.query as { projectId?: string };
      const { project } = await resolveProjectScope(q.projectId, ctx.workspaceRoot);
      const pid = project?.id ?? null;
      const [memories, enabledSkills] = await Promise.all([
        getEffectiveMemories(pid),
        listEnabledSkills({ projectId: pid, projectRoot: project?.root ?? null }),
      ]);
      const mcpTools = ctx.mcpManager.listExposedTools(pid);
      return { project, memories, enabledSkills, mcpTools };
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });

  // ── workspace & agent PC file tools ──────────────────────────────────────
  fastify.get("/api/workspace", { onRequest: check }, async () => ({ root: ctx.workspaceRoot }));
  fastify.put("/api/workspace", { onRequest: check }, async (req, reply) => {
    const body = req.body as { root?: unknown } | undefined;
    if (!body || typeof body.root !== "string" || !body.root.trim()) {
      return reply.code(400).send({ error: "root directory path is required" });
    }
    const resolved = path.resolve(body.root.trim());
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(resolved);
    } catch {
      return reply.code(404).send({ error: `directory '${resolved}' does not exist` });
    }
    if (!stat.isDirectory()) {
      return reply.code(400).send({ error: `'${resolved}' is not a directory` });
    }
    ctx.workspaceRoot = resolved;
    return { root: ctx.workspaceRoot };
  });

  fastify.get("/api/agent/files", { onRequest: check }, async (req, reply) => {
    try {
      const q = req.query as { path?: string; depth?: string; projectId?: string };
      const { root } = await resolveProjectScope(q.projectId, ctx.workspaceRoot);
      const depth = q.depth !== undefined ? Number(q.depth) : 3;
      return await listWorkspaceFiles(root, q.path ?? "", depth);
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.get("/api/agent/file", { onRequest: check }, async (req, reply) => {
    try {
      const q = req.query as { path?: string; startLine?: string; endLine?: string; projectId?: string };
      const { root } = await resolveProjectScope(q.projectId, ctx.workspaceRoot);
      return await readWorkspaceFile(
        root,
        q.path ?? "",
        q.startLine !== undefined ? Number(q.startLine) : undefined,
        q.endLine !== undefined ? Number(q.endLine) : undefined,
      );
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.put("/api/agent/file", { onRequest: check }, async (req, reply) => {
    try {
      const body = req.body as { path?: string; content?: string; projectId?: string } | undefined;
      if (!body || typeof body.path !== "string" || typeof body.content !== "string") {
        return reply.code(400).send({ error: "path and content strings are required" });
      }
      const { root } = await resolveProjectScope(body.projectId, ctx.workspaceRoot);
      return await writeWorkspaceFile(root, body.path, body.content);
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.get("/api/agent/search", { onRequest: check }, async (req, reply) => {
    try {
      const q = req.query as { q?: string; path?: string; projectId?: string };
      const { root } = await resolveProjectScope(q.projectId, ctx.workspaceRoot);
      return await searchWorkspaceFiles(root, q.q ?? "", q.path ?? "");
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.get("/api/agent/tools", { onRequest: check }, async (req, reply) => {
    try {
      const q = req.query as { projectId?: string };
      const { project } = await resolveProjectScope(q.projectId, ctx.workspaceRoot);
      return buildAgentToolCatalog({
        projectId: project?.id ?? null,
        mcpManager: ctx.mcpManager,
      });
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.post("/api/agent/tool", { onRequest: check }, async (req, reply) => {
    try {
      const body = req.body as { name?: string; arguments?: unknown; projectId?: string } | undefined;
      if (!body || typeof body.name !== "string" || !body.name.trim()) {
        return reply.code(400).send({ error: "tool name is required" });
      }
      const { project, root } = await resolveProjectScope(body.projectId, ctx.workspaceRoot);
      return await executeAgentTool(body.name.trim(), body.arguments, {
        workspaceRoot: root,
        taskManager: ctx.taskManager,
        projectId: project?.id ?? null,
        projectRoot: project?.root ?? null,
        mcpManager: ctx.mcpManager,
      });
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });

  // ── background tasks ─────────────────────────────────────────────────────
  fastify.get("/api/tasks", { onRequest: check }, async () => ({ tasks: ctx.taskManager.list() }));
  fastify.post("/api/tasks", { onRequest: check }, async (req, reply) => {
    try {
      const body = req.body as { command?: string; cwd?: string; label?: string; projectId?: string } | undefined;
      if (!body || typeof body.command !== "string" || !body.command.trim()) {
        return reply.code(400).send({ error: "command is required" });
      }
      const { root } = await resolveProjectScope(body.projectId, ctx.workspaceRoot);
      const cwd = body.cwd ? resolveSafePath(root, body.cwd) : root;
      let stat: fs.Stats;
      try {
        stat = await fsp.stat(cwd);
      } catch {
        return reply.code(404).send({ error: `cwd '${body.cwd ?? cwd}' does not exist` });
      }
      if (!stat.isDirectory()) return reply.code(400).send({ error: `'${body.cwd ?? cwd}' is not a directory` });
      return ctx.taskManager.start({ command: body.command, cwd, label: body.label });
    } catch (err) {
      return agentErrorBody(reply, err);
    }
  });
  fastify.get("/api/tasks/:id", { onRequest: check }, async (req, reply) => {
    const task = ctx.taskManager.get((req.params as { id: string }).id);
    if (!task) return reply.code(404).send({ error: "unknown task" });
    return task;
  });
  fastify.post("/api/tasks/:id/kill", { onRequest: check }, async (req, reply) => {
    const task = ctx.taskManager.kill((req.params as { id: string }).id);
    if (!task) return reply.code(404).send({ error: "unknown task" });
    return task;
  });
  fastify.post("/api/tasks/:id/input", { onRequest: check }, async (req, reply) => {
    const body = req.body as { input?: string } | undefined;
    if (!body || typeof body.input !== "string") {
      return reply.code(400).send({ error: "input string is required" });
    }
    const res = ctx.taskManager.sendInput((req.params as { id: string }).id, body.input);
    if (!res.ok) return reply.code(res.status ?? 400).send({ ok: false, error: res.error });
    return { ok: true };
  });

  // ── sessions ─────────────────────────────────────────────────────────────
  fastify.get("/api/sessions", { onRequest: check }, async () => {
    const state = await getSessionState();
    return {
      sessions: Object.values(state.sessions).map((s) => ({
        id: s.id, provider: s.provider, accountId: s.accountId, label: s.label,
        turns: s.turns.length, tokens: s.tokenEstimate, lastUsed: s.lastUsed,
        status: s.status, action: "STATEFUL",
      })),
    };
  });
  fastify.get("/api/sessions/:id", { onRequest: check }, async (req, reply) => {
    const state = await getSessionState();
    const s = state.sessions[(req.params as { id: string }).id];
    if (!s) return reply.code(404).send({ error: "unknown session" });
    return { session: s };
  });
  fastify.delete("/api/sessions/:id", { onRequest: check }, async (req) => {
    const id = (req.params as { id: string }).id;
    await mutateState((state) => { delete state.sessions[id]; });
    return { ok: true };
  });
  const exportSession = async (req: Parameters<typeof check>[0], reply: FastifyReply) => {
    const state = await getSessionState();
    const s = state.sessions[(req.params as { id: string }).id];
    if (!s) return reply.code(404).send({ error: "unknown session" });
    const body = (req.body as { format?: string } | undefined)?.format;
    const format = body ?? (req.query as { format?: string } | undefined)?.format ?? "json";
    reply.header("content-type", format === "markdown" ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8");
    return format === "markdown"
      ? `# ${s.label}\n\n${s.turns.map((t) => `**${t.role}**\n\n${t.content}`).join("\n\n---\n\n")}`
      : JSON.stringify(s, null, 2);
  };
  fastify.get("/api/sessions/:id/export", { onRequest: check }, exportSession);
  fastify.post("/api/sessions/:id/export", { onRequest: check }, exportSession);

  // ── files ────────────────────────────────────────────────────────────────
  fastify.get("/api/files", { onRequest: check }, async () => ({ files: await listBlobs() }));
  fastify.get("/files/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const blob = await getBlob(id);
    if (!blob) return reply.code(404).send({ error: "not found" });
    const bytes = await readBlobBytes(id);
    if (!bytes) return reply.code(404).send({ error: "not found" });
    reply.header("content-type", blob.mime);
    reply.header("content-disposition", `inline; filename="${blob.name.replace(/"/g, "")}"`);
    return reply.send(bytes);
  });

  // ── config / keys / logs / metrics / runs ───────────────────────────────
  fastify.get("/api/config", { onRequest: check }, async () => ({ config: ctx.config, path: ctx.configPath ?? configFile() }));
  fastify.put("/api/config", { onRequest: check }, async (req, reply) => {
    try {
      const parsed = parseConfig(normalizeConfigInput(req.body));
      await saveConfig(parsed, ctx.configPath);
      ctx.config = parsed;
      return { ok: true, config: parsed };
    } catch (err) { return errorBody(reply, err); }
  });
  fastify.get("/api/keys", { onRequest: check }, async () => ({
    keys: listApiKeySummaries(ctx.config),
  }));
  fastify.post("/api/keys", { onRequest: check }, async (req, reply) => {
    const body = (req.body ?? {}) as { label?: unknown; expiresIn?: unknown; expiresAt?: unknown };
    let expiresIn: KeyExpiryOption | null | undefined;
    if (body.expiresIn !== undefined && body.expiresIn !== null && body.expiresIn !== "") {
      const candidate = String(body.expiresIn) as KeyExpiryOption;
      if (!VALID_KEY_EXPIRIES.has(candidate)) {
        return reply.code(400).send({ error: `invalid expiresIn '${body.expiresIn}'` });
      }
      expiresIn = candidate;
    }
    let expiresAt: number | null | undefined;
    if (body.expiresAt !== undefined) {
      if (body.expiresAt === null) {
        expiresAt = null;
      } else if (typeof body.expiresAt === "number" && Number.isFinite(body.expiresAt)) {
        expiresAt = body.expiresAt;
      } else {
        return reply.code(400).send({ error: "expiresAt must be a unix ms timestamp or null" });
      }
    }
    const label = typeof body.label === "string" ? body.label : undefined;
    const rec = createApiKeyRecord({ label, expiresIn, expiresAt });
    ctx.config.server.apiKeyRecords.push(rec);
    await saveConfig(ctx.config, ctx.configPath);
    const summary = listApiKeySummaries(ctx.config).find((s) => s.id === rec.id)!;
    return { key: rec.key, record: summary };
  });
  fastify.delete("/api/keys/:id", { onRequest: check }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const deleted = deleteApiKey(ctx.config, id);
    if (!deleted) return reply.code(404).send({ error: "unknown API key" });
    await saveConfig(ctx.config, ctx.configPath);
    return { ok: true };
  });
  fastify.get("/api/logs", { onRequest: check }, async (req) => {
    const { level, limit } = req.query as { level?: string; limit?: string };
    const order = ["debug", "info", "warn", "error"];
    const min = level ? order.indexOf(level) : 0;
    return { logs: ctx.logs.filter((l) => order.indexOf(l.level) >= min).slice(-Math.min(1000, Number(limit) || 200)) };
  });
  fastify.get("/api/metrics", { onRequest: check }, async (req, reply) => {
    if ((req.query as { format?: string }).format === "prom") {
      reply.type("text/plain; version=0.0.4; charset=utf-8");
      return metrics.prometheus();
    }
    return metrics.snapshot();
  });
  fastify.get("/api/runs", { onRequest: check }, async () => ({ runs: [...ctx.runs.values()] }));
  fastify.get("/api/runs/:id/dag", { onRequest: check }, async (req, reply) => {
    const run = ctx.runs.get((req.params as { id: string }).id);
    if (!run) return reply.code(404).send({ error: "unknown run" });
    return { id: run.id, status: run.status, dag: run.dag };
  });

  // ── extension capture (pairing token + allowlisted origin) ──────────────
  fastify.post("/capture", async (req, reply) => {
    const origin = req.headers.origin ?? "";
    let allowed = false;
    try {
      const u = new URL(String(origin));
      allowed = u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
    } catch { /* no origin */ }
    const body = req.body as { pairingToken?: string; providerId?: string; cookies?: Record<string, string> };
    if (!allowed || body?.pairingToken !== ctx.sessionToken || !body.providerId) {
      return reply.code(403).send({ error: "capture rejected" });
    }
    const auth = {
      provider: body.providerId,
      origin: getProvider(body.providerId)?.loginUrl ? new URL(getProvider(body.providerId)!.loginUrl).origin : "",
      cookies: body.cookies ?? {}, capturedAt: new Date().toISOString(),
    };
    await saveSession(auth);
    await ctx.auth.register(authToCredential(auth, `${body.providerId}:extension`), false);
    onEvent({ type: "auth.expired", at: Date.now(), providerId: body.providerId, data: { captured: true } });
    return { ok: true };
  });

  // ── Local TinyASR voice dictation ────────────────────────────────────────
  const asr = new TinyAsrService();
  fastify.get("/api/asr/status", { onRequest: check }, async (req) => {
    const q = (req.query as { language?: string } | undefined)?.language;
    return asr.status(typeof q === "string" && q.trim() ? q.trim() : "en");
  });
  fastify.post("/api/transcribe", { onRequest: check, bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    const body = (req.body ?? {}) as {
      audioBase64?: unknown;
      sampleRate?: unknown;
      language?: unknown;
      beam?: unknown;
      keyterms?: unknown;
    };
    if (typeof body.audioBase64 !== "string" || !body.audioBase64.trim()) {
      return reply.code(400).send({ error: "audioBase64 is required" });
    }
    const sampleRate = typeof body.sampleRate === "number" && Number.isFinite(body.sampleRate) ? body.sampleRate : 16_000;
    const language = typeof body.language === "string" && body.language.trim() ? body.language.trim() : "en";
    const beam = typeof body.beam === "number" ? body.beam : undefined;
    const keyterms = Array.isArray(body.keyterms) ? body.keyterms.filter((k): k is string => typeof k === "string") : undefined;
    try {
      return await asr.transcribe({ audioBase64: body.audioBase64, sampleRate, language, beam, keyterms });
    } catch (err) {
      const msg = (err as Error).message;
      const isBadInput = /empty|invalid base64|exceeds|PCM16/i.test(msg);
      return reply.code(isBadInput ? 400 : 503).send({ error: msg });
    }
  });

  // ── WebSocket event stream ───────────────────────────────────────────────
  const wss = new WebSocketServer({ noServer: true });
  const onUpgrade = (req: import("node:http").IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    let url: URL;
    try { url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`); } catch { socket.destroy(); return; }
    if (url.pathname !== "/events") return;
    if (url.searchParams.get("token") !== ctx.sessionToken || !isLoopbackHost(req.headers.host)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  };
  fastify.server.on("upgrade", onUpgrade);
  wss.on("connection", (ws: WebSocket, req) => {
    let url: URL;
    try { url = new URL(req.url ?? "/", "http://localhost"); } catch { ws.close(); return; }
    const since = Number(url.searchParams.get("since") ?? 0) || undefined;
    const unsubscribe = ctx.eventBus.subscribe((event) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
    }, since);
    ws.on("close", unsubscribe);
    ws.on("error", unsubscribe);
  });

  return {
    close: () => {
      void asr.close();
      fastify.server.off("upgrade", onUpgrade);
      wss.close();
    },
    get clients() { return wss.clients.size; },
  };
}

/** Re-export for convenience. */
export { removeSession, removeSessionsForProvider, listSessions };
