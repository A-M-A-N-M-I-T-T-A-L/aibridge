import React, { useCallback, useEffect, useState } from "react";
import {
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  RefreshCw,
  Save,
  Search,
  Check,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { cn, formatBytes } from "../lib/format";
import type { FileEntry, SearchMatch } from "../lib/types";

export function FilesPage({
  initialRoot,
  onRootChange,
}: {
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

  useEffect(() => {
    if (initialRoot && !activeRoot) {
      setActiveRoot(initialRoot);
      setRootInput(initialRoot);
    }
  }, [initialRoot, activeRoot]);

  const loadDir = useCallback(async (dir = "") => {
    setLoadingList(true);
    try {
      const res = await api.files(dir, 1);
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
  }, []);

  useEffect(() => {
    api
      .workspace()
      .then((w) => {
        if (w.root) {
          setActiveRoot(w.root);
          setRootInput(w.root);
        }
      })
      .catch(() => {});
    loadDir("");
  }, [loadDir]);

  const openFile = useCallback(async (filePath: string) => {
    setLoadingFile(true);
    setStatus(null);
    try {
      const res = await api.readFile(filePath);
      setSelectedPath(res.path);
      setContent(res.content);
      setSavedContent(res.content);
    } catch (e) {
      setStatus({ kind: "error", text: (e as Error).message });
    } finally {
      setLoadingFile(false);
    }
  }, []);

  const handleSave = useCallback(async () => {
    if (!selectedPath) return;
    setSaving(true);
    try {
      const res = await api.writeFile(selectedPath, content);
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
  }, [selectedPath, content, currentDir, loadDir]);

  // Ctrl+S / Cmd+S shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        if (selectedPath) {
          e.preventDefault();
          handleSave();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedPath, handleSave]);

  const handleChangeRoot = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await api.setWorkspace(rootInput.trim());
      setActiveRoot(res.root);
      setRootInput(res.root);
      onRootChange(res.root);
      setSearchResults(null);
      setSelectedPath(null);
      setContent("");
      setSavedContent("");
      setStatus({ kind: "ok", text: `Workspace set to ${res.root}` });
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
      const res = await api.searchFiles(q, currentDir);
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
      await api.writeFile(p, "");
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
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text)]">Files</h1>
          <p className="text-xs text-[var(--text-muted)]">
            Browse and edit files inside the scoped workspace folder (secret files blocked).
          </p>
        </div>
        <form onSubmit={handleChangeRoot} className="flex flex-1 max-w-xl items-center gap-2">
          <input
            value={rootInput}
            onChange={(e) => setRootInput(e.target.value)}
            placeholder="Workspace root path…"
            className="input-surface flex-1 rounded-full px-4 py-1.5 font-mono text-xs"
          />
          <button type="submit" className="btn-ghost rounded-full px-3.5 py-1.5 text-xs font-medium">
            Set root
          </button>
        </form>
      </div>

      {status && (
        <div
          className={cn(
            "flex items-center justify-between rounded-xl border px-3.5 py-2 text-xs font-medium",
            status.kind === "ok"
              ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300",
          )}
        >
          <span className="flex items-center gap-2">
            {status.kind === "ok" ? <Check className="h-3.5 w-3.5" /> : <X className="h-3.5 w-3.5" />}
            {status.text}
          </span>
          <button type="button" onClick={() => setStatus(null)} className="opacity-70 hover:opacity-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="grid min-h-[540px] flex-1 grid-cols-1 gap-4 lg:grid-cols-[310px_minmax(0,1fr)]">
        {/* Sidebar tree */}
        <section className="card flex min-h-0 flex-col overflow-hidden">
          <div className="space-y-2 border-b border-[var(--border)] p-3">
            <div className="flex items-center gap-1.5">
              <form onSubmit={handleSearch} className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-faint)]" />
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search text…"
                  className="input-surface w-full rounded-lg pl-8 pr-2 py-1.5 text-xs"
                />
              </form>
              <button
                type="button"
                onClick={() => setNewFileOpen((v) => !v)}
                className="btn-ghost rounded-lg p-1.5"
                title="New file"
              >
                <FilePlus2 className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setSearchResults(null);
                  loadDir(currentDir);
                }}
                className="btn-ghost rounded-lg p-1.5"
                title="Refresh folder"
              >
                <RefreshCw className={cn("h-4 w-4", loadingList && "animate-spin")} />
              </button>
            </div>

            {newFileOpen && (
              <form onSubmit={handleCreateFile} className="flex items-center gap-1.5">
                <input
                  autoFocus
                  value={newFilePath}
                  onChange={(e) => setNewFilePath(e.target.value)}
                  placeholder={currentDir ? `${currentDir}/new-file.ts` : "path/to/file.ts"}
                  className="input-surface flex-1 rounded-lg px-2.5 py-1 font-mono text-xs"
                />
                <button type="submit" className="btn-primary rounded-lg px-2.5 py-1 text-xs font-semibold">
                  Add
                </button>
              </form>
            )}

            <div className="flex items-center justify-between text-[11px] text-[var(--text-faint)]">
              <span className="truncate font-mono" title={activeRoot}>
                /{currentDir || "."}
              </span>
              {currentDir && (
                <button
                  type="button"
                  onClick={() => loadDir(parentDir)}
                  className="shrink-0 font-semibold text-[var(--accent)] hover:underline"
                >
                  ↑ Up
                </button>
              )}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {searchResults !== null ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between px-2 py-1 text-[11px] text-[var(--text-muted)]">
                  <span>{searchResults.length} matches</span>
                  <button
                    type="button"
                    onClick={() => setSearchResults(null)}
                    className="text-[var(--accent)] hover:underline"
                  >
                    Clear
                  </button>
                </div>
                {searchResults.map((m, idx) => (
                  <button
                    key={`${m.path}:${m.line}:${idx}`}
                    type="button"
                    onClick={() => openFile(m.path)}
                    className="flex w-full flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                  >
                    <span className="truncate font-mono text-[11.5px] font-semibold text-[var(--accent)]">
                      {m.path}:{m.line}
                    </span>
                    <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                      {m.text}
                    </span>
                  </button>
                ))}
                {searchResults.length === 0 && (
                  <div className="py-6 text-center text-xs text-[var(--text-muted)]">No matches found.</div>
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
                        "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                        active
                          ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                          : "text-[var(--text)] hover:bg-[var(--surface-hover)]",
                      )}
                    >
                      {isDir ? (
                        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                      ) : (
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                      {!isDir && entry.size !== undefined && (
                        <span className="shrink-0 text-[10px] text-[var(--text-faint)]">
                          {formatBytes(entry.size)}
                        </span>
                      )}
                    </button>
                  );
                })}
                {!loadingList && entries.length === 0 && (
                  <div className="py-8 text-center text-xs text-[var(--text-muted)]">Empty directory.</div>
                )}
              </div>
            )}
          </div>
        </section>

        {/* Editor pane */}
        <section className="card flex min-h-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <Folder className="h-4 w-4 shrink-0 text-[var(--text-faint)]" />
              <span className="truncate font-mono text-xs font-semibold text-[var(--text)]">
                {selectedPath ?? "Select a file to inspect or edit"}
              </span>
              {dirty && (
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                  Unsaved
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {selectedPath && (
                <button
                  type="button"
                  onClick={handleSave}
                  disabled={saving || !dirty}
                  className="btn-primary inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-xs font-semibold"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{saving ? "Saving…" : "Save"}</span>
                </button>
              )}
            </div>
          </div>

          {!selectedPath ? (
            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
              <FileCode2 className="h-10 w-10 text-[var(--text-faint)] opacity-60" />
              <p className="mt-3 text-sm font-medium text-[var(--text)]">No file open</p>
              <p className="mt-1 max-w-sm text-xs text-[var(--text-muted)]">
                Choose a file on the left, search across your workspace, or press{" "}
                <strong className="text-[var(--text)]">+ New File</strong> to create one. Save with Ctrl+S.
              </p>
            </div>
          ) : loadingFile ? (
            <div className="flex flex-1 items-center justify-center text-xs text-[var(--text-muted)]">
              Loading {selectedPath}…
            </div>
          ) : (
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              spellCheck={false}
              className="min-h-0 flex-1 resize-none bg-[var(--surface-subtle)] p-4 font-mono text-[12.5px] leading-relaxed text-[var(--text)] focus:outline-none"
            />
          )}
        </section>
      </div>
    </div>
  );
}
