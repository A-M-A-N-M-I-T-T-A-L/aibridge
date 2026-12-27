import React, { useState } from "react";
import {
  Activity,
  Bell,
  FolderCode,
  LayoutDashboard,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Sun,
  TerminalSquare,
  X,
} from "lucide-react";
import { cn } from "../lib/format";
import type { PageId, ThemeMode } from "../lib/types";

const NAV_ITEMS: Array<{ id: PageId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "chat", label: "AI Chat", icon: Sparkles },
  { id: "files", label: "Files", icon: FolderCode },
  { id: "tasks", label: "Tasks", icon: TerminalSquare },
  { id: "sessions", label: "Traffic", icon: Activity },
  { id: "settings", label: "Connect", icon: Settings },
];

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
    <div className="flex h-full flex-col justify-between py-4 px-3">
      <div className="flex flex-col gap-5">
        {/* Brand mark */}
        <div className={cn("flex items-center", isCompact ? "justify-center" : "justify-between px-1")}>
          <button
            type="button"
            onClick={() => onNavigate("overview")}
            className="flex items-center gap-2.5 text-left focus:outline-none group"
            title="aibridge"
          >
            <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--accent)] text-white shadow-[0_6px_16px_-6px_rgba(79,110,247,0.7)] shrink-0">
              <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2">
                <circle cx="12" cy="12" r="3" />
                <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" strokeLinecap="round" />
              </svg>
            </span>
            {!isCompact && (
              <div className="min-w-0">
                <div className="text-[15px] font-semibold tracking-tight text-[var(--text)] leading-tight">
                  aibridge
                </div>
                <div className="text-[11px] text-[var(--text-faint)] leading-tight">
                  Local AI Gateway
                </div>
              </div>
            )}
          </button>
          <button
            type="button"
            onClick={() => setMobileOpen(false)}
            className="lg:hidden rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-hover)]"
            aria-label="Close sidebar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Collapse rail toggle */}
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className={cn(
            "hidden lg:flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] transition-colors",
            isCompact ? "justify-center" : "justify-between",
          )}
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        >
          {!isCompact && <span>Collapse</span>}
          {isCompact ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-3.5 w-3.5" />}
        </button>

        {/* Primary nav */}
        <nav className="flex flex-col gap-1.5" aria-label="Main navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = page === item.id;
            const isSpark = item.id === "chat";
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
                  "group relative flex items-center gap-3 rounded-xl px-3 py-2.5 text-[13.5px] font-medium transition-all",
                  isCompact && "justify-center px-0",
                  active
                    ? "bg-[var(--accent)] text-white shadow-[0_6px_18px_-6px_rgba(79,110,247,0.65)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]",
                )}
              >
                <Icon
                  className={cn(
                    "h-[18px] w-[18px] shrink-0",
                    active
                      ? "text-white"
                      : isSpark
                        ? "text-[#c058e8]"
                        : "text-[var(--text-muted)] group-hover:text-[var(--text)]",
                  )}
                />
                {!isCompact && <span className="truncate">{item.label}</span>}
                {item.id === "tasks" && activeTasks > 0 && (
                  <span
                    className={cn(
                      "inline-flex items-center justify-center rounded-full text-[10px] font-bold min-w-[18px] h-[18px] px-1",
                      isCompact ? "absolute -top-1 -right-1" : "ml-auto",
                      active ? "bg-white/25 text-white" : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
                    )}
                  >
                    {activeTasks}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Bottom status / theme */}
      <div className="flex flex-col gap-2 pt-3 border-t border-[var(--border)]">
        <div
          className={cn(
            "flex items-center gap-2 rounded-xl px-2.5 py-2 text-[11.5px] font-medium bg-[var(--surface-subtle)]",
            isCompact && "justify-center px-0",
          )}
          title={wsConnected ? "Live WebSocket connected" : "WebSocket disconnected (polling fallback)"}
        >
          <span
            className={cn(
              "h-2 w-2 rounded-full shrink-0",
              wsConnected ? "bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.2)]" : "bg-slate-400",
            )}
          />
          {!isCompact && (
            <span className="text-[var(--text-muted)] truncate">
              {wsConnected ? "Live stream" : "Offline"}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onToggleTheme}
          className={cn(
            "flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] transition-colors",
            isCompact && "justify-center px-0",
          )}
          title={`Theme: ${themeMode} (click to switch)`}
        >
          {effectiveDark ? <Sun className="h-4 w-4 shrink-0" /> : <Moon className="h-4 w-4 shrink-0" />}
          {!isCompact && <span>{effectiveDark ? "Light mode" : "Dark mode"}</span>}
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--canvas)]">
      {/* Desktop sidebar */}
      <aside
        className={cn(
          "hidden lg:flex shrink-0 flex-col bg-[var(--sidebar)] border-r border-[var(--border)] transition-[width] duration-200",
          collapsed ? "w-[72px]" : "w-[220px]",
        )}
      >
        {navContent(collapsed)}
      </aside>

      {/* Mobile slide-over */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-slate-950/45 backdrop-blur-[1px]" onClick={() => setMobileOpen(false)} />
          <aside className="relative z-10 flex w-[236px] flex-col bg-[var(--sidebar)] border-r border-[var(--border)] shadow-2xl">
            {navContent(false)}
          </aside>
        </div>
      )}

      {/* Main area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top bar */}
        <header className="flex h-16 shrink-0 items-center justify-between gap-4 border-b border-[var(--border)] bg-[var(--canvas)]/90 px-4 sm:px-6 backdrop-blur-sm">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] p-2 text-[var(--text-muted)]"
              aria-label="Open menu"
            >
              <Menu className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={onOpenPalette}
              className="flex w-full max-w-md items-center gap-2.5 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm text-[var(--text-faint)] shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-[var(--border-strong)] transition-colors"
            >
              <Search className="h-4 w-4 shrink-0 text-[var(--text-faint)]" />
              <span className="truncate flex-1 text-left">Search providers, models, files…</span>
              <kbd className="hidden sm:inline-flex items-center rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                ⌘K
              </kbd>
            </button>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span
              className={cn(
                "hidden sm:inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium",
                wsConnected
                  ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)]",
              )}
            >
              <span
                className={cn("h-1.5 w-1.5 rounded-full", wsConnected ? "bg-emerald-500" : "bg-slate-400")}
              />
              {wsConnected ? "Live" : "Offline"}
            </span>

            <button
              type="button"
              onClick={onRefresh}
              className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-subtle)] transition-colors"
              title="Refresh data"
              aria-label="Refresh data"
            >
              <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} />
            </button>

            <button
              type="button"
              onClick={onToggleTheme}
              className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-subtle)] transition-colors"
              title={effectiveDark ? "Switch to light mode" : "Switch to dark mode"}
              aria-label="Toggle theme"
            >
              {effectiveDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            <button
              type="button"
              onClick={() => onNavigate("sessions")}
              className="relative inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-subtle)] transition-colors"
              title="Activity & Traffic"
              aria-label="Activity & Traffic"
            >
              <Bell className="h-4 w-4" />
              {wsConnected && (
                <span className="absolute top-1.5 right-2 h-1.5 w-1.5 rounded-full bg-rose-500" />
              )}
            </button>
          </div>
        </header>

        {/* Page body */}
        <main
          className={cn(
            "min-h-0 flex-1",
            page === "chat" ? "flex flex-col overflow-hidden" : "overflow-y-auto px-4 py-5 sm:px-6 lg:px-7",
          )}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
