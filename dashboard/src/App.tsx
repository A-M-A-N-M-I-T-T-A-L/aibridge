import React, { useCallback, useEffect, useRef, useState } from "react";
import { api, getWsUrl } from "@/lib/api";
import type {
  ActivityEvent,
  OverviewResponse,
  PageId,
  ProjectRecord,
  ThemeMode,
} from "@/lib/types";
import { Shell } from "@/components/Shell";
import { CommandPalette } from "@/components/CommandPalette";
import { OverviewPage } from "@/pages/OverviewPage";
import { ChatPage } from "@/pages/ChatPage";
import { FilesPage } from "@/pages/FilesPage";
import { TasksPage } from "@/pages/TasksPage";
import { MemoryPage } from "@/pages/MemoryPage";
import { SkillsPage } from "@/pages/SkillsPage";
import { McpPage } from "@/pages/McpPage";
import { SessionsPage } from "@/pages/SessionsPage";
import { SettingsPage } from "@/pages/SettingsPage";

const THEME_KEY = "aibridge-theme";

function readInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch {
    /* ignore */
  }
  return "system";
}

function readInitialPage(): PageId {
  try {
    const hash = window.location.hash.replace(/^#\/?/, "").trim();
    if (
      hash === "overview" ||
      hash === "chat" ||
      hash === "files" ||
      hash === "tasks" ||
      hash === "memory" ||
      hash === "skills" ||
      hash === "mcp" ||
      hash === "sessions" ||
      hash === "settings"
    ) {
      return hash;
    }
  } catch {
    /* ignore */
  }
  return "overview";
}

export function App() {
  const [page, setPage] = useState<PageId>(readInitialPage);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [liveEvents, setLiveEvents] = useState<ActivityEvent[]>([]);
  const [lastEvent, setLastEvent] = useState<ActivityEvent | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [activeTasks, setActiveTasks] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [chatModel, setChatModel] = useState<string>("auto");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [themeMode, setThemeMode] = useState<ThemeMode>(readInitialTheme);
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== "undefined"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );
  const wsRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const effectiveDark = themeMode === "dark" || (themeMode === "system" && systemDark);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", effectiveDark);
  }, [effectiveDark]);

  const handleSetTheme = useCallback((mode: ThemeMode) => {
    setThemeMode(mode);
    try {
      localStorage.setItem(THEME_KEY, mode);
    } catch {
      /* ignore */
    }
  }, []);

  const handleToggleTheme = useCallback(() => {
    handleSetTheme(effectiveDark ? "light" : "dark");
  }, [effectiveDark, handleSetTheme]);

  const handleNavigate = useCallback((p: PageId) => {
    setPage(p);
    try {
      window.location.hash = p === "overview" ? "" : `#/${p}`;
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    const onHash = () => setPage(readInitialPage());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const refreshProjects = useCallback(async () => {
    try {
      const res = await api.projects();
      setProjects(res.projects ?? []);
      if (res.activeWorkspaceRoot) setWorkspaceRoot(res.activeWorkspaceRoot);
    } catch {
      /* ignore */
    }
  }, []);

  const refreshOverview = useCallback(async () => {
    setRefreshing(true);
    try {
      const data = await api.overview();
      setOverview(data);
      setActiveTasks(data.counts.activeTasks ?? 0);
      if (data.workspaceRoot) setWorkspaceRoot(data.workspaceRoot);
    } catch {
      /* keep previous state */
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    refreshOverview();
    refreshProjects();
    const timer = setInterval(refreshOverview, 15_000);
    return () => clearInterval(timer);
  }, [refreshOverview, refreshProjects]);

  useEffect(() => {
    let disposed = false;
    let attempt = 0;

    const connect = () => {
      if (disposed) return;
      try {
        const ws = new WebSocket(getWsUrl());
        wsRef.current = ws;
        ws.onopen = () => {
          attempt = 0;
          if (!disposed) setWsConnected(true);
        };
        ws.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(String(ev.data)) as ActivityEvent;
            if (!parsed || !parsed.type) return;
            setLastEvent(parsed);
            setLiveEvents((prev) => [parsed, ...prev].slice(0, 120));
            if (parsed.type === "task.started" || parsed.type === "task.finished") {
              refreshOverview();
            }
          } catch {
            /* ignore malformed */
          }
        };
        ws.onclose = () => {
          if (disposed) return;
          setWsConnected(false);
          const delay = Math.min(10_000, 1000 * Math.pow(1.6, attempt++));
          wsRetryRef.current = setTimeout(connect, delay);
        };
        ws.onerror = () => {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        };
      } catch {
        setWsConnected(false);
        const delay = Math.min(10_000, 1500 * Math.pow(1.6, attempt++));
        wsRetryRef.current = setTimeout(connect, delay);
      }
    };

    connect();
    return () => {
      disposed = true;
      if (wsRetryRef.current) clearTimeout(wsRetryRef.current);
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          /* ignore */
        }
      }
    };
  }, [refreshOverview]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const handleStartChat = useCallback(
    (modelId: string) => {
      setChatModel(modelId || "auto");
      handleNavigate("chat");
    },
    [handleNavigate],
  );

  const providers = overview?.providers ?? [];

  return (
    <>
      <Shell
        page={page}
        onNavigate={handleNavigate}
        wsConnected={wsConnected}
        activeTasks={activeTasks}
        effectiveDark={effectiveDark}
        themeMode={themeMode}
        onToggleTheme={handleToggleTheme}
        onOpenPalette={() => setPaletteOpen(true)}
        onRefresh={() => {
          refreshOverview();
          refreshProjects();
        }}
        refreshing={refreshing}
      >
        {page === "overview" && (
          <OverviewPage
            overview={overview}
            liveEvents={liveEvents}
            effectiveDark={effectiveDark}
            onRefresh={refreshOverview}
            onStartChat={handleStartChat}
            onNavigate={handleNavigate}
          />
        )}
        {page === "chat" && (
          <ChatPage
            providers={providers}
            projects={projects}
            onProjectsChange={setProjects}
            activeProjectId={activeProjectId}
            onSelectProjectId={setActiveProjectId}
            initialModel={chatModel}
            workspaceRoot={workspaceRoot}
            onWorkspaceChange={setWorkspaceRoot}
            onRefreshOverview={refreshOverview}
          />
        )}
        {page === "files" && (
          <FilesPage
            projects={projects}
            activeProjectId={activeProjectId}
            onSelectProjectId={setActiveProjectId}
            initialRoot={workspaceRoot}
            onRootChange={setWorkspaceRoot}
          />
        )}
        {page === "tasks" && (
          <TasksPage
            projects={projects}
            activeProjectId={activeProjectId}
            onSelectProjectId={setActiveProjectId}
            lastEvent={lastEvent}
            onTasksChange={setActiveTasks}
          />
        )}
        {page === "memory" && (
          <MemoryPage
            projects={projects}
            activeProjectId={activeProjectId}
            onSelectProjectId={setActiveProjectId}
          />
        )}
        {page === "skills" && (
          <SkillsPage
            projects={projects}
            activeProjectId={activeProjectId}
            onSelectProjectId={setActiveProjectId}
          />
        )}
        {page === "mcp" && <McpPage projects={projects} />}
        {page === "sessions" && <SessionsPage liveEvents={liveEvents} />}
        {page === "settings" && (
          <SettingsPage
            themeMode={themeMode}
            onSetTheme={handleSetTheme}
            defaultModel={chatModel}
          />
        )}
      </Shell>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        providers={providers}
        effectiveDark={effectiveDark}
        onNavigate={handleNavigate}
        onStartChat={handleStartChat}
        onToggleTheme={handleToggleTheme}
      />
    </>
  );
}
export default App;
