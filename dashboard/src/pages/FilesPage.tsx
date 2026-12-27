import React, { useCallback, useEffect, useState } from "react";
import {
  Check,
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  RefreshCw,
  Save,
  Search,
  X,
} from "lucide-react";
import { api } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { FileEntry, ProjectRecord, SearchMatch } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export function FilesPage({
  projects,
  activeProjectId,
  onSelectProjectId,
  initialRoot,
  onRootChange,
}: {
  projects: ProjectRecord[];
  activeProjectId: string | null;
  onSelectProjectId: (id: string | null) => void;
  initialRoot: string;
  onRootChange: (root: string) => void;
}) {
  const [rootInput, setRootInput] = useState(initialRoot);
  const [activeRoot, setActiveRoot] = useState(initialRoot);
  const [currentDir, setCurrentDir] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchMatch[] | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [loadingList, setLoadingList] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const selectedProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const loadDir = useCallback(
    async (dir = "") => {
      setLoadingList(true);
      try {
        const res = await api.files(dir, 1, activeProjectId);
        const list = (res.entries ?? res.files ?? []).slice();
        list.sort((a, b) => {
          const ad = a.type === "dir" || a.type === "directory" ? 0 : 1;
          const bd = b.type === "dir" || b.type === "directory" ? 0 : 1;
          if (ad !== bd) return ad - bd;
          return a.name.localeCompare(b.name);
        });
        setEntries(list);
        setCurrentDir(dir);
        if (res.root) {
          setActiveRoot(res.root);
          setRootInput(res.root);
        }
      } catch (e) {
        setStatus({ kind: "error", text: (e as Error).message });
      } finally {
        setLoadingList(false);
      }
    },
    [activeProjectId],
  );

  useEffect(() => {
    setSelectedPath(null);
    setContent("");
    setSavedContent("");
    setSearchResults(null);
    if (selectedProject) {
      setActiveRoot(selectedProject.root);
      setRootInput(selectedProject.root);
    } else if (initialRoot) {
      setActiveRoot(initialRoot);
      setRootInput(initialRoot);
    }
    loadDir("");
  }, [activeProjectId, selectedProject?.root, initialRoot, loadDir]);

  const openFile = useCallback(
    async (filePath: string) => {
      setLoadingFile(true);
      setStatus(null);
      try {
        const res = await api.readFile(filePath, activeProjectId);
        setSelectedPath(res.path);
        setContent(res.content);
        setSavedContent(res.content);
      } catch (e) {
        setStatus({ kind: "error", text: (e as Error).message });
      } finally {
        setLoadingFile(false);
      }
    },
    [activeProjectId],
  );

  const handleSave = useCallback(async () => {
    if (!selectedPath) return;
    setSaving(true);
    try {
      const res = await api.writeFile(selectedPath, content, activeProjectId);
      setSavedContent(content);
      setStatus({
        kind: "ok",
        text: `Saved ${res.path} (${formatBytes(res.bytes ?? content.length)})`,
      });
      loadDir(currentDir);
    } catch (e) {
      setStatus({ kind: "error", text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }, [selectedPath, content, activeProjectId, currentDir, loadDir]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && selectedPath) {
        e.preventDefault();
        handleSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedPath, handleSave]);

  const handleChangeRoot = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (selectedProject) {
        const res = await api.updateProject(selectedProject.id, { root: rootInput.trim() });
        setActiveRoot(res.project.root);
        setRootInput(res.project.root);
        setStatus({ kind: "ok", text: `Updated project root to ${res.project.root}` });
      } else {
        const res = await api.setWorkspace(rootInput.trim());
        setActiveRoot(res.root);
        setRootInput(res.root);
        onRootChange(res.root);
        setStatus({ kind: "ok", text: `Workspace set to ${res.root}` });
      }
      setSearchResults(null);
      setSelectedPath(null);
      setContent("");
      setSavedContent("");
      loadDir("");
    } catch (err) {
      setStatus({ kind: "error", text: (err as Error).message });
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    try {
      const res = await api.searchFiles(q, currentDir, activeProjectId);
      setSearchResults(res.matches ?? []);
    } catch (err) {
      setStatus({ kind: "error", text: (err as Error).message });
    }
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    const p = newFilePath.trim();
    if (!p) return;
    try {
      await api.writeFile(p, "", activeProjectId);
      setNewFileOpen(false);
      setNewFilePath("");
      await loadDir(currentDir);
      await openFile(p);
      setStatus({ kind: "ok", text: `Created ${p}` });
    } catch (err) {
      setStatus({ kind: "error", text: (err as Error).message });
    }
  };

  const dirty = selectedPath !== null && content !== savedContent;
  const parentDir = currentDir.includes("/")
    ? currentDir.slice(0, currentDir.lastIndexOf("/"))
    : currentDir.includes("\\")
      ? currentDir.slice(0, currentDir.lastIndexOf("\\"))
      : "";

  return (
    <div className="mx-auto flex h-full max-w-[1440px] flex-col gap-4 pb-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">Files</h1>
          <p className="text-xs text-muted-foreground">
            Browse and edit files within the active project root (secret files excluded).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={activeProjectId ?? ""}
            onChange={(e) => onSelectProjectId(e.target.value || null)}
            className="h-8 rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <option value="">Default workspace</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                Project: {p.name}
              </option>
            ))}
          </select>

          <form onSubmit={handleChangeRoot} className="flex items-center gap-1.5">
            <Input
              value={rootInput}
              onChange={(e) => setRootInput(e.target.value)}
              placeholder="Root folder path…"
              className="w-60 sm:w-72 font-mono text-xs"
            />
            <Button type="submit" variant="outline" size="sm">
              Set root
            </Button>
          </form>
        </div>
      </div>

      {status && (
        <div
          className={`flex items-center justify-between rounded-md border px-3 py-2 text-xs ${
            status.kind === "ok"
              ? "border-emerald-500/25 bg-emerald-500/5 text-emerald-700 dark:text-emerald-400"
              : "border-rose-500/25 bg-rose-500/5 text-rose-700 dark:text-rose-400"
          }`}
        >
          <span className="flex items-center gap-1.5">
            {status.kind === "ok" ? <Check className="size-3.5" /> : <X className="size-3.5" />}
            {status.text}
          </span>
          <button type="button" onClick={() => setStatus(null)} aria-label="Dismiss">
            <X className="size-3.5" />
          </button>
        </div>
      )}

      <div className="grid min-h-[540px] flex-1 grid-cols-1 gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
        {/* Tree sidebar */}
        <Card className="flex min-h-0 flex-col overflow-hidden">
          <div className="space-y-2 border-b border-border p-3">
            <div className="flex items-center gap-1.5">
              <form onSubmit={handleSearch} className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search text…"
                  className="pl-8"
                />
              </form>
              <Button
                variant="outline"
                size="icon-sm"
                onClick={() => setNewFileOpen((v) => !v)}
                title="New file"
              >
                <FilePlus2 className="size-3.5" />
              </Button>
              <Button
                variant="outline"
                size="icon-sm"
                onClick={() => {
                  setSearchResults(null);
                  loadDir(currentDir);
                }}
                title="Refresh"
              >
                <RefreshCw className={cn("size-3.5", loadingList && "animate-spin")} />
              </Button>
            </div>

            {newFileOpen && (
              <form onSubmit={handleCreateFile} className="flex items-center gap-1.5">
                <Input
                  autoFocus
                  value={newFilePath}
                  onChange={(e) => setNewFilePath(e.target.value)}
                  placeholder={currentDir ? `${currentDir}/new.ts` : "path/to/file.ts"}
                  className="h-7 flex-1 font-mono text-xs"
                />
                <Button type="submit" size="xs">
                  Add
                </Button>
              </form>
            )}

            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span className="truncate font-mono" title={activeRoot}>
                /{currentDir || "."}
              </span>
              {currentDir && (
                <button
                  type="button"
                  onClick={() => loadDir(parentDir)}
                  className="shrink-0 font-medium text-foreground hover:underline"
                >
                  Up
                </button>
              )}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {searchResults !== null ? (
              <div className="space-y-0.5">
                <div className="flex items-center justify-between px-2 py-1 text-[11px] text-muted-foreground tabular-nums">
                  <span>{searchResults.length} matches</span>
                  <button
                    type="button"
                    onClick={() => setSearchResults(null)}
                    className="font-medium text-foreground hover:underline"
                  >
                    Clear
                  </button>
                </div>
                {searchResults.map((m, idx) => (
                  <button
                    key={`${m.path}:${m.line}:${idx}`}
                    type="button"
                    onClick={() => openFile(m.path)}
                    className="flex w-full flex-col rounded-md px-2 py-1.5 text-left hover:bg-muted"
                  >
                    <span className="truncate font-mono text-[11px] font-medium text-foreground">
                      {m.path}:{m.line}
                    </span>
                    <span className="truncate font-mono text-[10.5px] text-muted-foreground">
                      {m.text}
                    </span>
                  </button>
                ))}
                {searchResults.length === 0 && (
                  <div className="py-6 text-center text-xs text-muted-foreground">No matches.</div>
                )}
              </div>
            ) : (
              <div className="space-y-0.5">
                {entries.map((entry) => {
                  const isDir = entry.type === "dir" || entry.type === "directory";
                  const rel = entry.path || (currentDir ? `${currentDir}/${entry.name}` : entry.name);
                  const active = selectedPath === rel;
                  return (
                    <button
                      key={rel}
                      type="button"
                      onClick={() => (isDir ? loadDir(rel) : openFile(rel))}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                        active
                          ? "bg-muted font-medium text-foreground"
                          : "text-foreground hover:bg-muted/60",
                      )}
                    >
                      {isDir ? (
                        <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileCode2 className="size-3.5 shrink-0 text-muted-foreground/70" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                      {!isDir && entry.size !== undefined && (
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                          {formatBytes(entry.size)}
                        </span>
                      )}
                    </button>
                  );
                })}
                {!loadingList && entries.length === 0 && (
                  <div className="py-8 text-center text-xs text-muted-foreground">Empty directory.</div>
                )}
              </div>
            )}
          </div>
        </Card>

        {/* Editor pane */}
        <Card className="flex min-h-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <Folder className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-mono text-xs font-medium text-foreground">
                {selectedPath ?? "No file selected"}
              </span>
              {dirty && <Badge variant="warning">Unsaved</Badge>}
            </div>
            {selectedPath && (
              <Button size="xs" disabled={saving || !dirty} onClick={handleSave}>
                <Save />
                <span>{saving ? "Saving…" : "Save"}</span>
              </Button>
            )}
          </div>

          {!selectedPath ? (
            <div className="flex flex-1 flex-col items-center justify-center p-10 text-center">
              <FileCode2 className="size-8 text-muted-foreground/50" />
              <p className="mt-3 text-sm font-medium text-foreground">Open a file</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Select a file from the tree, search text, or create a new file. Press Ctrl+S to save.
              </p>
            </div>
          ) : loadingFile ? (
            <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
              Loading {selectedPath}…
            </div>
          ) : (
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              spellCheck={false}
              className="min-h-0 flex-1 resize-none bg-background p-4 font-mono text-[12.5px] leading-relaxed text-foreground focus:outline-none"
            />
          )}
        </Card>
      </div>
    </div>
  );
}
