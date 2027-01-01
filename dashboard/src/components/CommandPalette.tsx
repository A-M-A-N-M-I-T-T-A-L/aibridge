import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BookOpen,
  BrainCircuit,
  FolderCode,
  KeyRound,
  LayoutDashboard,
  MessageSquare,
  Moon,
  Plug,
  Search,
  Sun,
  TerminalSquare,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { PageId, ProviderInfo } from "@/lib/types";
import { ProviderAvatar } from "@/components/StatusBadge";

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
      { id: "nav:overview", group: "Pages", label: "Overview", hint: "KPIs & providers", icon: <LayoutDashboard className="size-3.5" />, action: () => onNavigate("overview") },
      { id: "nav:chat", group: "Pages", label: "Chat", hint: "Multi-project assistant", icon: <MessageSquare className="size-3.5" />, action: () => onNavigate("chat") },
      { id: "nav:files", group: "Pages", label: "Files", hint: "Project file editor", icon: <FolderCode className="size-3.5" />, action: () => onNavigate("files") },
      { id: "nav:tasks", group: "Pages", label: "Tasks", hint: "Process runner", icon: <TerminalSquare className="size-3.5" />, action: () => onNavigate("tasks") },
      { id: "nav:memory", group: "Extend", label: "Memory", hint: "Global & project notes", icon: <BrainCircuit className="size-3.5" />, action: () => onNavigate("memory") },
      { id: "nav:skills", group: "Extend", label: "Skills", hint: "SKILL.md browser", icon: <BookOpen className="size-3.5" />, action: () => onNavigate("skills") },
      { id: "nav:mcp", group: "Extend", label: "MCP", hint: "Stdio & HTTP servers", icon: <Plug className="size-3.5" />, action: () => onNavigate("mcp") },
      { id: "nav:sessions", group: "Gateway", label: "Traffic", hint: "Sessions & events", icon: <Activity className="size-3.5" />, action: () => onNavigate("sessions") },
      { id: "nav:settings", group: "Gateway", label: "Keys & Settings", hint: "API keys & config", icon: <KeyRound className="size-3.5" />, action: () => onNavigate("settings") },
      { id: "act:theme", group: "Actions", label: effectiveDark ? "Switch to Light mode" : "Switch to Dark mode", icon: effectiveDark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />, action: onToggleTheme },
    ];
    const models: PaletteItem[] = [];
    const sortedProviders = [
      ...providers.filter((p) => !p.beta),
      ...providers.filter((p) => p.beta),
    ];
    for (const p of sortedProviders) {
      for (const m of p.models) {
        const full = `${p.id}/${m}`;
        models.push({
          id: `model:${full}`,
          group: "Models",
          label: full,
          hint: p.saved ? "Saved" : p.anonymous ? "Anon" : p.beta ? "Beta" : "Sign in",
          icon: <ProviderAvatar id={p.id} name={p.name} size="xs" />,
          action: () => onStartChat(full),
        });
      }
    }
    const all = [...nav, ...models];
    const q = query.trim().toLowerCase();
    if (!q) return [...nav, ...models.slice(0, 10)];
    return all
      .filter((i) => i.label.toLowerCase().includes(q) || (i.hint ?? "").toLowerCase().includes(q))
      .slice(0, 24);
  }, [providers, query, effectiveDark, onNavigate, onStartChat, onToggleTheme]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  return (
    <Dialog open={open} onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent hideClose className="max-w-lg gap-0 overflow-hidden p-0 top-[20%] translate-y-0">
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <div className="flex items-center gap-2.5 border-b border-border px-3.5 h-11">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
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
            placeholder="Jump to page, action, or model…"
            className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            ESC
          </kbd>
        </div>

        <div className="max-h-[340px] overflow-y-auto p-1.5">
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              No matching pages or models.
            </div>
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
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                  idx === activeIdx
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span className="shrink-0">{item.icon}</span>
                <span className="flex-1 truncate font-medium text-foreground">{item.label}</span>
                {item.hint && (
                  <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                    {item.hint}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
