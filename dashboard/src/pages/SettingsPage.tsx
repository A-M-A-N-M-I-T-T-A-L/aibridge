import React, { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  KeyRound,
  Monitor,
  Moon,
  Plus,
  Save,
  Sun,
  Trash2,
} from "lucide-react";
import { api } from "@/lib/api";
import { copyText, formatDateShort } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ApiKeySummary, BridgeConfig, KeyExpiryOption, ThemeMode } from "@/lib/types";
import { StatusPill } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

const EXPIRY_OPTIONS: Array<{ value: KeyExpiryOption; label: string }> = [
  { value: "1h", label: "1 hour" },
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
  { value: "1y", label: "1 year" },
  { value: "indefinite", label: "Indefinite" },
];

export function SettingsPage({
  themeMode,
  onSetTheme,
  defaultModel,
}: {
  themeMode: ThemeMode;
  onSetTheme: (m: ThemeMode) => void;
  defaultModel: string;
}) {
  const [config, setConfig] = useState<BridgeConfig | null>(null);
  const [configPath, setConfigPath] = useState("");
  const [configText, setConfigText] = useState("");
  const [keys, setKeys] = useState<ApiKeySummary[]>([]);
  const [newLabel, setNewLabel] = useState("");
  const [newExpiry, setNewExpiry] = useState<KeyExpiryOption>("indefinite");
  const [creatingKey, setCreatingKey] = useState(false);
  const [justCreatedKey, setJustCreatedKey] = useState<string | null>(null);
  const [snippetTab, setSnippetTab] = useState<
    "curl" | "python" | "js" | "opencode" | "cline" | "aider"
  >("curl");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const loadConfig = useCallback(async () => {
    const res = await api.config();
    setConfig(res.config);
    setConfigPath(res.path);
    setConfigText(JSON.stringify(res.config, null, 2));
  }, []);

  const loadKeys = useCallback(async () => {
    const res = await api.keys();
    setKeys(res.keys ?? []);
  }, []);

  useEffect(() => {
    Promise.all([loadConfig(), loadKeys()]).catch((e) =>
      setStatus({ kind: "error", text: (e as Error).message }),
    );
  }, [loadConfig, loadKeys]);

  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787";
  const baseUrl = `${origin}/v1`;
  const activeKeyForSnippet =
    justCreatedKey ??
    config?.server?.apiKeyRecords?.[0]?.key ??
    config?.server?.apiKeys?.[0] ??
    "ab-local-not-required";
  const model = defaultModel && defaultModel !== "auto" ? defaultModel : "longcat/longcat-chat";

  const snippets: Record<typeof snippetTab, string> = {
    curl: `curl ${baseUrl}/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${activeKeyForSnippet}" \\
  -d '{
    "model": "${model}",
    "stream": true,
    "messages": [{"role": "user", "content": "Hello"}]
  }'`,
    python: `from openai import OpenAI

client = OpenAI(base_url="${baseUrl}", api_key="${activeKeyForSnippet}")
resp = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "Hello"}],
)
print(resp.choices[0].message.content)`,
    js: `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${baseUrl}", apiKey: "${activeKeyForSnippet}" });
const res = await client.chat.completions.create({
  model: "${model}",
  messages: [{ role: "user", content: "Hello" }],
});
console.log(res.choices[0].message.content);`,
    opencode: `{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "aibridge": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "${baseUrl}",
        "apiKey": "${activeKeyForSnippet}"
      },
      "models": {
        "${model}": { "name": "${model}" }
      }
    }
  }
}`,
    cline: `API Provider: OpenAI Compatible
Base URL: ${baseUrl}
API Key: ${activeKeyForSnippet}
Model ID: ${model}`,
    aider: `aider --openai-api-base ${baseUrl} \\
  --openai-api-key ${activeKeyForSnippet} \\
  --model openai/${model}`,
  };

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1600);
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingKey(true);
    setStatus(null);
    try {
      const res = await api.createKey({
        label: newLabel.trim() || "API Key",
        expiresIn: newExpiry,
      });
      setJustCreatedKey(res.key);
      setNewLabel("");
      await Promise.all([loadKeys(), loadConfig()]);
      setStatus({ kind: "ok", text: `Created API key "${res.record?.label ?? "API Key"}".` });
    } catch (err) {
      setStatus({ kind: "error", text: (err as Error).message });
    } finally {
      setCreatingKey(false);
    }
  };

  const handleDeleteKey = async (k: ApiKeySummary) => {
    setStatus(null);
    try {
      await api.deleteKey(k.id);
      await Promise.all([loadKeys(), loadConfig()]);
      setStatus({ kind: "ok", text: `Deleted key "${k.label}".` });
    } catch (err) {
      setStatus({ kind: "error", text: (err as Error).message });
    }
  };

  const handleSaveConfig = async () => {
    setStatus(null);
    try {
      const parsed = JSON.parse(configText) as BridgeConfig;
      const res = await api.saveConfig(parsed);
      setConfig(res.config);
      setConfigText(JSON.stringify(res.config, null, 2));
      await loadKeys();
      setStatus({ kind: "ok", text: "Configuration saved." });
    } catch (e) {
      setStatus({ kind: "error", text: (e as Error).message });
    }
  };

  return (
    <div className="mx-auto max-w-[1200px] space-y-5 pb-6">
      <div>
        <h1 className="text-[18px] font-semibold tracking-[-0.015em] text-foreground">Keys &amp; Settings</h1>
        <p className="text-xs text-muted-foreground">
          Manage OpenAI-compatible API keys for <code className="font-mono">{baseUrl}</code>, client snippets, appearance, and config.
        </p>
      </div>

      {status && (
        <div
          className={`rounded-[8px] px-3 py-2 text-[12.5px] ${
            status.kind === "ok"
              ? "bg-[var(--ok-bg)] text-[var(--ok-text)]"
              : "bg-[var(--bad-bg)] text-[var(--bad-text)]"
          }`}
        >
          {status.text}
        </div>
      )}

      {/* API Keys */}
      <Card className="overflow-hidden">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <KeyRound className="size-4 text-foreground" />
            <CardTitle>API Keys</CardTitle>
          </div>
          <CardDescription>
            Keys authenticate requests to <code className="font-mono">/v1/*</code>. When empty, loopback traffic is open.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          {/* Create bar */}
          <form
            onSubmit={handleCreateKey}
            className="flex flex-col gap-2.5 rounded-[10px] bg-column p-3 sm:flex-row sm:items-end"
          >
            <div className="flex-1 space-y-1">
              <Label htmlFor="key-label">Label</Label>
              <Input
                id="key-label"
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                placeholder="OpenCode laptop"
              />
            </div>
            <div className="w-full sm:w-44 space-y-1">
              <Label htmlFor="key-expiry">Expires</Label>
              <select
                id="key-expiry"
                value={newExpiry}
                onChange={(e) => setNewExpiry(e.target.value as KeyExpiryOption)}
                className="h-9 w-full rounded-[8px] border border-input bg-card px-2.5 text-[13px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {EXPIRY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <Button type="submit" size="lg" disabled={creatingKey}>
              <Plus />
              <span>{creatingKey ? "Creating…" : "Create Key"}</span>
            </Button>
          </form>

          {/* One-time reveal */}
          {justCreatedKey && (
            <div className="flex flex-col gap-2 rounded-[8px] bg-[var(--ok-bg)] p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-[var(--ok-text)]">
                  Copy this key now — only a masked preview is shown in the table below.
                </div>
                <div className="mt-1 truncate font-mono text-[12.5px] font-medium text-foreground">
                  {justCreatedKey}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => handleCopy("new-key", justCreatedKey)}
                >
                  {copiedId === "new-key" ? <Check className="text-[var(--ok-text)]" /> : <Copy />}
                  <span>{copiedId === "new-key" ? "Copied" : "Copy"}</span>
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setJustCreatedKey(null)}>
                  Dismiss
                </Button>
              </div>
            </div>
          )}

          {/* Keys Table */}
          {keys.length === 0 ? (
            <div className="rounded-[10px] bg-column py-8 text-center text-[13px] text-muted-foreground">
              No API keys configured. Loopback calls do not require a bearer token.
            </div>
          ) : (
            <div className="rounded-md border border-border overflow-hidden">
              <Table className="min-w-[600px]">
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-3">Label</TableHead>
                    <TableHead>Preview</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Expires</TableHead>
                    <TableHead className="pr-3 text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {keys.map((k) => (
                    <TableRow key={k.id}>
                      <TableCell className="pl-3 font-medium text-foreground">
                        {k.label}
                        {k.legacy && (
                          <span className="ml-1.5 font-mono text-[10px] text-muted-foreground">
                            legacy
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-muted-foreground">
                        {k.preview}
                      </TableCell>
                      <TableCell className="text-muted-foreground tabular-nums">
                        {formatDateShort(k.createdAt)}
                      </TableCell>
                      <TableCell className="tabular-nums">
                        {k.expired ? (
                          <StatusPill kind="error" label="Expired" />
                        ) : k.expiresAt === null ? (
                          <StatusPill kind="neutral" label="Indefinite" />
                        ) : (
                          <span className="text-xs text-foreground">
                            {formatDateShort(k.expiresAt)}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="pr-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            title="Copy preview"
                            onClick={() => handleCopy(`k-${k.id}`, k.preview)}
                          >
                            {copiedId === `k-${k.id}` ? (
                              <Check className="size-3.5 text-emerald-500" />
                            ) : (
                              <Copy className="size-3.5" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => handleDeleteKey(k)}
                            className="text-muted-foreground hover:text-destructive"
                          >
                            <Trash2 />
                            <span>Delete</span>
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Snippets + Appearance */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle>Client Snippets</CardTitle>
                <CardDescription>
                  Model <code className="font-mono">{model}</code>
                </CardDescription>
              </div>
              <Tabs value={snippetTab} onValueChange={(v) => setSnippetTab(v as typeof snippetTab)}>
                <TabsList>
                  <TabsTrigger value="curl">cURL</TabsTrigger>
                  <TabsTrigger value="python">Python</TabsTrigger>
                  <TabsTrigger value="js">JS</TabsTrigger>
                  <TabsTrigger value="opencode">OpenCode</TabsTrigger>
                  <TabsTrigger value="cline">Cline</TabsTrigger>
                  <TabsTrigger value="aider">Aider</TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
          </CardHeader>
          <CardContent>
            <div className="relative">
              <pre className="overflow-x-auto rounded-md border border-border bg-[#09090b] p-4 pr-20 font-mono text-[11.5px] leading-relaxed text-zinc-200">
                {snippets[snippetTab]}
              </pre>
              <Button
                size="xs"
                variant="outline"
                onClick={() => handleCopy("snippet", snippets[snippetTab])}
                className="absolute right-2.5 top-2.5 border-zinc-700 bg-zinc-900 text-zinc-100 hover:bg-zinc-800 hover:text-zinc-50"
              >
                {copiedId === "snippet" ? <Check className="text-emerald-400" /> : <Copy />}
                <span>{copiedId === "snippet" ? "Copied" : "Copy"}</span>
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle>Appearance</CardTitle>
            <CardDescription>Stored locally in browser storage.</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-2">
              {(
                [
                  ["light", "Light", Sun],
                  ["dark", "Dark", Moon],
                  ["system", "System", Monitor],
                ] as const
              ).map(([mode, label, Icon]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => onSetTheme(mode)}
                  className={cn(
                    "flex items-center justify-between gap-2.5 rounded-[8px] border px-3 py-2 text-[13px] transition-colors",
                    themeMode === mode
                      ? "border-[var(--line-deep)] bg-secondary font-medium text-foreground"
                      : "border-border bg-card text-muted-foreground hover:bg-column hover:text-foreground",
                  )}
                >
                  <span className="flex items-center gap-2">
                    <Icon className="size-3.5" />
                    <span>{label}</span>
                  </span>
                  {themeMode === mode && <Check className="size-3.5 text-foreground" />}
                </button>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Config JSON editor */}
      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
          <div>
            <CardTitle>Daemon Configuration</CardTitle>
            <CardDescription className="font-mono text-[11px]">{configPath}</CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={handleSaveConfig}>
            <Save />
            <span>Save Config</span>
          </Button>
        </CardHeader>
        <CardContent>
          <Textarea
            value={configText}
            onChange={(e) => setConfigText(e.target.value)}
            spellCheck={false}
            rows={14}
            className="font-mono text-xs leading-relaxed"
          />
        </CardContent>
      </Card>
    </div>
  );
}
