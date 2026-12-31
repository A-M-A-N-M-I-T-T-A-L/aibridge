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
import { StatusDot } from "@/components/StatusBadge";
import type { PageId, ThemeMode } from "@/lib/types";

interface NavItem {
  id: PageId;
  label: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  tileClass?: string; // max 4 color tiles per unslop-dashboard
}

const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "Workspace",
    items: [
      { id: "overview", label: "Overview", icon: LayoutDashboard, tileClass: "nav-tile-blue" },
      { id: "chat", label: "Chat", icon: MessageSquare, tileClass: "nav-tile-dark" },
      { id: "files", label: "Files", icon: FolderCode },
      { id: "tasks", label: "Tasks", icon: TerminalSquare, tileClass: "nav-tile-green" },
    ],
  },
  {
    label: "Extend",
    items: [
      { id: "memory", label: "Memory", icon: BrainCircuit, tileClass: "nav-tile-orange" },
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
    <div className="flex h-full flex-col justify-between px-3 py-4">
      <div className="flex min-h-0 flex-col gap-5">
        {/* Brand */}
        <div
          className={cn(
            "flex h-7 items-center",
            isCompact ? "justify-center" : "justify-between px-2",
          )}
        >
          <button
            type="button"
            onClick={() => onNavigate("overview")}
            className="flex items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-[6px]"
            title="aibridge"
          >
            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] bg-foreground text-background">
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
              <span className="text-[15.5px] font-semibold tracking-[-0.02em] text-foreground">
                aibridge
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setMobileOpen(false)}
            className="lg:hidden rounded-[6px] p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
            aria-label="Close sidebar"
          >
            <X className="size-4" strokeWidth={1.6} />
          </button>
          {!isCompact && (
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="hidden lg:inline-flex size-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-sidebar-accent hover:text-foreground transition-colors"
              title="Collapse sidebar"
              aria-label="Collapse sidebar"
            >
              <PanelLeftClose className="size-3.5" strokeWidth={1.6} />
            </button>
          )}
        </div>

        {isCompact && (
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            className="hidden lg:inline-flex mx-auto size-7 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-sidebar-accent hover:text-foreground transition-colors"
            title="Expand sidebar"
            aria-label="Expand sidebar"
          >
            <PanelLeftOpen className="size-3.5" strokeWidth={1.6} />
          </button>
        )}

        {/* Navigation — sentence-case grey group labels per unslop-dashboard */}
        <nav className="flex flex-col gap-4 overflow-y-auto" aria-label="Main navigation">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="flex flex-col gap-0.5">
              {!isCompact && (
                <div className="px-2 pb-1.5 text-[12.5px] font-medium text-muted-foreground">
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
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      onNavigate(item.id);
                      setMobileOpen(false);
                    }}
                    title={isCompact ? item.label : undefined}
                    className={cn(
                      "relative flex h-[34px] items-center gap-2 rounded-[6px] px-2 text-[14px] font-medium transition-colors",
                      isCompact && "justify-center px-0",
                      active
                        ? "bg-sidebar-row-active text-foreground"
                        : "text-foreground/85 hover:bg-sidebar-accent hover:text-foreground",
                    )}
                  >
                    {item.tileClass ? (
                      <span className={cn("nav-tile", item.tileClass)}>
                        <Icon strokeWidth={1.75} />
                      </span>
                    ) : (
                      <Icon
                        className={cn(
                          "size-[17px] shrink-0",
                          active ? "text-foreground" : "text-muted-foreground",
                        )}
                        strokeWidth={1.55}
                      />
                    )}
                    {!isCompact && <span className="truncate">{item.label}</span>}
                    {item.id === "tasks" && activeTasks > 0 && (
                      <span
                        className={cn(
                          "text-[12px] font-normal text-muted-foreground tabular-nums",
                          isCompact
                            ? "absolute -top-0.5 -right-0.5 inline-flex size-4 items-center justify-center rounded-full bg-primary text-[10px] font-medium text-primary-foreground"
                            : "ml-auto",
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

      {/* Footer status card (white, 10px radius, slightly darker bottom border) */}
      <div className="pt-4">
        <div
          className={cn(
            "flex items-center gap-2 rounded-[10px] border border-[var(--line-soft)] border-b-[var(--line-deep)] bg-card px-2.5 py-2 shadow-raise",
            isCompact && "justify-center px-1.5",
          )}
        >
          <StatusDot kind={wsConnected ? "ready" : "neutral"} />
          {!isCompact && (
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] font-medium text-foreground">
                {wsConnected ? "Stream live" : "Stream offline"}
              </div>
              <div className="truncate text-[11px] text-muted-foreground">
                Local daemon
              </div>
            </div>
          )}
          {!isCompact && (
            <button
              type="button"
              onClick={onToggleTheme}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              title={`Theme: ${themeMode} (click to toggle)`}
              aria-label="Toggle theme"
            >
              {effectiveDark ? (
                <Sun className="size-3.5" strokeWidth={1.6} />
              ) : (
                <Moon className="size-3.5" strokeWidth={1.6} />
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex h-full w-full overflow-hidden bg-background">
      {/* Desktop sidebar — soft warm-to-cool tint, hairline border only in dark mode */}
      <aside
        className={cn(
          "hidden lg:flex shrink-0 flex-col bg-sidebar-tinted dark:border-r dark:border-sidebar-border transition-[width] duration-150",
          collapsed ? "w-[62px]" : "w-[238px]",
        )}
      >
        {navContent(collapsed)}
      </aside>

      {/* Mobile slide-over */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-black/40" onClick={() => setMobileOpen(false)} />
          <aside className="relative z-10 flex w-[248px] flex-col bg-sidebar-tinted border-r border-sidebar-border">
            {navContent(false)}
          </aside>
        </div>
      )}

      {/* Main area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
        {/* Top bar — 56px, breadcrumb left, filled borderless search right, plain ghost actions */}
        <header className="flex h-[56px] shrink-0 items-center gap-2 sm:gap-3 border-b border-border bg-background px-3 sm:px-6">
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden inline-flex size-8 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label="Open menu"
            >
              <Menu className="size-[18px]" strokeWidth={1.6} />
            </button>

            <div className="flex items-center gap-2 text-[13px] whitespace-nowrap">
              <span className="hidden sm:inline text-muted-foreground">aibridge</span>
              <span className="hidden sm:inline text-muted-foreground/50">/</span>
              <span className="font-medium text-foreground">{PAGE_LABELS[page]}</span>
            </div>
          </div>

          <button
            type="button"
            onClick={onOpenPalette}
            className="ml-auto flex h-8 min-w-0 flex-1 max-w-[160px] sm:max-w-[260px] items-center gap-2 rounded-[6px] bg-field pl-2.5 pr-1.5 text-[12.5px] text-muted-foreground transition-colors hover:text-foreground"
          >
            <Search className="size-3.5 shrink-0" strokeWidth={1.6} />
            <span className="flex-1 truncate text-left">
              <span className="sm:hidden">Search…</span>
              <span className="hidden sm:inline">Search pages or models…</span>
            </span>
            <kbd className="hidden sm:inline-flex shrink-0 items-center rounded-[4px] bg-card px-1.5 py-[3px] text-[10px] font-medium leading-none text-muted-foreground shadow-raise">
              Ctrl K
            </kbd>
          </button>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onRefresh}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] px-2 text-[12.5px] font-medium text-foreground hover:bg-accent transition-colors"
              title="Refresh"
              aria-label="Refresh"
            >
              <RefreshCw
                className={cn("size-3.5 text-muted-foreground", refreshing && "animate-spin")}
                strokeWidth={1.65}
              />
              <span className="hidden md:inline">Refresh</span>
            </button>

            <button
              type="button"
              onClick={onToggleTheme}
              className="inline-flex size-8 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              title={effectiveDark ? "Light mode" : "Dark mode"}
              aria-label="Toggle theme"
            >
              {effectiveDark ? (
                <Sun className="size-4" strokeWidth={1.6} />
              ) : (
                <Moon className="size-4" strokeWidth={1.6} />
              )}
            </button>
          </div>
        </header>

        {/* Page body */}
        <main
          className={cn(
            "min-h-0 flex-1",
            page === "chat"
              ? "flex flex-col overflow-hidden"
              : "overflow-y-auto px-4 py-5 sm:px-6 sm:py-6",
          )}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
