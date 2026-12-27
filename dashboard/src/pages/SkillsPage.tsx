import React, { useCallback, useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { BookOpen, Pencil, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { ProjectRecord, SkillRecord, SkillScope } from "@/lib/types";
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
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

export function SkillsPage({
  projects,
  activeProjectId,
  onSelectProjectId,
}: {
  projects: ProjectRecord[];
  activeProjectId: string | null;
  onSelectProjectId: (id: string | null) => void;
}) {
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [scopeFilter, setScopeFilter] = useState<"all" | SkillScope>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<SkillRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [viewRaw, setViewRaw] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<SkillRecord | null>(null);
  const [formScope, setFormScope] = useState<"global" | "project">("global");
  const [formSlug, setFormSlug] = useState("");
  const [formName, setFormName] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formBody, setFormBody] = useState("");
  const [saving, setSaving] = useState(false);

  const loadSkills = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.skills(activeProjectId);
      setSkills(res.skills ?? []);
    } catch (e) {
      setNotice({ kind: "error", text: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, [activeProjectId]);

  useEffect(() => {
    loadSkills();
  }, [loadSkills]);

  useEffect(() => {
    if (!selectedId) {
      setSelectedDetail(null);
      return;
    }
    let cancelled = false;
    api
      .skill(selectedId, activeProjectId)
      .then((res) => {
        if (!cancelled) setSelectedDetail(res.skill);
      })
      .catch((e) => {
        if (!cancelled) setNotice({ kind: "error", text: (e as Error).message });
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, activeProjectId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills.filter((s) => {
      if (scopeFilter !== "all" && s.scope !== scopeFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.slug.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
      );
    });
  }, [skills, scopeFilter, query]);

  useEffect(() => {
    if (!selectedId && filtered.length > 0) {
      setSelectedId(filtered[0].id);
    }
  }, [filtered, selectedId]);

  const handleToggle = async (s: SkillRecord, enabled: boolean) => {
    try {
      const res = await api.updateSkill(s.id, {
        enabled,
        projectId: s.projectId ?? activeProjectId,
      });
      setSkills((prev) => prev.map((x) => (x.id === s.id ? { ...x, enabled: res.skill.enabled } : x)));
      if (selectedDetail?.id === s.id) {
        setSelectedDetail((d) => (d ? { ...d, enabled: res.skill.enabled } : d));
      }
    } catch (e) {
      setNotice({ kind: "error", text: (e as Error).message });
    }
  };

  const openCreate = () => {
    setEditing(null);
    setFormScope(activeProjectId ? "project" : "global");
    setFormSlug("");
    setFormName("");
    setFormDesc("");
    setFormBody("# Instructions\n\nDescribe the workflow steps here.\n");
    setDialogOpen(true);
  };

  const openEdit = async (s: SkillRecord) => {
    let full = s;
    if (s.body === undefined) {
      try {
        full = (await api.skill(s.id, s.projectId ?? activeProjectId)).skill;
      } catch {
        /* fallback */
      }
    }
    setEditing(full);
    setFormScope(full.scope === "project" ? "project" : "global");
    setFormSlug(full.slug);
    setFormName(full.name);
    setFormDesc(full.description);
    setFormBody(full.body ?? "");
    setDialogOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) return;
    if (!editing && formScope === "project" && !activeProjectId) {
      setNotice({ kind: "error", text: "Select an active project first." });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      if (editing) {
        const res = await api.updateSkill(editing.id, {
          name: formName.trim(),
          description: formDesc.trim(),
          content: formBody,
          projectId: editing.projectId ?? activeProjectId,
        });
        setSelectedDetail(res.skill);
        setNotice({ kind: "ok", text: `Updated "${res.skill.name}".` });
      } else {
        const res = await api.createSkill({
          slug: formSlug.trim() || undefined,
          name: formName.trim(),
          description: formDesc.trim(),
          content: formBody,
          scope: formScope,
          projectId: formScope === "project" ? activeProjectId : null,
        });
        setSelectedId(res.skill.id);
        setSelectedDetail(res.skill);
        setNotice({ kind: "ok", text: `Created skill "${res.skill.name}".` });
      }
      setDialogOpen(false);
      await loadSkills();
    } catch (err) {
      setNotice({ kind: "error", text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (s: SkillRecord) => {
    try {
      await api.deleteSkill(s.id, s.projectId ?? activeProjectId);
      if (selectedId === s.id) {
        setSelectedId(null);
        setSelectedDetail(null);
      }
      setNotice({ kind: "ok", text: `Deleted "${s.name}".` });
      await loadSkills();
    } catch (err) {
      setNotice({ kind: "error", text: (err as Error).message });
    }
  };

  const enabledCount = skills.filter((s) => s.enabled).length;

  return (
    <div className="mx-auto flex h-full max-w-[1320px] flex-col gap-4 pb-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">Skills</h1>
          <p className="text-xs text-muted-foreground">
            Discover and manage <code className="font-mono">SKILL.md</code> instruction packs ({enabledCount} enabled).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={activeProjectId ?? ""}
            onChange={(e) => onSelectProjectId(e.target.value || null)}
            className="h-8 rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <option value="">Global only</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                Project: {p.name}
              </option>
            ))}
          </select>
          <Button variant="outline" size="sm" onClick={loadSkills} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            <span>Refresh</span>
          </Button>
          <Button size="sm" onClick={openCreate}>
            <Plus />
            <span>New Skill</span>
          </Button>
        </div>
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

      <div className="grid min-h-[500px] flex-1 grid-cols-1 gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
        {/* Left browser list */}
        <Card className="flex min-h-0 flex-col overflow-hidden">
          <div className="space-y-2 border-b border-border p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search skills…"
                className="pl-8"
              />
            </div>
            <Tabs value={scopeFilter} onValueChange={(v) => setScopeFilter(v as "all" | SkillScope)}>
              <TabsList className="w-full grid grid-cols-4">
                <TabsTrigger value="all">All</TabsTrigger>
                <TabsTrigger value="project">Project</TabsTrigger>
                <TabsTrigger value="global">Global</TabsTrigger>
                <TabsTrigger value="system">System</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border">
            {filtered.length === 0 ? (
              <div className="p-8 text-center text-xs text-muted-foreground">
                No matching skills.
              </div>
            ) : (
              filtered.map((s) => {
                const active = selectedId === s.id;
                return (
                  <div
                    key={s.id}
                    className={cn(
                      "flex items-start gap-2.5 px-3 py-2.5 transition-colors",
                      active ? "bg-muted" : "hover:bg-muted/50",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedId(s.id)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {s.name}
                        </span>
                        <Badge variant="outline" className="font-mono text-[9.5px] px-1 py-0">
                          {s.scope}
                        </Badge>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                        {s.description || s.slug}
                      </p>
                    </button>
                    <Switch
                      checked={s.enabled}
                      onCheckedChange={(checked) => handleToggle(s, checked)}
                      aria-label={`Toggle ${s.name}`}
                      className="mt-0.5 shrink-0"
                    />
                  </div>
                );
              })
            )}
          </div>
        </Card>

        {/* Right detail viewer */}
        <Card className="flex min-h-0 flex-col overflow-hidden">
          {!selectedDetail ? (
            <div className="flex flex-1 flex-col items-center justify-center p-10 text-center">
              <BookOpen className="size-8 text-muted-foreground/60" />
              <p className="mt-3 text-sm font-medium text-foreground">Select a skill</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Enabled skill descriptions are injected into the system prompt; models read full content via <code className="font-mono">skill_read</code>.
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-foreground">{selectedDetail.name}</h2>
                    <Badge variant="outline" className="font-mono text-[10px]">
                      {selectedDetail.scope}
                    </Badge>
                    {!selectedDetail.editable && (
                      <Badge variant="secondary" className="text-[10px]">
                        read-only
                      </Badge>
                    )}
                  </div>
                  {selectedDetail.description && (
                    <p className="mt-1 text-xs text-muted-foreground">{selectedDetail.description}</p>
                  )}
                  <p className="mt-1 truncate font-mono text-[10.5px] text-muted-foreground">
                    {selectedDetail.path}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => setViewRaw((v) => !v)}
                  >
                    {viewRaw ? "Rendered" : "Raw"}
                  </Button>
                  <div className="flex items-center gap-1.5 pl-1">
                    <span className="text-[11px] text-muted-foreground">
                      {selectedDetail.enabled ? "Enabled" : "Off"}
                    </span>
                    <Switch
                      checked={selectedDetail.enabled}
                      onCheckedChange={(checked) => handleToggle(selectedDetail, checked)}
                    />
                  </div>
                  {selectedDetail.editable && (
                    <>
                      <Button variant="outline" size="xs" onClick={() => openEdit(selectedDetail)}>
                        <Pencil />
                        <span>Edit</span>
                      </Button>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() => handleDelete(selectedDetail)}
                        className="hover:text-destructive"
                      >
                        <Trash2 />
                      </Button>
                    </>
                  )}
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-5">
                {viewRaw ? (
                  <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">
                    {selectedDetail.body || "(empty body)"}
                  </pre>
                ) : selectedDetail.body ? (
                  <div className="md-body max-w-none">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>
                      {selectedDetail.body}
                    </ReactMarkdown>
                  </div>
                ) : (
                  <div className="text-xs text-muted-foreground">(empty SKILL.md body)</div>
                )}
              </div>
            </>
          )}
        </Card>
      </div>

      {/* Create / Edit skill dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Skill" : "New Custom Skill"}</DialogTitle>
            <DialogDescription>
              Saves a standard <code className="font-mono">SKILL.md</code> with YAML frontmatter.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave} className="space-y-3">
            {!editing && (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="sk-scope">Scope</Label>
                  <select
                    id="sk-scope"
                    value={formScope}
                    onChange={(e) => setFormScope(e.target.value as "global" | "project")}
                    className="h-8 w-full rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <option value="global">Global (~/.aibridge/skills)</option>
                    <option value="project" disabled={!activeProjectId}>
                      Active project (.aibridge/skills)
                    </option>
                  </select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="sk-slug">Slug (optional)</Label>
                  <Input
                    id="sk-slug"
                    value={formSlug}
                    onChange={(e) => setFormSlug(e.target.value)}
                    placeholder="auto-from-name"
                    className="font-mono"
                  />
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="sk-name">Name</Label>
              <Input
                id="sk-name"
                required
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder="Release Checklist"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="sk-desc">Description</Label>
              <Input
                id="sk-desc"
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
                placeholder="One-line summary shown in the system prompt"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="sk-body">SKILL.md Body</Label>
              <Textarea
                id="sk-body"
                rows={10}
                value={formBody}
                onChange={(e) => setFormBody(e.target.value)}
                className="font-mono text-xs"
              />
            </div>

            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={saving || !formName.trim()}>
                {saving ? "Saving…" : editing ? "Save changes" : "Create skill"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
