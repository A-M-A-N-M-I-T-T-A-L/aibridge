import React, { useState } from "react";
import {
  Activity,
  BookOpen,
  BrainCircuit,
  FolderCode,
  KeyRound,
  LayoutDashboard,
  Menu,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  RefreshCw,
  Search,
  Sun,
  TerminalSquare,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/StatusBadge";
import type { PageId, ThemeMode } from "@/lib/types";

interface NavItem {
  id: PageId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "Workspace",
    items: [
      { id: "overview", label: "Overview", icon: LayoutDashboard },
      { id: "chat", label: "Chat", icon: MessageSquare },
      { id: "files", label: "Files", icon: FolderCode },
      { id: "tasks", label: "Tasks", icon: TerminalSquare },
    ],
  },
  {
    label: "Extend",
    items: [
      { id: "memory", label: "Memory", icon: BrainCircuit },
      { id: "skills", label: "Skills", icon: BookOpen },
      { id: "mcp", label: "MCP", icon: Plug },
    ],
  },
  {
    label: "Gateway",
    items: [
      { id: "sessions", label: "Traffic", icon: Activity },
      { id: "settings", label: "Keys & Settings", icon: KeyRound },
    ],
  },
];

const PAGE_LABELS: Record<PageId, string> = {
  overview: "Overview",
  chat: "Chat",
  files: "Files",
  tasks: "Tasks",
  memory: "Memory",
  skills: "Skills",
  mcp: "MCP",
  sessions: "Traffic",
  settings: "Keys & Settings",
};

export function Shell({
  page,
  onNavigate,
  wsConnected,
  activeTasks,
  effectiveDark,
  themeMode,
  onToggleTheme,
  onOpenPalette,
  onRefresh,
  refreshing,
  children,
}: {
  page: PageId;
  onNavigate: (p: PageId) => void;
  wsConnected: boolean;
  activeTasks: number;
  effectiveDark: boolean;
  themeMode: ThemeMode;
  onToggleTheme: () => void;
  onOpenPalette: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  children: React.ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  const navContent = (isCompact: boolean) => (
    <div className="flex h-full flex-col justify-between p-2.5">
      <div className="flex min-h-0 flex-col gap-4">
        {/* Brand */}
        <div
          className={cn(
            "flex h-9 items-center",
            isCompact ? "justify-center" : "justify-between px-1.5",
          )}
        >
          <button
            type="button"
            onClick={() => onNavigate("overview")}
            className="flex items-center gap-2 text-left focus:outline-none"
            title="aibridge"
          >
            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <svg
                viewBox="0 0 24 24"
                className="size-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M5 19L12 5l7 14" />
                <path d="M8.5 14h7" />
              </svg>
            </span>
            {!isCompact && (
              <span className="text-[13.5px] font-semibold tracking-tight text-foreground">
                aibridge
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setMobileOpen(false)}
            className="lg:hidden rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Close sidebar"
          >
            <X className="size-4" />
          </button>
          {!isCompact && (
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="hidden lg:inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground transition-colors"
              title="Collapse sidebar"
              aria-label="Collapse sidebar"
            >
              <PanelLeftClose className="size-3.5" />
            </button>
          )}
        </div>

        {isCompact && (
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            className="hidden lg:inline-flex mx-auto size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground transition-colors"
            title="Expand sidebar"
            aria-label="Expand sidebar"
          >
            <PanelLeftOpen className="size-3.5" />
          </button>
        )}

        {/* Grouped Navigation */}
        <nav className="flex flex-col gap-4 overflow-y-auto" aria-label="Main navigation">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="flex flex-col gap-0.5">
              {!isCompact && (
                <div className="px-2 pb-1 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground/80">
                  {group.label}
                </div>
              )}
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = page === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onNavigate(item.id);
                      setMobileOpen(false);
                    }}
                    title={isCompact ? item.label : undefined}
                    className={cn(
                      "relative flex h-8 items-center gap-2 rounded-md px-2 text-[12.5px] font-medium transition-colors",
                      isCompact && "justify-center px-0",
                      active
                        ? "bg-card text-foreground shadow-xs border border-border"
                        : "border border-transparent text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3.5 shrink-0" />
                    {!isCompact && <span className="truncate">{item.label}</span>}
                    {item.id === "tasks" && activeTasks > 0 && (
                      <span
                        className={cn(
                          "inline-flex h-4 min-w-[16px] items-center justify-center rounded bg-primary px-1 font-mono text-[10px] font-medium text-primary-foreground tabular-nums",
                          isCompact ? "absolute -top-0.5 -right-0.5" : "ml-auto",
                        )}
                      >
                        {activeTasks}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
      </div>

      {/* Footer status */}
      <div className="flex flex-col gap-1 border-t border-sidebar-border pt-2.5">
        <div
          className={cn(
            "flex h-7 items-center gap-2 rounded-md px-2 text-[11.5px] text-muted-foreground",
            isCompact && "justify-center px-0",
          )}
          title={wsConnected ? "WebSocket connected" : "WebSocket disconnected"}
        >
          <StatusDot kind={wsConnected ? "ready" : "neutral"} />
          {!isCompact && (
            <span className="truncate font-mono text-[11px]">
              {wsConnected ? "stream live" : "stream offline"}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onToggleTheme}
          className={cn(
            "flex h-7 items-center gap-2 rounded-md px-2 text-[11.5px] font-medium text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground transition-colors",
            isCompact && "justify-center px-0",
          )}
          title={`Theme: ${themeMode}`}
        >
          {effectiveDark ? <Sun className="size-3.5 shrink-0" /> : <Moon className="size-3.5 shrink-0" />}
          {!isCompact && <span>{effectiveDark ? "Light mode" : "Dark mode"}</span>}
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-full w-full overflow-hidden bg-background">
      {/* Desktop sidebar */}
      <aside
        className={cn(
          "hidden lg:flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-150",
          collapsed ? "w-[54px]" : "w-[216px]",
        )}
      >
        {navContent(collapsed)}
      </aside>

      {/* Mobile slide-over */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-black/40" onClick={() => setMobileOpen(false)} />
          <aside className="relative z-10 flex w-[224px] flex-col border-r border-sidebar-border bg-sidebar shadow-lg">
            {navContent(false)}
          </aside>
        </div>
      )}

      {/* Main area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top bar */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-3 sm:px-5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Button
              variant="outline"
              size="icon-sm"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden"
              aria-label="Open menu"
            >
              <Menu className="size-4" />
            </Button>

            <span className="hidden sm:inline text-xs font-medium text-foreground">
              {PAGE_LABELS[page]}
            </span>

            <span className="hidden sm:inline text-border">/</span>

            <button
              type="button"
              onClick={onOpenPalette}
              className="flex h-7 w-full max-w-xs items-center gap-2 rounded-md border border-border bg-background px-2.5 text-xs text-muted-foreground transition-colors hover:border-ring/40 hover:text-foreground"
            >
              <Search className="size-3 shrink-0" />
              <span className="flex-1 truncate text-left">Jump to page or model…</span>
              <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground">
                Ctrl K
              </kbd>
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span className="hidden md:inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 h-7 font-mono text-[11px] text-muted-foreground">
              <StatusDot kind={wsConnected ? "ready" : "neutral"} />
              <span>{wsConnected ? "Connected" : "Offline"}</span>
            </span>

            <Button
              variant="outline"
              size="icon-sm"
              onClick={onRefresh}
              title="Refresh"
              aria-label="Refresh"
            >
              <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            </Button>

            <Button
              variant="outline"
              size="icon-sm"
              onClick={onToggleTheme}
              title={effectiveDark ? "Light mode" : "Dark mode"}
              aria-label="Toggle theme"
            >
              {effectiveDark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
            </Button>
          </div>
        </header>

        {/* Page body */}
        <main
          className={cn(
            "min-h-0 flex-1",
            page === "chat"
              ? "flex flex-col overflow-hidden"
              : "overflow-y-auto px-4 py-4 sm:px-6 sm:py-5",
          )}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
