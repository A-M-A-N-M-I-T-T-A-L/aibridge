import React, { useEffect, useState } from "react";
import { Check, Copy, KeyRound, Monitor, Moon, Plus, Save, Sun } from "lucide-react";
import { api } from "../lib/api";
import { cn, copyText } from "../lib/format";
import type { BridgeConfig, ThemeMode } from "../lib/types";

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
  const [snippetTab, setSnippetTab] = useState<"curl" | "python" | "js" | "opencode" | "cline" | "aider">("curl");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    api
      .config()
      .then((res) => {
        setConfig(res.config);
        setConfigPath(res.path);
        setConfigText(JSON.stringify(res.config, null, 2));
      })
      .catch((e) => setStatus({ kind: "error", text: (e as Error).message }));
  }, []);

  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787";
  const baseUrl = `${origin}/v1`;
  const apiKey = config?.server?.apiKeys?.[0] ?? "sk-local-not-required";
  const model = defaultModel || "longcat/LongCat-Flash-Chat";

  const snippets: Record<typeof snippetTab, string> = {
    curl: `curl ${baseUrl}/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${apiKey}" \\
  -d '{
    "model": "${model}",
    "stream": true,
    "messages": [{"role": "user", "content": "Hello from aibridge!"}]
  }'`,
    python: `from openai import OpenAI

client = OpenAI(base_url="${baseUrl}", api_key="${apiKey}")
resp = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(resp.choices[0].message.content)`,
    js: `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${baseUrl}", apiKey: "${apiKey}" });
const res = await client.chat.completions.create({
  model: "${model}",
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(res.choices[0].message.content);`,
    opencode: `{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "aibridge": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "${baseUrl}",
        "apiKey": "${apiKey}"
      },
      "models": {
        "${model}": { "name": "${model}" }
      }
    }
  }
}`,
    cline: `API Provider: OpenAI Compatible
Base URL: ${baseUrl}
API Key: ${apiKey}
Model ID: ${model}`,
    aider: `aider --openai-api-base ${baseUrl} \\
  --openai-api-key ${apiKey} \\
  --model openai/${model}`,
  };

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1600);
    }
  };

  const handleCreateKey = async () => {
    try {
      const res = await api.createKey();
      const updated = await api.config();
      setConfig(updated.config);
      setConfigText(JSON.stringify(updated.config, null, 2));
      setStatus({ kind: "ok", text: `Generated API key: ${res.key}` });
    } catch (e) {
      setStatus({ kind: "error", text: (e as Error).message });
    }
  };

  const handleSaveConfig = async () => {
    try {
      const parsed = JSON.parse(configText) as BridgeConfig;
      const res = await api.saveConfig(parsed);
      setConfig(res.config);
      setConfigText(JSON.stringify(res.config, null, 2));
      setStatus({ kind: "ok", text: "Configuration saved." });
    } catch (e) {
      setStatus({ kind: "error", text: (e as Error).message });
    }
  };

  return (
    <div className="mx-auto max-w-[1200px] space-y-5 pb-6">
      <div>
        <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text)]">
          Connect & Settings
        </h1>
        <p className="text-xs text-[var(--text-muted)]">
          Wire any OpenAI-compatible client to <code className="font-mono">{baseUrl}</code>, manage API keys, and tune daemon settings.
        </p>
      </div>

      {status && (
        <div
          className={cn(
            "rounded-xl border px-4 py-2.5 text-xs font-medium",
            status.kind === "ok"
              ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300",
          )}
        >
          {status.text}
        </div>
      )}

      {/* Client integration snippets */}
      <section className="card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text)]">Quick Integration</h2>
            <p className="text-xs text-[var(--text-muted)]">Using live base URL and default model <code className="font-mono">{model}</code></p>
          </div>
          <div className="flex flex-wrap gap-1 rounded-full border border-[var(--border)] bg-[var(--surface-subtle)] p-1">
            {(
              [
                ["curl", "cURL"],
                ["python", "Python"],
                ["js", "JS / TS"],
                ["opencode", "OpenCode"],
                ["cline", "Cline"],
                ["aider", "Aider"],
              ] as const
            ).map(([t, label]) => (
              <button
                key={t}
                type="button"
                onClick={() => setSnippetTab(t)}
                className={cn(
                  "rounded-full px-3 py-1 text-xs font-medium",
                  snippetTab === t
                    ? "bg-[var(--accent)] text-white"
                    : "text-[var(--text-muted)] hover:text-[var(--text)]",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="relative">
          <pre className="overflow-x-auto rounded-xl bg-[var(--terminal-bg)] p-4 pr-16 font-mono text-[12px] leading-relaxed text-[var(--terminal-text)]">
            {snippets[snippetTab]}
          </pre>
          <button
            type="button"
            onClick={() => handleCopy("snippet", snippets[snippetTab])}
            className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-white/20"
          >
            {copiedId === "snippet" ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copiedId === "snippet" ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* API Keys */}
        <section className="card p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-[var(--accent)]" />
              <h2 className="text-[15px] font-semibold text-[var(--text)]">API Keys</h2>
            </div>
            <button
              type="button"
              onClick={handleCreateKey}
              className="btn-primary inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Generate Key</span>
            </button>
          </div>
          {(config?.server?.apiKeys ?? []).length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface-subtle)]/60 p-4 text-xs text-[var(--text-muted)]">
              No API keys configured — loopback clients can call <code className="font-mono">/v1/*</code> without auth.
            </div>
          ) : (
            <ul className="space-y-2">
              {(config?.server?.apiKeys ?? []).map((k, i) => (
                <li
                  key={k}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-2 font-mono text-xs"
                >
                  <span className="truncate">{k}</span>
                  <button
                    type="button"
                    onClick={() => handleCopy(`key-${i}`, k)}
                    className="shrink-0 text-[var(--text-muted)] hover:text-[var(--accent)]"
                  >
                    {copiedId === `key-${i}` ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Appearance */}
        <section className="card p-5 space-y-4">
          <h2 className="text-[15px] font-semibold text-[var(--text)]">Appearance</h2>
          <p className="text-xs text-[var(--text-muted)]">
            Persisted locally in your browser; defaults to your OS preference.
          </p>
          <div className="grid grid-cols-3 gap-2.5">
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
                  "flex flex-col items-center gap-2 rounded-xl border py-3 text-xs font-medium transition-all",
                  themeMode === mode
                    ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--text-muted)] hover:text-[var(--text)]",
                )}
              >
                <Icon className="h-4 w-4" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </section>
      </div>

      {/* Config editor */}
      <section className="card p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text)]">Daemon Configuration</h2>
            <p className="font-mono text-[11px] text-[var(--text-faint)]">{configPath}</p>
          </div>
          <button
            type="button"
            onClick={handleSaveConfig}
            className="btn-primary inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold"
          >
            <Save className="h-3.5 w-3.5" />
            <span>Save Config</span>
          </button>
        </div>
        <textarea
          value={configText}
          onChange={(e) => setConfigText(e.target.value)}
          spellCheck={false}
          rows={14}
          className="input-surface w-full rounded-xl p-4 font-mono text-xs leading-relaxed"
        />
      </section>
    </div>
  );
}
