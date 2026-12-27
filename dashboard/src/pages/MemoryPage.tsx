import React, { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, RefreshCw, Search, Tag, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { relativeTime } from "@/lib/format";
import type { MemoryRecord, MemoryScope, ProjectRecord } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

export function MemoryPage({
  projects,
  activeProjectId,
  onSelectProjectId,
}: {
  projects: ProjectRecord[];
  activeProjectId: string | null;
  onSelectProjectId: (id: string | null) => void;
}) {
  const [scopeTab, setScopeTab] = useState<MemoryScope>("global");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<MemoryRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<MemoryRecord | null>(null);
  const [formScope, setFormScope] = useState<MemoryScope>("global");
  const [formProjectId, setFormProjectId] = useState<string>("");
  const [formTitle, setFormTitle] = useState("");
  const [formContent, setFormContent] = useState("");
  const [formTags, setFormTags] = useState("");
  const [saving, setSaving] = useState(false);

  const projectId =
    scopeTab === "project" ? (activeProjectId ?? projects[0]?.id ?? null) : null;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.memories({
        scope: scopeTab,
        ...(scopeTab === "project" && projectId ? { projectId } : {}),
        q: query.trim() || undefined,
      });
      setItems(res.memories ?? []);
    } catch (e) {
      setNotice({ kind: "error", text: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, [scopeTab, projectId, query]);

  useEffect(() => {
    const t = setTimeout(load, query ? 180 : 0);
    return () => clearTimeout(t);
  }, [load, query]);

  const openCreate = () => {
    setEditing(null);
    const nextScope: MemoryScope =
      scopeTab === "project" && (projectId || projects.length > 0) ? "project" : "global";
    setFormScope(nextScope);
    setFormProjectId(projectId ?? projects[0]?.id ?? "");
    setFormTitle("");
    setFormContent("");
    setFormTags("");
    setDialogOpen(true);
  };

  const openEdit = (m: MemoryRecord) => {
    setEditing(m);
    setFormScope(m.scope);
    setFormProjectId(m.projectId ?? projects[0]?.id ?? "");
    setFormTitle(m.title);
    setFormContent(m.content);
    setFormTags(m.tags.join(", "));
    setDialogOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formContent.trim()) return;
    if (formScope === "project" && !formProjectId) {
      setNotice({ kind: "error", text: "Create or select a project first." });
      return;
    }
    setSaving(true);
    setNotice(null);
    const tags = formTags
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      if (editing) {
        await api.updateMemory(editing.id, {
          scope: formScope,
          projectId: formScope === "project" ? formProjectId : null,
          title: formTitle.trim() || undefined,
          content: formContent.trim(),
          tags,
        });
        setNotice({ kind: "ok", text: "Memory updated." });
      } else {
        await api.createMemory({
          scope: formScope,
          projectId: formScope === "project" ? formProjectId : null,
          title: formTitle.trim() || undefined,
          content: formContent.trim(),
          tags,
        });
        setNotice({ kind: "ok", text: "Memory saved." });
      }
      setDialogOpen(false);
      await load();
    } catch (err) {
      setNotice({ kind: "error", text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (m: MemoryRecord) => {
    try {
      await api.deleteMemory(m.id);
      setNotice({ kind: "ok", text: `Deleted "${m.title}".` });
      await load();
    } catch (err) {
      setNotice({ kind: "error", text: (err as Error).message });
    }
  };

  const projectNameById = (id: string | null) =>
    projects.find((p) => p.id === id)?.name ?? id ?? "Project";

  return (
    <div className="mx-auto max-w-[1200px] space-y-4 pb-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">Memory</h1>
          <p className="text-xs text-muted-foreground">
            Durable preferences and notes prepended into chat context by scope.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            <span>Refresh</span>
          </Button>
          <Button size="sm" onClick={openCreate}>
            <Plus />
            <span>Add Memory</span>
          </Button>
        </div>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2.5">
        <Tabs value={scopeTab} onValueChange={(v) => setScopeTab(v as MemoryScope)}>
          <TabsList>
            <TabsTrigger value="global">Global</TabsTrigger>
            <TabsTrigger value="project">Project</TabsTrigger>
          </TabsList>
        </Tabs>

        {scopeTab === "project" && (
          <select
            value={projectId ?? ""}
            onChange={(e) => onSelectProjectId(e.target.value || null)}
            className="h-8 rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {projects.length === 0 ? (
              <option value="">No projects configured</option>
            ) : (
              projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))
            )}
          </select>
        )}

        <div className="relative flex-1 min-w-[200px] max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by title, content, or tag…"
            className="pl-8"
          />
        </div>

        <span className="ml-auto font-mono text-[11px] text-muted-foreground tabular-nums">
          {items.length} {items.length === 1 ? "entry" : "entries"}
        </span>
      </div>

      {notice && (
        <div
          className={`rounded-md border px-3 py-2 text-xs ${
            notice.kind === "ok"
              ? "border-emerald-500/25 bg-emerald-500/5 text-emerald-700 dark:text-emerald-400"
              : "border-rose-500/25 bg-rose-500/5 text-rose-700 dark:text-rose-400"
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* List */}
      {scopeTab === "project" && projects.length === 0 ? (
        <Card className="p-10 text-center">
          <p className="text-sm font-medium text-foreground">No projects registered</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Create a project in Chat to attach project-scoped memories.
          </p>
        </Card>
      ) : items.length === 0 ? (
        <Card className="p-10 text-center">
          <p className="text-sm font-medium text-foreground">
            No {scopeTab} memories found
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {query.trim()
              ? "Try clearing your search filter."
              : "Add coding conventions, architecture decisions, or environment details."}
          </p>
          {!query.trim() && (
            <Button size="sm" variant="outline" className="mt-3" onClick={openCreate}>
              <Plus />
              <span>Add first memory</span>
            </Button>
          )}
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {items.map((m) => (
            <Card key={m.id} className="flex flex-col justify-between p-4 gap-3">
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-medium text-foreground">{m.title}</h3>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {m.scope === "project" ? projectNameById(m.projectId) : "global"}
                      </Badge>
                      <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
                        {relativeTime(m.updatedAt)}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => openEdit(m)}
                      aria-label="Edit memory"
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => handleDelete(m)}
                      className="hover:text-destructive"
                      aria-label="Delete memory"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
                <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground line-clamp-5">
                  {m.content}
                </p>
              </div>
              {m.tags.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 pt-2 border-t border-border">
                  <Tag className="size-3 text-muted-foreground mr-0.5" />
                  {m.tags.map((t) => (
                    <Badge key={t} variant="secondary" className="text-[10px]">
                      {t}
                    </Badge>
                  ))}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      {/* Create / Edit dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Memory" : "New Memory"}</DialogTitle>
            <DialogDescription>
              Stored locally in <code className="font-mono">~/.aibridge/memory.json</code> and injected into the system prompt.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="mem-scope">Scope</Label>
                <select
                  id="mem-scope"
                  value={formScope}
                  onChange={(e) => setFormScope(e.target.value as MemoryScope)}
                  className="h-8 w-full rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <option value="global">Global</option>
                  <option value="project" disabled={projects.length === 0}>
                    Project
                  </option>
                </select>
              </div>
              {formScope === "project" && (
                <div className="space-y-1.5">
                  <Label htmlFor="mem-project">Project</Label>
                  <select
                    id="mem-project"
                    value={formProjectId}
                    onChange={(e) => setFormProjectId(e.target.value)}
                    className="h-8 w-full rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="mem-title">Title</Label>
              <Input
                id="mem-title"
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                placeholder="Optional short title"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="mem-content">Content</Label>
              <Textarea
                id="mem-content"
                rows={5}
                required
                value={formContent}
                onChange={(e) => setFormContent(e.target.value)}
                placeholder="Prefer strict TypeScript ESM imports ending in .js…"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="mem-tags">Tags (comma-separated)</Label>
              <Input
                id="mem-tags"
                value={formTags}
                onChange={(e) => setFormTags(e.target.value)}
                placeholder="typescript, style, build"
              />
            </div>

            <DialogFooter className="pt-1">
              <Button variant="outline" size="sm" onClick={() => setDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={saving || !formContent.trim()}>
                {saving ? "Saving…" : editing ? "Save changes" : "Save memory"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
