import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  FolderCode,
  LayoutDashboard,
  Moon,
  Search,
  Settings,
  Sparkles,
  Sun,
  TerminalSquare,
  X,
} from "lucide-react";
import type { PageId, ProviderInfo } from "../lib/types";
import { ProviderAvatar } from "./StatusBadge";

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon?: React.ReactNode;
  action: () => void;
}

export function CommandPalette({
  open,
  onClose,
  providers,
  effectiveDark,
  onNavigate,
  onStartChat,
  onToggleTheme,
}: {
  open: boolean;
  onClose: () => void;
  providers: ProviderInfo[];
  effectiveDark: boolean;
  onNavigate: (p: PageId) => void;
  onStartChat: (modelId: string) => void;
  onToggleTheme: () => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const nav: PaletteItem[] = [
      { id: "nav:overview", group: "Pages", label: "Overview", hint: "Sessions & health", icon: <LayoutDashboard className="h-4 w-4" />, action: () => onNavigate("overview") },
      { id: "nav:chat", group: "Pages", label: "AI Chat", hint: "Assistant with PC tools", icon: <Sparkles className="h-4 w-4 text-[#c058e8]" />, action: () => onNavigate("chat") },
      { id: "nav:files", group: "Pages", label: "Files", hint: "Browse & edit workspace", icon: <FolderCode className="h-4 w-4" />, action: () => onNavigate("files") },
      { id: "nav:tasks", group: "Pages", label: "Tasks", hint: "Background runner", icon: <TerminalSquare className="h-4 w-4" />, action: () => onNavigate("tasks") },
      { id: "nav:sessions", group: "Pages", label: "Sessions & Traffic", hint: "Transcripts & live logs", icon: <Activity className="h-4 w-4" />, action: () => onNavigate("sessions") },
      { id: "nav:settings", group: "Pages", label: "Connect & Settings", hint: "Snippets, keys & config", icon: <Settings className="h-4 w-4" />, action: () => onNavigate("settings") },
      { id: "act:theme", group: "Actions", label: effectiveDark ? "Switch to Light Mode" : "Switch to Dark Mode", icon: effectiveDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />, action: onToggleTheme },
    ];
    const models: PaletteItem[] = [];
    for (const p of providers) {
      for (const m of p.models) {
        const full = `${p.id}/${m}`;
        models.push({
          id: `model:${full}`,
          group: "Chat with Model",
          label: full,
          hint: p.saved ? "Saved" : p.anonymous ? "Anon" : p.beta ? "Beta" : "Sign in",
          icon: <ProviderAvatar id={p.id} name={p.name} size="xs" />,
          action: () => onStartChat(full),
        });
      }
    }
    const all = [...nav, ...models];
    const q = query.trim().toLowerCase();
    if (!q) return [...nav, ...models.slice(0, 12)];
    return all.filter((i) => i.label.toLowerCase().includes(q) || (i.hint ?? "").toLowerCase().includes(q)).slice(0, 24);
  }, [providers, query, effectiveDark, onNavigate, onStartChat, onToggleTheme]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] px-4">
      <div className="fixed inset-0 bg-slate-950/45 backdrop-blur-[2px]" onClick={onClose} />
      <div className="relative z-10 w-full max-w-xl overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl">
        <div className="flex items-center gap-3 border-b border-[var(--border)] px-4 py-3">
          <Search className="h-4 w-4 text-[var(--text-faint)] shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) => Math.min(items.length - 1, i + 1));
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) => Math.max(0, i - 1));
              }
              if (e.key === "Enter" && items[activeIdx]) {
                items[activeIdx].action();
                onClose();
              }
            }}
            placeholder="Jump to page, provider, or model…"
            className="w-full bg-transparent text-sm text-[var(--text)] placeholder:text-[var(--text-faint)] focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-faint)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="max-h-[380px] overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="px-3 py-8 text-center text-sm text-[var(--text-muted)]">No matching items.</div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  item.action();
                  onClose();
                }}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors ${
                  idx === activeIdx
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "text-[var(--text)] hover:bg-[var(--surface-subtle)]"
                }`}
              >
                <span className="shrink-0 text-[var(--text-muted)]">{item.icon}</span>
                <span className="flex-1 truncate font-medium">{item.label}</span>
                {item.hint && (
                  <span className="shrink-0 text-[11px] text-[var(--text-faint)]">{item.hint}</span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
