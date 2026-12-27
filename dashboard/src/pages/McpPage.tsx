import React, { useCallback, useEffect, useState } from "react";
import {
  Pencil,
  Play,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Trash2,
  Unplug,
  Wrench,
} from "lucide-react";
import { api } from "@/lib/api";
import { relativeTime } from "@/lib/format";
import type {
  McpScope,
  McpServerState,
  McpToolInfo,
  McpTransport,
  ProjectRecord,
} from "@/lib/types";
import { StatusPill, type StatusKind } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

function statusKind(s: McpServerState["status"]): StatusKind {
  if (s === "connected") return "ready";
  if (s === "error") return "error";
  if (s === "disabled") return "neutral";
  return "signin";
}

function parseKeyValLines(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatKeyValLines(obj?: Record<string, string>): string {
  if (!obj) return "";
  return Object.entries(obj)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

export function McpPage({ projects }: { projects: ProjectRecord[] }) {
  const [servers, setServers] = useState<McpServerState[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<McpServerState | null>(null);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpTransport>("stdio");
  const [scope, setScope] = useState<McpScope>("global");
  const [projectId, setProjectId] = useState("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [envText, setEnvText] = useState("");
  const [url, setUrl] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);

  const [testTarget, setTestTarget] = useState<{ server: McpServerState; tool: McpToolInfo } | null>(null);
  const [testArgs, setTestArgs] = useState("{}");
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [calling, setCalling] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.mcpServers();
      setServers(res.servers ?? []);
    } catch (e) {
      setNotice({ kind: "error", text: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const openCreate = () => {
    setEditing(null);
    setName("");
    setTransport("stdio");
    setScope("global");
    setProjectId(projects[0]?.id ?? "");
    setCommand("");
    setArgsText("");
    setEnvText("");
    setUrl("");
    setHeadersText("");
    setEnabled(true);
    setFormOpen(true);
  };

  const openEdit = (s: McpServerState) => {
    setEditing(s);
    setName(s.name);
    setTransport(s.transport);
    setScope(s.scope);
    setProjectId(s.projectId ?? projects[0]?.id ?? "");
    setCommand(s.command ?? "");
    setArgsText((s.args ?? []).join("\n"));
    setEnvText(formatKeyValLines(s.env));
    setUrl(s.url ?? "");
    setHeadersText(formatKeyValLines(s.headers));
    setEnabled(s.enabled);
    setFormOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    setNotice(null);
    const args = argsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const payload = {
      name: name.trim(),
      transport,
      scope,
      projectId: scope === "project" ? projectId || null : null,
      enabled,
      ...(transport === "stdio"
        ? { command: command.trim(), args, env: parseKeyValLines(envText) }
        : { url: url.trim(), headers: parseKeyValLines(headersText) }),
    };
    try {
      if (editing) {
        await api.updateMcpServer(editing.id, payload);
        setNotice({ kind: "ok", text: `Updated MCP server "${name.trim()}".` });
      } else {
        await api.createMcpServer(payload);
        setNotice({ kind: "ok", text: `Added MCP server "${name.trim()}".` });
      }
      setFormOpen(false);
      await load();
    } catch (err) {
      setNotice({ kind: "error", text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleConnect = async (s: McpServerState) => {
    setBusyId(s.id);
    setNotice(null);
    try {
      await api.connectMcpServer(s.id);
      setNotice({ kind: "ok", text: `Connected "${s.name}".` });
      await load();
    } catch (err) {
      setNotice({ kind: "error", text: (err as Error).message });
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const handleDisconnect = async (s: McpServerState) => {
    setBusyId(s.id);
    try {
      await api.disconnectMcpServer(s.id);
      await load();
    } catch (err) {
      setNotice({ kind: "error", text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (s: McpServerState) => {
    setBusyId(s.id);
    try {
      await api.deleteMcpServer(s.id);
      setNotice({ kind: "ok", text: `Removed "${s.name}".` });
      await load();
    } catch (err) {
      setNotice({ kind: "error", text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const openTestTool = (server: McpServerState, tool: McpToolInfo) => {
    setTestTarget({ server, tool });
    setTestArgs("{}");
    setTestResult(null);
    setTestError(null);
  };

  const handleRunTest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testTarget) return;
    setCalling(true);
    setTestError(null);
    setTestResult(null);
    try {
      const parsed = testArgs.trim() ? JSON.parse(testArgs) : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Arguments must be a JSON object.");
      }
      const res = await api.callMcpTool(
        testTarget.server.id,
        testTarget.tool.name,
        parsed as Record<string, unknown>,
      );
      setTestResult(JSON.stringify(res.result, null, 2));
    } catch (err) {
      setTestError((err as Error).message);
    } finally {
      setCalling(false);
    }
  };

  const projectNameById = (id: string | null) =>
    projects.find((p) => p.id === id)?.name ?? id ?? "project";

  const connectedCount = servers.filter((s) => s.status === "connected").length;
  const toolCount = servers.reduce((acc, s) => acc + s.tools.length, 0);

  return (
    <div className="mx-auto max-w-[1200px] space-y-4 pb-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">MCP Servers</h1>
          <p className="text-xs text-muted-foreground tabular-nums">
            Attach stdio or HTTP Model Context Protocol servers ({connectedCount}/{servers.length} connected · {toolCount} tools).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            <span>Refresh</span>
          </Button>
          <Button size="sm" onClick={openCreate}>
            <Plus />
            <span>Add Server</span>
          </Button>
        </div>
      </div>

      {notice && (
        <div
          className={`rounded-md border px-3 py-2 text-xs ${
            notice.kind === "ok"
              ? "border-emerald-500/25 bg-emerald-500/5 text-emerald-700 dark:text-emerald-400"
              : "border-rose-500/25 bg-rose-500/5 text-rose-700 dark:text-rose-400"
          }`}
        >
          {notice.text}
        </div>
      )}

      {servers.length === 0 ? (
        <Card className="p-10 text-center">
          <Plug className="mx-auto size-8 text-muted-foreground/60" />
          <p className="mt-3 text-sm font-medium text-foreground">No MCP servers configured</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Add a local stdio process or remote HTTP JSON-RPC endpoint to expose its tools inside Chat.
          </p>
          <Button size="sm" variant="outline" className="mt-3" onClick={openCreate}>
            <Plus />
            <span>Add first server</span>
          </Button>
        </Card>
      ) : (
        <div className="space-y-3">
          {servers.map((s) => {
            const busy = busyId === s.id;
            return (
              <Card key={s.id} className="overflow-hidden">
                <div className="flex flex-wrap items-start justify-between gap-3 p-4">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-foreground">{s.name}</h3>
                      <StatusPill kind={statusKind(s.status)} label={s.status} />
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {s.transport}
                      </Badge>
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        {s.scope === "project" ? projectNameById(s.projectId) : "global"}
                      </Badge>
                    </div>
                    <p className="truncate font-mono text-[11.5px] text-muted-foreground">
                      {s.transport === "stdio"
                        ? `${s.command ?? ""} ${(s.args ?? []).join(" ")}`.trim()
                        : s.url}
                    </p>
                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
                      <span>{s.tools.length} tools</span>
                      {s.lastConnectedAt && <span>Connected {relativeTime(s.lastConnectedAt)}</span>}
                    </div>
                    {s.error && (
                      <div className="mt-2 rounded-md border border-rose-500/20 bg-rose-500/5 px-2.5 py-1.5 font-mono text-[11px] text-rose-700 dark:text-rose-400">
                        {s.error}
                      </div>
                    )}
                    {s.stderrTail && (
                      <pre className="mt-2 max-h-24 overflow-auto rounded-md border border-border bg-muted px-2.5 py-1.5 font-mono text-[10.5px] text-muted-foreground whitespace-pre-wrap">
                        {s.stderrTail}
                      </pre>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {s.status === "connected" ? (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={busy}
                        onClick={() => handleDisconnect(s)}
                      >
                        <Unplug />
                        <span>{busy ? "…" : "Disconnect"}</span>
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={busy || !s.enabled}
                        onClick={() => handleConnect(s)}
                      >
                        <PlugZap />
                        <span>{busy ? "Connecting…" : "Connect"}</span>
                      </Button>
                    )}
                    <Button variant="ghost" size="icon-xs" onClick={() => openEdit(s)} aria-label="Edit server">
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => handleDelete(s)}
                      className="hover:text-destructive"
                      aria-label="Delete server"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>

                {s.tools.length > 0 && (
                  <div className="border-t border-border bg-muted/30 px-4 py-3">
                    <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                      <Wrench className="size-3" />
                      <span>Discovered Tools</span>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                      {s.tools.map((t) => (
                        <div
                          key={t.name}
                          className="flex items-start justify-between gap-2 rounded-md border border-border bg-card p-2.5"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-mono text-[11.5px] font-medium text-foreground">
                              {t.name}
                            </div>
                            {t.description && (
                              <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                                {t.description}
                              </p>
                            )}
                          </div>
                          <Button
                            variant="outline"
                            size="xs"
                            className="shrink-0"
                            onClick={() => openTestTool(s, t)}
                          >
                            <Play className="size-3" />
                            <span>Test</span>
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}

      {/* Server CRUD dialog */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit MCP Server" : "Add MCP Server"}</DialogTitle>
            <DialogDescription>
              Saved in <code className="font-mono">~/.aibridge/mcp.json</code>. Enabled servers connect automatically.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="mcp-name">Name</Label>
                <Input
                  id="mcp-name"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="filesystem"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="mcp-transport">Transport</Label>
                <select
                  id="mcp-transport"
                  value={transport}
                  onChange={(e) => setTransport(e.target.value as McpTransport)}
                  className="h-8 w-full rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <option value="stdio">stdio (local command)</option>
                  <option value="http">http (JSON-RPC endpoint)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="mcp-scope">Scope</Label>
                <select
                  id="mcp-scope"
                  value={scope}
                  onChange={(e) => setScope(e.target.value as McpScope)}
                  className="h-8 w-full rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <option value="global">Global</option>
                  <option value="project" disabled={projects.length === 0}>
                    Project
                  </option>
                </select>
              </div>
              {scope === "project" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="mcp-proj">Project</Label>
                  <select
                    id="mcp-proj"
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                    className="h-8 w-full rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="flex items-end pb-1.5 gap-2">
                  <Switch id="mcp-enabled" checked={enabled} onCheckedChange={setEnabled} />
                  <Label htmlFor="mcp-enabled">Enabled</Label>
                </div>
              )}
            </div>

            {scope === "project" && (
              <div className="flex items-center gap-2">
                <Switch id="mcp-enabled-p" checked={enabled} onCheckedChange={setEnabled} />
                <Label htmlFor="mcp-enabled-p">Enabled</Label>
              </div>
            )}

            {transport === "stdio" ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="mcp-cmd">Command</Label>
                  <Input
                    id="mcp-cmd"
                    required
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="node"
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="mcp-args">Arguments (one per line)</Label>
                  <Textarea
                    id="mcp-args"
                    rows={3}
                    value={argsText}
                    onChange={(e) => setArgsText(e.target.value)}
                    placeholder="server.js"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="mcp-env">Environment (KEY=VALUE per line)</Label>
                  <Textarea
                    id="mcp-env"
                    rows={2}
                    value={envText}
                    onChange={(e) => setEnvText(e.target.value)}
                    placeholder="API_TOKEN=..."
                    className="font-mono text-xs"
                  />
                </div>
              </>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="mcp-url">Endpoint URL</Label>
                  <Input
                    id="mcp-url"
                    required
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="http://127.0.0.1:3000/mcp"
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="mcp-headers">Headers (KEY=VALUE per line)</Label>
                  <Textarea
                    id="mcp-headers"
                    rows={2}
                    value={headersText}
                    onChange={(e) => setHeadersText(e.target.value)}
                    placeholder="Authorization=Bearer ..."
                    className="font-mono text-xs"
                  />
                </div>
              </>
            )}

            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setFormOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={saving || !name.trim()}>
                {saving ? "Saving…" : editing ? "Save server" : "Add server"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Test tool dialog */}
      <Dialog open={Boolean(testTarget)} onOpenChange={(v) => (!v ? setTestTarget(null) : undefined)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="font-mono">
              {testTarget?.server.name}: {testTarget?.tool.name}
            </DialogTitle>
            <DialogDescription>
              {testTarget?.tool.description || "Invoke this MCP tool directly."}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleRunTest} className="space-y-3">
            {testTarget?.tool.inputSchema && (
              <div className="space-y-1">
                <Label>Input Schema</Label>
                <pre className="max-h-28 overflow-auto rounded-md border border-border bg-muted p-2 font-mono text-[10.5px] text-muted-foreground">
                  {JSON.stringify(testTarget.tool.inputSchema, null, 2)}
                </pre>
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="mcp-test-args">Arguments (JSON)</Label>
              <Textarea
                id="mcp-test-args"
                rows={4}
                value={testArgs}
                onChange={(e) => setTestArgs(e.target.value)}
                className="font-mono text-xs"
              />
            </div>

            {testError && (
              <div className="rounded-md border border-rose-500/25 bg-rose-500/5 px-3 py-2 font-mono text-xs text-rose-700 dark:text-rose-400">
                {testError}
              </div>
            )}
            {testResult !== null && (
              <div className="space-y-1">
                <Label>Result</Label>
                <pre className="max-h-48 overflow-auto rounded-md border border-border bg-[#09090b] p-2.5 font-mono text-[11px] text-zinc-200 whitespace-pre-wrap">
                  {testResult}
                </pre>
              </div>
            )}

            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setTestTarget(null)}>
                Close
              </Button>
              <Button type="submit" size="sm" disabled={calling}>
                <Play />
                <span>{calling ? "Running…" : "Invoke"}</span>
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
