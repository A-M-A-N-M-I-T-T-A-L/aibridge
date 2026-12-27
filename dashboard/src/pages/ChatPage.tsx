import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AssistantRuntimeProvider,
  AuiIf,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  useLocalRuntime,
  type ChatModelAdapter,
  type ThreadAssistantMessagePart,
  type ThreadMessage,
  type ThreadMessageLike,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowUp,
  BookOpen,
  Bot,
  Brain,
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileCode2,
  FilePenLine,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Layers,
  Loader2,
  LogIn,
  MessageSquare,
  Mic,
  MicOff,
  MoreHorizontal,
  PanelLeft,
  Paperclip,
  Pencil,
  Plug,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Square,
  TerminalSquare,
  Trash2,
  Upload,
  User,
  Volume2,
  VolumeX,
  X,
  Zap,
} from "lucide-react";
import { api, getApiBase } from "@/lib/api";
import { formatBytes, formatDuration, providerStatus, relativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type {
  ChatFileAttachment,
  ChatImageAttachment,
  ChatMessageRecord,
  ChatRecord,
  ContextPreviewResponse,
  OpenAIToolDef,
  ProjectRecord,
  ProviderInfo,
  TaskSummary,
  ToolMeta,
} from "@/lib/types";
import { ProviderAvatar, StatusDot, StatusPill } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

type ReasoningEffort = "auto" | "none" | "low" | "medium" | "high" | "max";
type ApprovalMode = "ask" | "auto";

const EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string; hint: string }> = [
  { value: "auto", label: "Auto", hint: "Use provider default" },
  { value: "none", label: "Off", hint: "Disable extended thinking" },
  { value: "low", label: "Low", hint: "Light reasoning" },
  { value: "medium", label: "Medium", hint: "Balanced reasoning" },
  { value: "high", label: "High", hint: "Deep reasoning" },
  { value: "max", label: "Max", hint: "Maximum thinking budget" },
];

const DEFAULT_APPROVAL_TOOLS = new Set(["write_file", "edit_file", "run_task", "memory_delete"]);
const MAX_TOOL_TURNS = 12;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const STARTER_PROMPTS = [
  {
    title: "Map repository layout",
    description: "List files and outline key modules",
    prompt: "Inspect this project structure and explain the main modules and how to run it.",
  },
  {
    title: "Review README & scripts",
    description: "Summarize setup and commands",
    prompt: "Read README.md and summarize it concisely with key commands and setup steps.",
  },
  {
    title: "Check environment",
    description: "Run a quick task with live output",
    prompt: "Run a background task that prints the Node version and current directory, then check its output.",
  },
];

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

interface PendingApproval {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  diffPreview?: string;
  previewNote?: string;
  resolve: (approved: boolean) => void;
}

interface ToolUiMeta {
  diffPreview?: string;
  denied?: boolean;
  taskId?: string;
  status?: "pending-approval" | "running" | "done" | "denied" | "error";
}

interface AttachedMedia {
  images: ChatImageAttachment[];
  attachments: ChatFileAttachment[];
}

interface ChatToolContextValue {
  pendingApprovals: Record<string, PendingApproval>;
  decideApproval: (toolCallId: string, approved: boolean) => void;
  toolMeta: Record<string, ToolUiMeta>;
  toolMetaCatalog: Record<string, ToolMeta>;
  activeProjectId: string | null;
  messageMedia: Record<string, AttachedMedia>;
  speakingId: string | null;
  onSpeak: (id: string, text: string) => void;
  speechSynthSupported: boolean;
}

const ChatToolContext = createContext<ChatToolContextValue>({
  pendingApprovals: {},
  decideApproval: () => {},
  toolMeta: {},
  toolMetaCatalog: {},
  activeProjectId: null,
  messageMedia: {},
  speakingId: null,
  onSpeak: () => {},
  speechSynthSupported: false,
});

type OpenAIContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OpenAIContentPart[] | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

interface AccumToolCall {
  id: string;
  name: string;
  argsText: string;
}

function modelSupportsReasoning(selectedModel: string, providers: ProviderInfo[]): boolean {
  if (selectedModel === "auto" || selectedModel === "aibridge/auto") return true;
  const slash = selectedModel.indexOf("/");
  const provId = slash > 0 ? selectedModel.slice(0, slash) : selectedModel;
  const modelId = slash > 0 ? selectedModel.slice(slash + 1) : "";
  const prov = providers.find((p) => p.id === provId);
  const caps = prov?.capabilities as { reasoning?: string; deepThinkToggle?: boolean } | undefined;
  if (caps?.reasoning && caps.reasoning !== "none") return true;
  if (caps?.deepThinkToggle === true) return true;
  return /(reason|think|r1|o1|o3|o4|opus|sonnet|pro|max|deep|flash-thinking|qwq)/i.test(modelId);
}

function computeSimpleDiff(oldText: string, newText: string, maxLines = 80): string {
  if (oldText === newText) return "(no changes)";
  const oldLines = oldText.length ? oldText.split(/\r?\n/) : [];
  const newLines = newText.length ? newText.split(/\r?\n/) : [];
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }
  const out: string[] = [];
  const ctxStart = Math.max(0, prefix - 2);
  for (let i = ctxStart; i < prefix; i++) out.push(` ${oldLines[i]}`);
  for (let i = prefix; i <= oldEnd; i++) out.push(`-${oldLines[i]}`);
  for (let i = prefix; i <= newEnd; i++) out.push(`+${newLines[i]}`);
  const ctxEnd = Math.min(oldLines.length, oldEnd + 3);
  for (let i = oldEnd + 1; i < ctxEnd; i++) out.push(` ${oldLines[i]}`);
  if (out.length > maxLines) {
    return [...out.slice(0, maxLines), `... (${out.length - maxLines} more line(s))`].join("\n");
  }
  return out.join("\n");
}

function safeParseArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* partial JSON during streaming */
  }
  return {};
}

function buildContextSystemPrompt(ctx: ContextPreviewResponse | null): string {
  if (!ctx) return "";
  const sections: string[] = [];
  if (ctx.project) {
    sections.push(`Active project: ${ctx.project.name} (${ctx.project.root})`);
  }
  if (ctx.memories.length > 0) {
    const memLines = ctx.memories.map(
      (m) => `- [${m.scope}] ${m.title}: ${m.content.replace(/\s+/g, " ").slice(0, 600)}`,
    );
    sections.push(`Persistent memories:\n${memLines.join("\n")}`);
  }
  if (ctx.enabledSkills.length > 0) {
    const skillLines = ctx.enabledSkills.map(
      (s) => `- ${s.name} (id: ${s.id})${s.description ? `: ${s.description}` : ""}`,
    );
    sections.push(
      `Available skills (call skill_read with id to load full SKILL.md instructions):\n${skillLines.join("\n")}`,
    );
  }
  if (ctx.mcpTools.length > 0) {
    const mcpLines = ctx.mcpTools.map((t) => `- ${t.exposedName} (${t.serverName}): ${t.description}`);
    sections.push(`Connected MCP tools:\n${mcpLines.join("\n")}`);
  }
  return sections.join("\n\n");
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function makeUid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function toInitialThreadMessages(records: ChatMessageRecord[]): {
  initialMessages: ThreadMessageLike[];
  mediaMap: Record<string, AttachedMedia>;
} {
  const mediaMap: Record<string, AttachedMedia> = {};
  const initialMessages: ThreadMessageLike[] = [];
  for (const r of records) {
    if (r.role !== "user" && r.role !== "assistant" && r.role !== "system") continue;
    if ((r.images && r.images.length > 0) || (r.attachments && r.attachments.length > 0)) {
      mediaMap[r.id] = {
        images: r.images ?? [],
        attachments: r.attachments ?? [],
      };
    }
    if (r.role === "user") {
      initialMessages.push({
        id: r.id,
        role: "user",
        content: [{ type: "text", text: r.content }],
        createdAt: new Date(r.createdAt || Date.now()),
        metadata: {
          custom: {
            ...(r.images?.length ? { images: r.images } : {}),
            ...(r.attachments?.length ? { attachments: r.attachments } : {}),
          },
        },
      });
    } else if (r.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (r.reasoning) parts.push({ type: "reasoning", text: r.reasoning });
      if (r.toolCalls && r.toolCalls.length > 0) {
        for (const tc of r.toolCalls) {
          parts.push({
            type: "tool-call",
            toolCallId: tc.id,
            toolName: tc.name,
            args: tc.args,
            argsText: JSON.stringify(tc.args ?? {}),
            ...(tc.result !== undefined ? { result: tc.result } : {}),
            ...(tc.isError ? { isError: true } : {}),
          });
        }
      }
      if (r.content) parts.push({ type: "text", text: r.content });
      if (parts.length === 0) parts.push({ type: "text", text: "" });
      initialMessages.push({
        id: r.id,
        role: "assistant",
        content: parts as unknown as ThreadMessageLike["content"],
        createdAt: new Date(r.createdAt || Date.now()),
        metadata: {
          custom: {
            ...(r.routedTo ? { routedTo: r.routedTo } : {}),
          },
        },
      });
    }
  }
  return { initialMessages, mediaMap };
}

function serializeThreadMessages(
  messages: readonly ThreadMessage[],
  mediaMap: Record<string, AttachedMedia>,
): ChatMessageRecord[] {
  const out: ChatMessageRecord[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "system") continue;
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolCalls: NonNullable<ChatMessageRecord["toolCalls"]> = [];
    for (const part of m.content) {
      if (part.type === "text") textParts.push(part.text);
      else if (part.type === "reasoning") reasoningParts.push(part.text);
      else if (part.type === "tool-call") {
        toolCalls.push({
          id: part.toolCallId,
          name: part.toolName,
          args: (part.args && typeof part.args === "object" ? part.args : {}) as Record<string, unknown>,
          ...(part.result !== undefined ? { result: part.result } : {}),
          ...(part.isError ? { isError: true } : {}),
        });
      }
    }
    const custom = (m.metadata?.custom ?? {}) as {
      routedTo?: string;
      images?: ChatImageAttachment[];
      attachments?: ChatFileAttachment[];
    };
    const media = mediaMap[m.id];
    const images = media?.images ?? custom.images;
    const attachments = media?.attachments ?? custom.attachments;
    const rec: ChatMessageRecord = {
      id: m.id,
      role: m.role,
      content: textParts.join("\n"),
      createdAt: m.createdAt ? m.createdAt.getTime() : Date.now(),
    };
    if (reasoningParts.length > 0) rec.reasoning = reasoningParts.join("\n");
    if (custom.routedTo) rec.routedTo = custom.routedTo;
    if (toolCalls.length > 0) rec.toolCalls = toolCalls;
    if (images && images.length > 0) rec.images = images;
    if (attachments && attachments.length > 0) rec.attachments = attachments;
    out.push(rec);
  }
  return out;
}

function buildOpenAIHistory(
  messages: readonly ThreadMessage[],
  contextPrompt: string,
  mediaMap: Record<string, AttachedMedia>,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  if (contextPrompt.trim()) {
    out.push({ role: "system", content: contextPrompt });
  }
  for (const m of messages) {
    if (m.role === "system") {
      const text = m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
      if (text) out.push({ role: "system", content: text });
    } else if (m.role === "user") {
      const text = m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
      const custom = (m.metadata?.custom ?? {}) as {
        images?: ChatImageAttachment[];
        attachments?: ChatFileAttachment[];
      };
      const media = mediaMap[m.id];
      const images = media?.images ?? custom.images ?? [];
      const files = media?.attachments ?? custom.attachments ?? [];
      let fullText = text;
      if (files.length > 0) {
        const blocks = files.map(
          (f) =>
            `\n\n<attached_file name="${f.name}" mime="${f.mime}" bytes="${f.size}">\n${f.content}\n</attached_file>`,
        );
        fullText = `${fullText}${blocks.join("")}`.trim();
      }
      if (images.length > 0) {
        const parts: OpenAIContentPart[] = [];
        if (fullText) parts.push({ type: "text", text: fullText });
        for (const img of images) {
          parts.push({ type: "image_url", image_url: { url: img.dataUrl } });
        }
        out.push({ role: "user", content: parts });
      } else if (fullText) {
        out.push({ role: "user", content: fullText });
      }
    } else if (m.role === "assistant") {
      const text = m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
      if (text) out.push({ role: "assistant", content: text });
    }
  }
  return out;
}

function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <pre className="max-h-60 overflow-auto rounded-md border border-zinc-800 bg-[#09090b] p-2.5 font-mono text-[11px] leading-[1.45]">
      {lines.map((line, i) => {
        const cls = line.startsWith("+")
          ? "bg-emerald-500/15 text-emerald-300"
          : line.startsWith("-")
            ? "bg-rose-500/15 text-rose-300"
            : line.startsWith("...")
              ? "text-zinc-500 italic"
              : "text-zinc-300";
        return (
          <div key={i} className={cn("px-1.5 -mx-1 whitespace-pre-wrap break-all", cls)}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

function LiveTaskPanel({ taskId, initialCommand }: { taskId: string; initialCommand?: string }) {
  const [task, setTask] = useState<TaskSummary | null>(null);
  const [killing, setKilling] = useState(false);
  const [, setTick] = useState(0);
  const termRef = useRef<HTMLPreElement>(null);

  const poll = useCallback(async () => {
    try {
      const res = await api.task(taskId);
      setTask((res.task ?? res) as TaskSummary);
    } catch {
      /* ignore transient */
    }
  }, [taskId]);

  useEffect(() => {
    poll();
  }, [poll]);

  useEffect(() => {
    if (task && task.status !== "running") return;
    const interval = setInterval(poll, 1500);
    const clock = setInterval(() => setTick((x) => x + 1), 1000);
    return () => {
      clearInterval(interval);
      clearInterval(clock);
    };
  }, [task, poll]);

  useEffect(() => {
    if (termRef.current) termRef.current.scrollTop = termRef.current.scrollHeight;
  }, [task?.output]);

  const handleKill = async () => {
    setKilling(true);
    try {
      await api.killTask(taskId);
      await poll();
    } finally {
      setKilling(false);
    }
  };

  const status = task?.status ?? "running";
  const elapsed = task
    ? task.finishedAt
      ? task.finishedAt - task.startedAt
      : Date.now() - task.startedAt
    : 0;

  return (
    <div className="mt-2 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex min-w-0 items-center gap-2">
          <StatusPill
            kind={
              status === "running"
                ? "ready"
                : status === "killed"
                  ? "warning"
                  : status === "error"
                    ? "error"
                    : "neutral"
            }
            label={
              status === "running"
                ? "Running"
                : status === "killed"
                  ? "Killed"
                  : status === "error"
                    ? "Error"
                    : `Exit ${task?.exitCode ?? 0}`
            }
          />
          <span className="truncate font-mono text-muted-foreground">
            {task?.command ?? initialCommand ?? taskId}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatDuration(elapsed)}
          </span>
          {status === "running" && (
            <Button variant="destructive" size="xs" disabled={killing} onClick={handleKill}>
              <Square className="size-2.5 fill-current" />
              <span>{killing ? "…" : "Kill"}</span>
            </Button>
          )}
        </div>
      </div>
      <pre
        ref={termRef}
        className="max-h-52 overflow-auto rounded-md border border-zinc-800 bg-[#09090b] p-2.5 font-mono text-[11px] leading-relaxed text-zinc-200 whitespace-pre-wrap break-words"
      >
        {task?.output || (status === "running" ? "Waiting for output…" : "(no output)")}
      </pre>
    </div>
  );
}

function ToolCallCard({
  toolCallId,
  toolName,
  args,
  argsText,
  result,
  isError,
}: ToolCallMessagePartProps) {
  const { pendingApprovals, decideApproval, toolMeta, toolMetaCatalog } = useContext(ChatToolContext);
  const pending = pendingApprovals[toolCallId];
  const meta = toolMeta[toolCallId];
  const catalogInfo = toolMetaCatalog[toolName];
  const isMcp = toolName.startsWith("mcp__") || catalogInfo?.category === "mcp";
  const isMemory = toolName.startsWith("memory_") || catalogInfo?.category === "memory";
  const isSkill = toolName.startsWith("skill_") || catalogInfo?.category === "skill";
  const isDiffTool = toolName === "write_file" || toolName === "edit_file";
  const isTaskTool = toolName === "run_task" || toolName === "get_task_status";

  const [expanded, setExpanded] = useState(isDiffTool || isTaskTool);

  const parsedArgs = useMemo(() => {
    if (args && typeof args === "object" && Object.keys(args).length > 0) {
      return args as Record<string, unknown>;
    }
    return safeParseArgs(argsText);
  }, [args, argsText]);

  const resObj =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : null;

  const diffPreview =
    pending?.diffPreview ??
    meta?.diffPreview ??
    (typeof resObj?.diffPreview === "string" ? resObj.diffPreview : undefined);
  const taskId =
    meta?.taskId ??
    (typeof resObj?.taskId === "string" ? resObj.taskId : undefined) ??
    (typeof parsedArgs.taskId === "string" ? parsedArgs.taskId : undefined);
  const denied = meta?.denied || resObj?.denied === true;

  const targetLabel = String(
    parsedArgs.path ??
      parsedArgs.query ??
      parsedArgs.command ??
      parsedArgs.taskId ??
      parsedArgs.title ??
      parsedArgs.id ??
      parsedArgs.slug ??
      "",
  );

  const displayName = catalogInfo?.label ?? toolName;

  const icon = isDiffTool ? (
    <FilePenLine className="size-3.5 text-amber-600 dark:text-amber-400" />
  ) : isTaskTool ? (
    <TerminalSquare className="size-3.5 text-emerald-600 dark:text-emerald-400" />
  ) : isMemory ? (
    <BrainCircuit className="size-3.5 text-foreground" />
  ) : isSkill ? (
    <BookOpen className="size-3.5 text-foreground" />
  ) : isMcp ? (
    <Plug className="size-3.5 text-foreground" />
  ) : toolName === "search_files" ? (
    <Search className="size-3.5 text-muted-foreground" />
  ) : toolName === "list_files" ? (
    <FolderOpen className="size-3.5 text-muted-foreground" />
  ) : (
    <FileCode2 className="size-3.5 text-muted-foreground" />
  );

  const categoryTag = isMcp ? "MCP" : isMemory ? "Memory" : isSkill ? "Skill" : isTaskTool ? "Task" : "FS";

  const statusBadge = pending ? (
    <StatusPill kind="warning" label="Approval required" />
  ) : denied ? (
    <StatusPill kind="error" label="Denied" />
  ) : isError ? (
    <StatusPill kind="error" label="Error" />
  ) : result !== undefined ? (
    <StatusPill kind="ready" label="Done" />
  ) : (
    <span className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-foreground">
      <Loader2 className="size-3 animate-spin" />
      Running
    </span>
  );

  return (
    <div
      className={cn(
        "my-2 rounded-md border bg-background p-2.5 text-xs",
        pending
          ? "border-amber-500/40"
          : isError || denied
            ? "border-rose-500/30"
            : "border-border",
      )}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 text-left"
      >
        {expanded ? (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="shrink-0">{icon}</span>
        <Badge variant="outline" className="font-mono text-[9.5px] px-1 py-0 shrink-0">
          {categoryTag}
        </Badge>
        <span className="font-mono font-medium text-foreground shrink-0">{displayName}</span>
        {targetLabel && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
            {targetLabel}
          </span>
        )}
        <span className="ml-auto shrink-0">{statusBadge}</span>
      </button>

      {pending && (
        <div className="mt-2.5 space-y-2 border-t border-border pt-2.5">
          {pending.previewNote && (
            <div className="text-[11px] text-muted-foreground">{pending.previewNote}</div>
          )}
          {diffPreview && <DiffBlock diff={diffPreview} />}
          {toolName === "run_task" && (
            <pre className="overflow-x-auto rounded-md border border-zinc-800 bg-[#09090b] px-3 py-2 font-mono text-[11px] text-amber-300">
              $ {String(parsedArgs.command ?? "")}
              {parsedArgs.cwd ? `\n(cwd: ${String(parsedArgs.cwd)})` : ""}
            </pre>
          )}
          {!diffPreview && toolName !== "run_task" && Object.keys(parsedArgs).length > 0 && (
            <pre className="max-h-32 overflow-auto rounded-md border border-border bg-muted p-2 font-mono text-[11px] text-foreground">
              {JSON.stringify(parsedArgs, null, 2)}
            </pre>
          )}
          <div className="flex items-center gap-2">
            <Button size="xs" onClick={() => decideApproval(toolCallId, true)}>
              <Check />
              <span>Approve &amp; Run</span>
            </Button>
            <Button
              variant="outline"
              size="xs"
              onClick={() => decideApproval(toolCallId, false)}
            >
              <X />
              <span>Deny</span>
            </Button>
          </div>
        </div>
      )}

      {!pending && expanded && (
        <div className="mt-2 border-t border-border pt-2">
          {diffPreview && isDiffTool && <DiffBlock diff={diffPreview} />}
          {isTaskTool && taskId && !denied && !isError && (
            <LiveTaskPanel
              taskId={taskId}
              initialCommand={typeof parsedArgs.command === "string" ? parsedArgs.command : undefined}
            />
          )}
          {!isTaskTool && !diffPreview && result !== undefined && (
            <pre className="max-h-48 overflow-auto rounded-md border border-border bg-muted/60 p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words">
              {typeof result === "string"
                ? result.slice(0, 4000)
                : JSON.stringify(result, null, 2).slice(0, 4000)}
            </pre>
          )}
          {isError && result !== undefined && (
            <div className="mt-1 rounded-md border border-rose-500/20 bg-rose-500/5 px-2.5 py-1.5 font-mono text-[11px] text-rose-700 dark:text-rose-400">
              {typeof resObj?.error === "string"
                ? resObj.error
                : typeof result === "string"
                  ? result
                  : JSON.stringify(result)}
            </div>
          )}
          {result === undefined && Object.keys(parsedArgs).length > 0 && (
            <pre className="max-h-36 overflow-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-[11px] text-muted-foreground">
              {JSON.stringify(parsedArgs, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function ReasoningPanel({ text, status }: { text: string; status?: { type: string } }) {
  const [open, setOpen] = useState(false);
  const running = status?.type === "running";
  if (!text && !running) return null;
  return (
    <div className="mb-2 rounded-md border border-border bg-muted/40 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[11px] font-medium text-muted-foreground hover:text-foreground"
      >
        {open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
        <Brain className={cn("size-3 shrink-0", running && "animate-pulse")} />
        <span>{running ? "Thinking…" : "Reasoning"}</span>
        <span className="ml-auto font-mono text-[10px] tabular-nums">{text.length} chars</span>
      </button>
      {open && (
        <div className="max-h-56 overflow-y-auto border-t border-border px-3 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
          {text}
        </div>
      )}
    </div>
  );
}

function MarkdownText({ text }: { text: string }) {
  if (!text) return null;
  return (
    <div className="md-body">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </div>
  );
}

function UserMessageBubble() {
  const { messageMedia } = useContext(ChatToolContext);
  const msgId = useAuiState((s) => s.message.id);
  const custom = useAuiState((s) => s.message.metadata?.custom) as
    | { images?: ChatImageAttachment[]; attachments?: ChatFileAttachment[] }
    | undefined;
  const media = messageMedia[msgId];
  const images = media?.images ?? custom?.images ?? [];
  const files = media?.attachments ?? custom?.attachments ?? [];

  return (
    <MessagePrimitive.Root className="flex justify-end gap-2.5 py-2">
      <div className="max-w-[80%] space-y-2">
        {(images.length > 0 || files.length > 0) && (
          <div className="flex flex-wrap justify-end gap-1.5">
            {images.map((img) => (
              <img
                key={img.id}
                src={img.dataUrl}
                alt={img.name}
                title={img.name}
                className="max-h-36 max-w-[200px] rounded-md border border-border object-cover"
              />
            ))}
            {files.map((f) => (
              <span
                key={f.id}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-[11px] text-foreground"
              >
                <FileText className="size-3 text-muted-foreground" />
                <span className="max-w-[160px] truncate font-mono">{f.name}</span>
                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                  {formatBytes(f.size)}
                </span>
              </span>
            ))}
          </div>
        )}
        <div className="rounded-lg bg-primary px-3.5 py-2 text-[13.5px] leading-relaxed text-primary-foreground">
          <MessagePrimitive.Parts
            components={{
              Text: ({ text }) => <div className="whitespace-pre-wrap break-words">{text}</div>,
            }}
          />
        </div>
      </div>
      <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-card text-muted-foreground">
        <User className="size-3.5" />
      </span>
    </MessagePrimitive.Root>
  );
}

function AssistantMessageBubble() {
  const { speakingId, onSpeak, speechSynthSupported } = useContext(ChatToolContext);
  const msgId = useAuiState((s) => s.message.id);
  const custom = useAuiState((s) => s.message.metadata?.custom) as
    | { routedTo?: string; requestedModel?: string; reasoningEffort?: string }
    | undefined;
  const isRunning = useAuiState((s) => s.message.status?.type === "running");
  const contentParts = useAuiState((s) => s.message.content);
  const hasParts = contentParts.length > 0;
  const isError = useAuiState(
    (s) => s.message.status?.type === "incomplete" && s.message.status.reason === "error",
  );
  const errorText = useAuiState((s) =>
    s.message.status?.type === "incomplete" && s.message.status.reason === "error"
      ? String(s.message.status.error ?? "Request failed")
      : "",
  );

  const plainText = useMemo(
    () =>
      contentParts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim(),
    [contentParts],
  );

  const routedTo = custom?.routedTo;
  const requestedModel = custom?.requestedModel;
  const isSpeaking = speakingId === msgId;

  return (
    <MessagePrimitive.Root className="flex items-start gap-2.5 py-2.5">
      <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-foreground">
        <Bot className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="font-medium text-foreground">Assistant</span>
          {routedTo ? (
            <Badge variant="secondary" className="font-mono text-[10px] gap-1 py-0">
              <Zap className="size-2.5" />
              <span>{requestedModel === "auto" ? `routed → ${routedTo}` : routedTo}</span>
            </Badge>
          ) : requestedModel ? (
            <Badge variant="outline" className="font-mono text-[10px] gap-1 py-0">
              <Cpu className="size-2.5" />
              <span>{requestedModel === "auto" ? "auto routing…" : requestedModel}</span>
            </Badge>
          ) : null}
          {custom?.reasoningEffort && custom.reasoningEffort !== "auto" && (
            <span className="font-mono text-[10px] text-muted-foreground">
              effort:{custom.reasoningEffort}
            </span>
          )}
          {!isRunning && plainText && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  disabled={!speechSynthSupported}
                  onClick={() => onSpeak(msgId, plainText)}
                  className={cn(
                    "ml-auto inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40",
                    isSpeaking && "bg-accent text-foreground",
                  )}
                  aria-label={isSpeaking ? "Stop reading" : "Read aloud"}
                >
                  {isSpeaking ? <VolumeX className="size-3" /> : <Volume2 className="size-3" />}
                </button>
              </TooltipTrigger>
              <TooltipContent>
                {speechSynthSupported
                  ? isSpeaking
                    ? "Stop reading"
                    : "Read aloud"
                  : "Speech synthesis not supported in this browser"}
              </TooltipContent>
            </Tooltip>
          )}
        </div>

        <div className="rounded-lg border border-border bg-card px-3.5 py-2.5">
          {!hasParts && isRunning && (
            <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>{requestedModel === "auto" ? "Routing request…" : "Generating…"}</span>
            </div>
          )}
          <MessagePrimitive.Parts
            components={{
              Text: ({ text }) => <MarkdownText text={text} />,
              Reasoning: ({ text, status }) => <ReasoningPanel text={text} status={status} />,
              tools: { Override: ToolCallCard },
            }}
          />
          {isError && (
            <div className="mt-2 flex items-start gap-2 rounded-md border border-rose-500/25 bg-rose-500/5 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
              <AlertCircle className="size-3.5 shrink-0 mt-0.5" />
              <span className="break-words">{errorText}</span>
            </div>
          )}
        </div>
      </div>
    </MessagePrimitive.Root>
  );
}

function ModelPicker({
  value,
  providers,
  onChange,
}: {
  value: string;
  providers: ProviderInfo[];
  onChange: (modelId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 10);
  }, [open]);

  const { readyGroups, otherGroups } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const ready: Array<{ provider: ProviderInfo; models: string[] }> = [];
    const other: Array<{ provider: ProviderInfo; models: string[] }> = [];
    for (const p of providers) {
      const matched = q
        ? p.models.filter(
            (m) =>
              `${p.id}/${m}`.toLowerCase().includes(q) || p.name.toLowerCase().includes(q),
          )
        : p.models;
      if (matched.length === 0) continue;
      if (p.saved || p.anonymous) ready.push({ provider: p, models: matched });
      else other.push({ provider: p, models: matched });
    }
    ready.sort(
      (a, b) =>
        Number(a.provider.beta) - Number(b.provider.beta) ||
        a.provider.name.localeCompare(b.provider.name),
    );
    other.sort(
      (a, b) =>
        Number(a.provider.beta) - Number(b.provider.beta) ||
        a.provider.name.localeCompare(b.provider.name),
    );
    return { readyGroups: ready, otherGroups: other };
  }, [providers, search]);

  const showAuto = !search.trim() || "auto best available router".includes(search.trim().toLowerCase());
  const slash = value.indexOf("/");
  const activeProv = slash > 0 ? providers.find((p) => p.id === value.slice(0, slash)) : undefined;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="max-w-[240px] font-mono text-[11.5px]">
          {value === "auto" ? (
            <Zap className="size-3.5 shrink-0" />
          ) : (
            <ProviderAvatar
              id={activeProv?.id ?? value.slice(0, slash)}
              name={activeProv?.name}
              size="xs"
            />
          )}
          <span className="truncate">{value === "auto" ? "auto" : value}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[330px] p-0" align="start">
        <div className="flex items-center gap-2 border-b border-border px-2.5 h-9">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search 100+ models…"
            className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          {search && (
            <button type="button" onClick={() => setSearch("")} className="text-muted-foreground hover:text-foreground">
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <div className="max-h-[340px] overflow-y-auto p-1.5 space-y-2">
          {showAuto && (
            <button
              type="button"
              onClick={() => {
                onChange("auto");
                setOpen(false);
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors",
                value === "auto" ? "bg-muted text-foreground" : "hover:bg-muted/60",
              )}
            >
              <Zap className="size-3.5 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium">auto (best available)</div>
                <div className="text-[10.5px] text-muted-foreground">
                  Routes across healthy connected providers
                </div>
              </div>
              {value === "auto" && <Check className="size-3.5 shrink-0" />}
            </button>
          )}

          {[
            { title: "Connected", groups: readyGroups },
            { title: "Other Providers", groups: otherGroups },
          ].map(
            (section) =>
              section.groups.length > 0 && (
                <div key={section.title}>
                  <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    {section.title}
                  </div>
                  {section.groups.map(({ provider, models }) => {
                    const st = providerStatus(provider);
                    return (
                      <div key={provider.id} className="mb-1">
                        <div className="flex items-center justify-between px-2 py-1 text-[11px] font-medium text-muted-foreground">
                          <span className="flex items-center gap-1.5">
                            <ProviderAvatar id={provider.id} name={provider.name} size="xs" />
                            {provider.name}
                          </span>
                          <StatusDot kind={st.kind} />
                        </div>
                        {models.map((m) => {
                          const full = `${provider.id}/${m}`;
                          return (
                            <button
                              key={full}
                              type="button"
                              onClick={() => {
                                onChange(full);
                                setOpen(false);
                              }}
                              className={cn(
                                "flex w-full items-center justify-between rounded-sm pl-8 pr-2 py-1 text-left font-mono text-[11px]",
                                value === full
                                  ? "bg-muted font-medium text-foreground"
                                  : "text-foreground/85 hover:bg-muted/60",
                              )}
                            >
                              <span className="truncate">{m}</span>
                              {value === full && <Check className="size-3 shrink-0" />}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              ),
          )}

          {!showAuto && readyGroups.length === 0 && otherGroups.length === 0 && (
            <div className="py-6 text-center text-xs text-muted-foreground">
              No models match "{search}".
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ChatThreadInner({
  chatId,
  initialRecords,
  initialTitle,
  providers,
  selectedModel,
  onSelectModel,
  reasoningEffort,
  onSelectEffort,
  supportsReasoning,
  activeProject,
  activeProjectId,
  workspaceRoot,
  approvalMode,
  onToggleApprovalMode,
  onToggleSidebar,
  sidebarOpen,
  apiKey,
  agentTools,
  toolMetaList,
  contextPreview,
  onRefreshOverview,
  onEnsureChat,
  onChatUpdated,
}: {
  chatId: string | null;
  initialRecords: ChatMessageRecord[];
  initialTitle: string;
  providers: ProviderInfo[];
  selectedModel: string;
  onSelectModel: (m: string) => void;
  reasoningEffort: ReasoningEffort;
  onSelectEffort: (e: ReasoningEffort) => void;
  supportsReasoning: boolean;
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  workspaceRoot: string;
  approvalMode: ApprovalMode;
  onToggleApprovalMode: () => void;
  onToggleSidebar: () => void;
  sidebarOpen: boolean;
  apiKey: string;
  agentTools: OpenAIToolDef[];
  toolMetaList: ToolMeta[];
  contextPreview: ContextPreviewResponse | null;
  onRefreshOverview: () => void;
  onEnsureChat: (titleHint: string) => Promise<string>;
  onChatUpdated: (updated: ChatRecord) => void;
}) {
  const { initialMessages, mediaMap: initMediaMap } = useMemo(
    () => toInitialThreadMessages(initialRecords),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [pendingApprovals, setPendingApprovals] = useState<Record<string, PendingApproval>>({});
  const [toolMeta, setToolMeta] = useState<Record<string, ToolUiMeta>>({});
  const [messageMedia, setMessageMedia] = useState<Record<string, AttachedMedia>>(initMediaMap);
  const [pendingImages, setPendingImages] = useState<ChatImageAttachment[]>([]);
  const [pendingFiles, setPendingFiles] = useState<ChatFileAttachment[]>([]);
  const [draggingOver, setDraggingOver] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectNotice, setConnectNotice] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState("");
  const [speakingId, setSpeakingId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const dragDepthRef = useRef(0);

  const speechRecCtor = useMemo(() => getSpeechRecognitionCtor(), []);
  const speechSynthSupported =
    typeof window !== "undefined" && "speechSynthesis" in window;

  const modelRef = useRef(selectedModel);
  const effortRef = useRef(reasoningEffort);
  const supportsReasoningRef = useRef(supportsReasoning);
  const approvalRef = useRef(approvalMode);
  const apiKeyRef = useRef(apiKey);
  const toolsRef = useRef(agentTools);
  const toolMetaCatalogRef = useRef<Record<string, ToolMeta>>({});
  const contextPreviewRef = useRef(contextPreview);
  const projectIdRef = useRef(activeProjectId);
  const pendingImagesRef = useRef(pendingImages);
  const pendingFilesRef = useRef(pendingFiles);
  const messageMediaRef = useRef(messageMedia);
  const chatIdRef = useRef(chatId);
  const chatTitleRef = useRef(initialTitle);
  const runtimeRef = useRef<ReturnType<typeof useLocalRuntime> | null>(null);

  const toolMetaCatalog = useMemo(() => {
    const map: Record<string, ToolMeta> = {};
    for (const m of toolMetaList) map[m.name] = m;
    return map;
  }, [toolMetaList]);

  modelRef.current = selectedModel;
  effortRef.current = reasoningEffort;
  supportsReasoningRef.current = supportsReasoning;
  approvalRef.current = approvalMode;
  apiKeyRef.current = apiKey;
  toolsRef.current = agentTools;
  toolMetaCatalogRef.current = toolMetaCatalog;
  contextPreviewRef.current = contextPreview;
  projectIdRef.current = activeProjectId;
  pendingImagesRef.current = pendingImages;
  pendingFilesRef.current = pendingFiles;
  messageMediaRef.current = messageMedia;
  chatIdRef.current = chatId;
  chatTitleRef.current = initialTitle;

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        /* ignore */
      }
      if (speechSynthSupported) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          /* ignore */
        }
      }
    };
  }, [speechSynthSupported]);

  const handleSpeak = useCallback(
    (id: string, text: string) => {
      if (!speechSynthSupported) return;
      try {
        window.speechSynthesis.cancel();
        if (speakingId === id) {
          setSpeakingId(null);
          return;
        }
        const utter = new SpeechSynthesisUtterance(text.slice(0, 4000));
        utter.onend = () => setSpeakingId((cur) => (cur === id ? null : cur));
        utter.onerror = () => setSpeakingId((cur) => (cur === id ? null : cur));
        setSpeakingId(id);
        window.speechSynthesis.speak(utter);
      } catch {
        setSpeakingId(null);
      }
    },
    [speakingId, speechSynthSupported],
  );

  const decideApproval = useCallback((toolCallId: string, approved: boolean) => {
    setPendingApprovals((prev) => {
      const entry = prev[toolCallId];
      if (entry) entry.resolve(approved);
      const next = { ...prev };
      delete next[toolCallId];
      return next;
    });
  }, []);

  const ingestFiles = useCallback(async (fileList: FileList | File[]) => {
    setAttachError(null);
    const files = Array.from(fileList);
    for (const file of files) {
      if (file.type.startsWith("image/")) {
        if (file.size > MAX_IMAGE_BYTES) {
          setAttachError(`Image "${file.name}" exceeds 8 MB limit.`);
          continue;
        }
        try {
          const dataUrl = await readFileAsDataUrl(file);
          setPendingImages((prev) => [
            ...prev,
            {
              id: makeUid("img"),
              name: file.name || "pasted-image.png",
              mime: file.type || "image/png",
              size: file.size,
              dataUrl,
            },
          ]);
        } catch (err) {
          setAttachError((err as Error).message);
        }
      } else {
        if (file.size > MAX_FILE_BYTES) {
          setAttachError(`File "${file.name}" exceeds 512 KB text limit.`);
          continue;
        }
        try {
          const text = await file.text();
          setPendingFiles((prev) => [
            ...prev,
            {
              id: makeUid("file"),
              name: file.name || "attachment.txt",
              mime: file.type || "text/plain",
              size: file.size,
              content: text,
            },
          ]);
        } catch (err) {
          setAttachError((err as Error).message);
        }
      }
    }
  }, []);

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault();
        ingestFiles(imageFiles);
      }
    },
    [ingestFiles],
  );

  const toggleDictation = useCallback(() => {
    if (!speechRecCtor) return;
    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      setListening(false);
      setInterimTranscript("");
      return;
    }
    try {
      const rec = new speechRecCtor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = navigator.language || "en-US";
      rec.onresult = (ev) => {
        let finalText = "";
        let interim = "";
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const r = ev.results[i];
          const t = r?.[0]?.transcript ?? "";
          if (r?.isFinal) finalText += t;
          else interim += t;
        }
        setInterimTranscript(interim);
        if (finalText.trim() && runtimeRef.current) {
          const cur = runtimeRef.current.thread.composer.getState().text;
          const next = cur ? `${cur.trimEnd()} ${finalText.trim()}` : finalText.trim();
          runtimeRef.current.thread.composer.setText(next);
        }
      };
      rec.onerror = () => {
        setListening(false);
        setInterimTranscript("");
      };
      rec.onend = () => {
        setListening(false);
        setInterimTranscript("");
      };
      recognitionRef.current = rec;
      setListening(true);
      rec.start();
    } catch {
      setListening(false);
    }
  }, [speechRecCtor, listening]);

  const persistSnapshot = useCallback(
    async (
      currentMsgs: readonly ThreadMessage[],
      assistantParts: ThreadAssistantMessagePart[],
      routedTo?: string,
      titleHint?: string,
    ) => {
      try {
        let id = chatIdRef.current;
        if (!id) {
          id = await onEnsureChat(titleHint || "New chat");
          chatIdRef.current = id;
        }
        const serialized = serializeThreadMessages(currentMsgs, messageMediaRef.current);
        const textParts = assistantParts
          .filter((p): p is { type: "text"; text: string } => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        const reasoningParts = assistantParts
          .filter((p): p is { type: "reasoning"; text: string } => p.type === "reasoning")
          .map((p) => p.text)
          .join("\n");
        const toolCalls = assistantParts
          .filter((p): p is Extract<ThreadAssistantMessagePart, { type: "tool-call" }> => p.type === "tool-call")
          .map((p) => ({
            id: p.toolCallId,
            name: p.toolName,
            args: (p.args && typeof p.args === "object" ? p.args : {}) as Record<string, unknown>,
            ...(p.result !== undefined ? { result: p.result } : {}),
            ...(p.isError ? { isError: true } : {}),
          }));
        serialized.push({
          id: makeUid("msg"),
          role: "assistant",
          content: textParts,
          ...(reasoningParts ? { reasoning: reasoningParts } : {}),
          ...(routedTo ? { routedTo } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          createdAt: Date.now(),
        });
        const nextTitle =
          (!chatTitleRef.current || chatTitleRef.current === "New chat") && titleHint
            ? titleHint.slice(0, 48)
            : undefined;
        if (nextTitle) chatTitleRef.current = nextTitle;
        const res = await api.updateChat(id, {
          ...(nextTitle ? { title: nextTitle } : {}),
          projectId: projectIdRef.current,
          model: modelRef.current,
          reasoningEffort: effortRef.current,
          messages: serialized,
        });
        onChatUpdated(res.chat);
      } catch {
        /* non-fatal persistence */
      }
    },
    [onEnsureChat, onChatUpdated],
  );

  const adapter = useMemo<ChatModelAdapter>(() => {
    return {
      async *run({ messages, abortSignal }) {
        const requestedModel = modelRef.current;
        const activeEffort = effortRef.current;
        const includeEffort = supportsReasoningRef.current && activeEffort !== "auto";
        const activePid = projectIdRef.current;

        // Bind any pending images / files to the newest user turn
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        let nextMediaMap = messageMediaRef.current;
        if (lastUser && (pendingImagesRef.current.length > 0 || pendingFilesRef.current.length > 0)) {
          const attached: AttachedMedia = {
            images: pendingImagesRef.current.slice(),
            attachments: pendingFilesRef.current.slice(),
          };
          nextMediaMap = { ...nextMediaMap, [lastUser.id]: attached };
          messageMediaRef.current = nextMediaMap;
          setMessageMedia(nextMediaMap);
          setPendingImages([]);
          setPendingFiles([]);
        }

        const titleHint = lastUser
          ? lastUser.content.map((p) => (p.type === "text" ? p.text : "")).join(" ").trim()
          : "";

        const contextPrompt = buildContextSystemPrompt(contextPreviewRef.current);
        const openaiMessages: OpenAIMessage[] = buildOpenAIHistory(
          messages,
          contextPrompt,
          nextMediaMap,
        );
        const allParts: ThreadAssistantMessagePart[] = [];
        let routedTo: string | undefined;

        const yieldNow = () => ({
          content: allParts.slice(),
          metadata: {
            custom: {
              requestedModel,
              ...(routedTo ? { routedTo } : {}),
              reasoningEffort: supportsReasoningRef.current ? activeEffort : undefined,
            },
          },
        });

        for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
          if (abortSignal.aborted) break;

          const headers: Record<string, string> = { "content-type": "application/json" };
          if (apiKeyRef.current) headers.authorization = `Bearer ${apiKeyRef.current}`;

          const payload: Record<string, unknown> = {
            model: requestedModel,
            messages: openaiMessages,
            stream: true,
          };
          if (toolsRef.current.length > 0) payload.tools = toolsRef.current;
          if (includeEffort) payload.reasoning_effort = activeEffort;

          const resp = await fetch(`${getApiBase()}/v1/chat/completions`, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: abortSignal,
          });

          const headerRouted = resp.headers.get("x-aibridge-routed-model");
          if (headerRouted && !routedTo) routedTo = headerRouted;

          if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            let msg = `HTTP ${resp.status}`;
            try {
              const obj = JSON.parse(errText) as { error?: { message?: string } | string };
              msg = typeof obj.error === "string" ? obj.error : obj.error?.message ?? msg;
            } catch {
              if (errText) msg = errText.slice(0, 300);
            }
            yield {
              content: allParts.slice(),
              status: { type: "incomplete", reason: "error", error: msg },
              metadata: { custom: { requestedModel, routedTo } },
            };
            return;
          }

          if (!resp.body) {
            yield {
              content: allParts.slice(),
              status: { type: "incomplete", reason: "error", error: "Empty response stream" },
              metadata: { custom: { requestedModel, routedTo } },
            };
            return;
          }

          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let turnText = "";
          let turnReasoning = "";
          let turnReasoningIdx = -1;
          let turnTextIdx = -1;
          const toolCalls = new Map<number, AccumToolCall>();
          const toolPartIndices = new Map<number, number>();
          let streamError: string | null = null;

          const syncReasoningPart = () => {
            if (!turnReasoning) return;
            const part: ThreadAssistantMessagePart = { type: "reasoning", text: turnReasoning };
            if (turnReasoningIdx === -1) {
              turnReasoningIdx = allParts.length;
              allParts.push(part);
            } else {
              allParts[turnReasoningIdx] = part;
            }
          };

          const syncTextPart = () => {
            if (!turnText) return;
            const part: ThreadAssistantMessagePart = { type: "text", text: turnText };
            if (turnTextIdx === -1) {
              turnTextIdx = allParts.length;
              allParts.push(part);
            } else {
              allParts[turnTextIdx] = part;
            }
          };

          const syncToolPart = (idx: number) => {
            const tc = toolCalls.get(idx);
            if (!tc) return;
            const part: ThreadAssistantMessagePart = {
              type: "tool-call",
              toolCallId: tc.id || `call_${turn}_${idx}`,
              toolName: tc.name || "tool",
              args: safeParseArgs(tc.argsText) as unknown as never,
              argsText: tc.argsText,
            };
            const existing = toolPartIndices.get(idx);
            if (existing === undefined) {
              toolPartIndices.set(idx, allParts.length);
              allParts.push(part);
            } else {
              allParts[existing] = part;
            }
          };

          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split(/\r?\n/);
              buffer = lines.pop() ?? "";
              let dirty = false;

              for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line || !line.startsWith("data:")) continue;
                const data = line.slice(5).trim();
                if (data === "[DONE]") continue;
                let parsed: Record<string, unknown>;
                try {
                  parsed = JSON.parse(data) as Record<string, unknown>;
                } catch {
                  continue;
                }
                if (parsed.error) {
                  const errObj = parsed.error as { message?: string } | string;
                  streamError =
                    typeof errObj === "string" ? errObj : errObj.message ?? "Stream error";
                  continue;
                }
                const xa = parsed.x_aibridge as { routed_to?: string } | undefined;
                if (xa?.routed_to && !routedTo) {
                  routedTo = xa.routed_to;
                  dirty = true;
                }
                const choices = parsed.choices as
                  | Array<{ delta?: Record<string, unknown> }>
                  | undefined;
                const delta = choices?.[0]?.delta;
                if (!delta) continue;

                const rDelta =
                  typeof delta.reasoning_content === "string"
                    ? delta.reasoning_content
                    : typeof delta.reasoning === "string"
                      ? delta.reasoning
                      : "";
                if (rDelta) {
                  turnReasoning += rDelta;
                  syncReasoningPart();
                  dirty = true;
                }

                if (typeof delta.content === "string" && delta.content) {
                  turnText += delta.content;
                  syncTextPart();
                  dirty = true;
                }

                if (Array.isArray(delta.tool_calls)) {
                  for (const tcRaw of delta.tool_calls as Array<Record<string, unknown>>) {
                    const idx = typeof tcRaw.index === "number" ? tcRaw.index : 0;
                    const cur = toolCalls.get(idx) ?? {
                      id: `call_${turn}_${idx}`,
                      name: "",
                      argsText: "",
                    };
                    if (typeof tcRaw.id === "string" && tcRaw.id) cur.id = tcRaw.id;
                    const fn = tcRaw.function as { name?: string; arguments?: string } | undefined;
                    if (typeof fn?.name === "string" && fn.name) cur.name += fn.name;
                    if (typeof fn?.arguments === "string" && fn.arguments)
                      cur.argsText += fn.arguments;
                    toolCalls.set(idx, cur);
                    syncToolPart(idx);
                    dirty = true;
                  }
                }
              }

              if (dirty) yield yieldNow();
            }
          } finally {
            reader.cancel().catch(() => {});
          }

          if (streamError) {
            yield {
              content: allParts.slice(),
              status: { type: "incomplete", reason: "error", error: streamError },
              metadata: { custom: { requestedModel, routedTo } },
            };
            void persistSnapshot(messages, allParts, routedTo, titleHint);
            return;
          }

          if (toolCalls.size === 0 || abortSignal.aborted) {
            yield {
              content: allParts.slice(),
              status: abortSignal.aborted
                ? { type: "incomplete", reason: "cancelled" }
                : { type: "complete", reason: "stop" },
              metadata: {
                custom: {
                  requestedModel,
                  ...(routedTo ? { routedTo } : {}),
                  reasoningEffort: supportsReasoningRef.current ? activeEffort : undefined,
                },
              },
            };
            void persistSnapshot(messages, allParts, routedTo, titleHint);
            return;
          }

          const orderedCalls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]);
          openaiMessages.push({
            role: "assistant",
            content: turnText || null,
            tool_calls: orderedCalls.map(([, tc]) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: tc.argsText || "{}" },
            })),
          });

          for (const [idx, tc] of orderedCalls) {
            if (abortSignal.aborted) break;
            const args = safeParseArgs(tc.argsText);
            const partIndex = toolPartIndices.get(idx);
            const catalogEntry = toolMetaCatalogRef.current[tc.name];
            const needsApproval =
              catalogEntry?.requiresApproval ??
              (DEFAULT_APPROVAL_TOOLS.has(tc.name) || tc.name.startsWith("mcp__"));

            let approved = true;
            if (approvalRef.current === "ask" && needsApproval) {
              let diffPreview: string | undefined;
              let previewNote: string | undefined;
              if (tc.name === "write_file" && typeof args.path === "string") {
                try {
                  const existing = await api.readFile(args.path, activePid);
                  diffPreview = computeSimpleDiff(existing.content, String(args.content ?? ""));
                  previewNote = `Overwrite ${args.path}`;
                } catch {
                  diffPreview = computeSimpleDiff("", String(args.content ?? ""));
                  previewNote = `Create ${args.path}`;
                }
              } else if (tc.name === "edit_file" && typeof args.path === "string") {
                try {
                  const existing = await api.readFile(args.path, activePid);
                  const target = String(args.target ?? "");
                  const replacement = String(args.replacement ?? "");
                  const next = target
                    ? existing.content.split(target).join(replacement)
                    : existing.content;
                  diffPreview = computeSimpleDiff(existing.content, next);
                  previewNote = `Edit ${args.path}`;
                } catch (e) {
                  previewNote = `Preview unavailable: ${(e as Error).message}`;
                }
              } else if (tc.name === "run_task") {
                previewNote = "Execute shell command in background runner";
              } else if (tc.name === "memory_delete") {
                previewNote = `Delete memory record ${String(args.id ?? "")}`;
              } else if (tc.name.startsWith("mcp__")) {
                previewNote = `Invoke MCP tool ${catalogEntry?.label ?? tc.name}`;
              }

              setToolMeta((prev) => ({
                ...prev,
                [tc.id]: { diffPreview, status: "pending-approval" },
              }));

              approved = await new Promise<boolean>((resolve) => {
                const onAbort = () => {
                  setPendingApprovals((prev) => {
                    const next = { ...prev };
                    delete next[tc.id];
                    return next;
                  });
                  resolve(false);
                };
                abortSignal.addEventListener("abort", onAbort, { once: true });
                setPendingApprovals((prev) => ({
                  ...prev,
                  [tc.id]: {
                    toolCallId: tc.id,
                    toolName: tc.name,
                    args,
                    diffPreview,
                    previewNote,
                    resolve: (ok) => {
                      abortSignal.removeEventListener("abort", onAbort);
                      resolve(ok);
                    },
                  },
                }));
              });
            }

            let toolResult: Record<string, unknown>;
            let isError = false;
            if (!approved) {
              toolResult = {
                denied: true,
                error: abortSignal.aborted ? "Cancelled by user" : "Denied by user",
              };
              isError = true;
              setToolMeta((prev) => ({
                ...prev,
                [tc.id]: { ...prev[tc.id], denied: true, status: "denied" },
              }));
            } else {
              try {
                toolResult = await api.runAgentTool(tc.name, args, activePid);
                const taskId = typeof toolResult.taskId === "string" ? toolResult.taskId : undefined;
                const diffPreview =
                  typeof toolResult.diffPreview === "string" ? toolResult.diffPreview : undefined;
                setToolMeta((prev) => ({
                  ...prev,
                  [tc.id]: {
                    ...prev[tc.id],
                    ...(diffPreview ? { diffPreview } : {}),
                    ...(taskId ? { taskId } : {}),
                    status: "done",
                  },
                }));
              } catch (err) {
                toolResult = { error: (err as Error).message };
                isError = true;
                setToolMeta((prev) => ({
                  ...prev,
                  [tc.id]: { ...prev[tc.id], status: "error" },
                }));
              }
            }

            if (partIndex !== undefined) {
              allParts[partIndex] = {
                type: "tool-call",
                toolCallId: tc.id,
                toolName: tc.name,
                args: args as unknown as never,
                argsText: tc.argsText,
                result: toolResult as unknown as never,
                isError,
              };
            }
            openaiMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify(toolResult),
            });
            yield yieldNow();
          }
        }

        yield {
          content: allParts.slice(),
          status: { type: "complete", reason: "stop" },
          metadata: { custom: { requestedModel, routedTo } },
        };
        void persistSnapshot(messages, allParts, routedTo, titleHint);
      },
    };
  }, [persistSnapshot]);

  const runtime = useLocalRuntime(adapter, { initialMessages });
  runtimeRef.current = runtime;

  const selectedProv = useMemo(() => {
    if (selectedModel === "auto" || selectedModel === "aibridge/auto") return null;
    const slash = selectedModel.indexOf("/");
    const id = slash > 0 ? selectedModel.slice(0, slash) : selectedModel;
    return providers.find((p) => p.id === id) ?? null;
  }, [selectedModel, providers]);

  const needsLoginBanner = useMemo(() => {
    if (selectedModel === "auto" || selectedModel === "aibridge/auto") {
      return providers.length > 0 && !providers.some((p) => (p.saved || p.anonymous) && !p.beta);
    }
    if (!selectedProv) return false;
    return !selectedProv.saved && !selectedProv.anonymous;
  }, [selectedModel, selectedProv, providers]);

  const handleConnect = async () => {
    const target = selectedProv ?? providers.find((p) => p.anonymous) ?? providers[0];
    if (!target) return;
    setConnecting(true);
    setConnectNotice(null);
    try {
      const res = await api.loginProvider(target.id);
      if (res.ok) {
        setConnectNotice(`Connected ${target.name}.`);
        onRefreshOverview();
      } else {
        setConnectNotice(res.error ?? `Run \`aibridge login ${target.id}\` to sign in.`);
      }
    } catch (err) {
      setConnectNotice((err as Error).message);
    } finally {
      setConnecting(false);
    }
  };

  const handleSendWithAttachmentsFallback = () => {
    const hasMedia = pendingImages.length > 0 || pendingFiles.length > 0;
    const text = runtime.thread.composer.getState().text;
    if (!text.trim() && hasMedia) {
      runtime.thread.composer.setText("Inspect the attached item(s).");
      setTimeout(() => runtime.thread.composer.send(), 0);
    }
  };

  const memCount = contextPreview?.memories.length ?? 0;
  const skillCount = contextPreview?.enabledSkills.length ?? 0;
  const mcpCount = contextPreview?.mcpTools.length ?? 0;
  const hasAttachments = pendingImages.length > 0 || pendingFiles.length > 0;

  const toolContextValue = useMemo<ChatToolContextValue>(
    () => ({
      pendingApprovals,
      decideApproval,
      toolMeta,
      toolMetaCatalog,
      activeProjectId,
      messageMedia,
      speakingId,
      onSpeak: handleSpeak,
      speechSynthSupported,
    }),
    [
      pendingApprovals,
      decideApproval,
      toolMeta,
      toolMetaCatalog,
      activeProjectId,
      messageMedia,
      speakingId,
      handleSpeak,
      speechSynthSupported,
    ],
  );

  return (
    <TooltipProvider delayDuration={200}>
      <ChatToolContext.Provider value={toolContextValue}>
        <AssistantRuntimeProvider runtime={runtime}>
          <div
            className="relative flex min-w-0 flex-1 flex-col h-full min-h-0"
            onDragEnter={(e) => {
              if (!e.dataTransfer.types.includes("Files")) return;
              e.preventDefault();
              dragDepthRef.current++;
              setDraggingOver(true);
            }}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes("Files")) return;
              e.preventDefault();
            }}
            onDragLeave={() => {
              dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
              if (dragDepthRef.current === 0) setDraggingOver(false);
            }}
            onDrop={(e) => {
              if (!e.dataTransfer.files?.length) return;
              e.preventDefault();
              dragDepthRef.current = 0;
              setDraggingOver(false);
              ingestFiles(e.dataTransfer.files);
            }}
          >
            {/* Drag-and-drop overlay */}
            {draggingOver && (
              <div className="pointer-events-none fixed inset-0 lg:absolute z-50 flex items-center justify-center bg-background/85 backdrop-blur-[1px] border-2 border-dashed border-foreground/40 m-2 rounded-lg">
                <div className="flex flex-col items-center gap-2 text-center">
                  <Upload className="size-7 text-foreground" />
                  <p className="text-sm font-medium text-foreground">Drop images or files to attach</p>
                  <p className="text-xs text-muted-foreground">Images sent as vision input · text/code attached cleanly</p>
                </div>
              </div>
            )}

            {/* Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-2 shrink-0">
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={onToggleSidebar}
                  title={sidebarOpen ? "Hide threads" : "Show threads"}
                  aria-label="Toggle threads sidebar"
                >
                  <PanelLeft className="size-3.5" />
                </Button>

                <ModelPicker value={selectedModel} providers={providers} onChange={onSelectModel} />

                {supportsReasoning ? (
                  <div
                    className="hidden sm:inline-flex items-center rounded-md border border-border bg-muted p-0.5"
                    role="group"
                    aria-label="Reasoning effort"
                  >
                    <Brain className="mx-1.5 size-3 text-muted-foreground" />
                    {EFFORT_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        title={opt.hint}
                        onClick={() => onSelectEffort(opt.value)}
                        className={cn(
                          "rounded-sm px-2 py-0.5 text-[11px] font-medium transition-colors",
                          reasoningEffort === opt.value
                            ? "bg-card text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                ) : (
                  <Badge variant="outline" className="hidden sm:inline-flex text-[10.5px]">
                    No reasoning
                  </Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {/* Active project badge */}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="inline-flex h-7 max-w-[180px] items-center gap-1.5 rounded-md border border-border bg-background px-2 text-[11px] text-muted-foreground">
                      {activeProject ? (
                        <Folder className="size-3 shrink-0" />
                      ) : (
                        <Globe className="size-3 shrink-0" />
                      )}
                      <span className="truncate font-mono">
                        {activeProject ? activeProject.name : "Global"}
                      </span>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    {activeProject ? activeProject.root : workspaceRoot || "Global workspace"}
                  </TooltipContent>
                </Tooltip>

                {/* Context preview popover */}
                <Popover>
                  <PopoverTrigger asChild>
                    <Button variant="outline" size="xs" className="h-7 gap-1.5 font-mono text-[10.5px] tabular-nums">
                      <Layers className="size-3" />
                      <span>
                        {memCount}M · {skillCount}S · {mcpCount}T
                      </span>
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-80 space-y-2.5 p-3">
                    <div className="text-xs font-semibold text-foreground">Injected Context</div>
                    <div className="space-y-2 text-[11px]">
                      <div>
                        <div className="font-medium text-muted-foreground mb-1">
                          Memories ({memCount})
                        </div>
                        {memCount === 0 ? (
                          <div className="text-muted-foreground/70">None active</div>
                        ) : (
                          <ul className="space-y-0.5 max-h-24 overflow-y-auto">
                            {contextPreview!.memories.map((m) => (
                              <li key={m.id} className="truncate text-foreground">
                                · {m.title} <span className="text-muted-foreground">({m.scope})</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <div className="font-medium text-muted-foreground mb-1">
                          Enabled Skills ({skillCount})
                        </div>
                        {skillCount === 0 ? (
                          <div className="text-muted-foreground/70">None enabled</div>
                        ) : (
                          <ul className="space-y-0.5 max-h-24 overflow-y-auto">
                            {contextPreview!.enabledSkills.map((s) => (
                              <li key={s.id} className="truncate text-foreground">
                                · {s.name}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <div className="font-medium text-muted-foreground mb-1">
                          Connected MCP Tools ({mcpCount})
                        </div>
                        {mcpCount === 0 ? (
                          <div className="text-muted-foreground/70">No connected MCP tools</div>
                        ) : (
                          <ul className="space-y-0.5 max-h-24 overflow-y-auto font-mono">
                            {contextPreview!.mcpTools.map((t) => (
                              <li key={t.exposedName} className="truncate text-foreground">
                                · {t.serverName}: {t.toolName}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  </PopoverContent>
                </Popover>

                {/* Approval mode toggle */}
                <Button
                  variant={approvalMode === "ask" ? "outline" : "secondary"}
                  size="xs"
                  className="h-7"
                  onClick={onToggleApprovalMode}
                  title={
                    approvalMode === "ask"
                      ? "Prompt before file writes, shell commands, memory deletes, and MCP calls"
                      : "Execute tools automatically without prompting"
                  }
                >
                  {approvalMode === "ask" ? (
                    <ShieldAlert className="size-3 text-amber-600 dark:text-amber-400" />
                  ) : (
                    <ShieldCheck className="size-3 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span>{approvalMode === "ask" ? "Ask" : "Auto-run"}</span>
                </Button>
              </div>
            </div>

            {/* Login banner */}
            {(needsLoginBanner || connectNotice) && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-amber-500/5 px-4 py-1.5 text-xs text-amber-700 dark:text-amber-400 shrink-0">
                <div className="flex min-w-0 items-center gap-2">
                  <AlertCircle className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {connectNotice ??
                      (selectedProv
                        ? `${selectedProv.name} has no saved session.`
                        : "No non-beta provider connected yet. Auto will try anonymous providers.")}
                  </span>
                </div>
                {needsLoginBanner && (
                  <Button size="xs" variant="outline" disabled={connecting} onClick={handleConnect}>
                    <LogIn />
                    <span>{connecting ? "Connecting…" : "Connect"}</span>
                  </Button>
                )}
              </div>
            )}

            {/* Thread */}
            <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col">
              <ThreadPrimitive.Viewport className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
                <div className="mx-auto flex w-full max-w-[820px] flex-col">
                  <ThreadPrimitive.Empty>
                    <div className="flex flex-col items-center justify-center py-12 text-center">
                      <span className="inline-flex size-10 items-center justify-center rounded-lg border border-border bg-card text-foreground">
                        <MessageSquare className="size-5" />
                      </span>
                      <h2 className="mt-3 text-base font-semibold tracking-tight text-foreground">
                        {activeProject ? activeProject.name : "New conversation"}
                      </h2>
                      <p className="mt-1 max-w-md text-xs text-muted-foreground tabular-nums">
                        {agentTools.length} tools loaded · {memCount} memories · {skillCount} skills · {mcpCount} MCP tools
                      </p>
                      <div className="mt-6 grid w-full max-w-[720px] grid-cols-1 gap-2.5 sm:grid-cols-3 text-left">
                        {STARTER_PROMPTS.map((s) => (
                          <ThreadPrimitive.Suggestion
                            key={s.title}
                            prompt={s.prompt}
                            send
                            className="flex flex-col gap-1 rounded-md border border-border bg-card p-3 transition-colors hover:bg-muted/60 text-left cursor-pointer"
                          >
                            <span className="text-xs font-medium text-foreground">{s.title}</span>
                            <span className="text-[11px] text-muted-foreground">{s.description}</span>
                          </ThreadPrimitive.Suggestion>
                        ))}
                      </div>
                    </div>
                  </ThreadPrimitive.Empty>

                  <ThreadPrimitive.Messages>
                    {({ message }) =>
                      message.role === "user" ? <UserMessageBubble /> : <AssistantMessageBubble />
                    }
                  </ThreadPrimitive.Messages>
                </div>
              </ThreadPrimitive.Viewport>

              {/* Composer */}
              <div className="shrink-0 border-t border-border bg-card px-4 py-3 sm:px-6">
                <div className="mx-auto w-full max-w-[820px] space-y-2">
                  {attachError && (
                    <div className="flex items-center justify-between rounded-md border border-rose-500/25 bg-rose-500/5 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-400">
                      <span>{attachError}</span>
                      <button type="button" onClick={() => setAttachError(null)}>
                        <X className="size-3" />
                      </button>
                    </div>
                  )}

                  {listening && (
                    <div className="flex items-center gap-2 rounded-md border border-border bg-muted px-2.5 py-1 text-[11px] text-foreground">
                      <span className="size-1.5 rounded-full bg-rose-500 animate-pulse" />
                      <span className="font-medium">Listening</span>
                      {interimTranscript && (
                        <span className="truncate text-muted-foreground italic">{interimTranscript}</span>
                      )}
                    </div>
                  )}

                  {hasAttachments && (
                    <div className="flex flex-wrap items-center gap-2">
                      {pendingImages.map((img) => (
                        <div
                          key={img.id}
                          className="group relative size-14 overflow-hidden rounded-md border border-border bg-muted"
                        >
                          <img src={img.dataUrl} alt={img.name} className="size-full object-cover" />
                          <button
                            type="button"
                            onClick={() =>
                              setPendingImages((prev) => prev.filter((x) => x.id !== img.id))
                            }
                            className="absolute right-0.5 top-0.5 inline-flex size-4 items-center justify-center rounded-sm bg-black/75 text-white hover:bg-black"
                            aria-label={`Remove ${img.name}`}
                          >
                            <X className="size-2.5" />
                          </button>
                        </div>
                      ))}
                      {pendingFiles.map((f) => (
                        <div
                          key={f.id}
                          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted px-2 py-1 text-[11px]"
                        >
                          <FileText className="size-3 text-muted-foreground" />
                          <span className="max-w-[160px] truncate font-mono text-foreground">{f.name}</span>
                          <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                            {formatBytes(f.size)}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              setPendingFiles((prev) => prev.filter((x) => x.id !== f.id))
                            }
                            className="text-muted-foreground hover:text-foreground"
                            aria-label={`Remove ${f.name}`}
                          >
                            <X className="size-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    accept="image/*,.txt,.md,.json,.js,.ts,.tsx,.jsx,.css,.html,.yaml,.yml,.toml,.csv,.log,.py,.go,.rs,.sh,.ps1,.sql,.xml"
                    onChange={(e) => {
                      if (e.target.files?.length) ingestFiles(e.target.files);
                      e.target.value = "";
                    }}
                  />

                  <ComposerPrimitive.Root className="flex items-end gap-1.5 rounded-lg border border-input bg-background p-1.5 focus-within:ring-2 focus-within:ring-ring/25">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => fileInputRef.current?.click()}
                          aria-label="Attach files"
                        >
                          <Paperclip className="size-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Attach images or text/code files (or drop / paste Ctrl+V)</TooltipContent>
                    </Tooltip>

                    <ComposerPrimitive.Input
                      onPaste={handlePaste}
                      placeholder={
                        selectedModel === "auto"
                          ? "Message Auto Router (Ctrl+V images, drop files)…"
                          : `Message ${selectedModel}…`
                      }
                      rows={1}
                      maxRows={6}
                      className="max-h-36 min-h-[34px] flex-1 resize-none bg-transparent px-1.5 py-1.5 text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none"
                    />

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span>
                          <Button
                            variant={listening ? "destructive" : "ghost"}
                            size="icon-sm"
                            disabled={!speechRecCtor}
                            onClick={toggleDictation}
                            aria-label={listening ? "Stop voice input" : "Start voice input"}
                          >
                            {listening ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
                          </Button>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        {speechRecCtor
                          ? listening
                            ? "Stop dictation"
                            : "Voice input"
                          : "Voice input (Web Speech API) is not supported in this browser"}
                      </TooltipContent>
                    </Tooltip>

                    <AuiIf condition={(s) => s.thread.isRunning}>
                      <ComposerPrimitive.Cancel
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        title="Stop generating"
                      >
                        <Square className="size-3 fill-current" />
                      </ComposerPrimitive.Cancel>
                    </AuiIf>

                    <AuiIf condition={(s) => !s.thread.isRunning}>
                      {hasAttachments ? (
                        <button
                          type="button"
                          onClick={handleSendWithAttachmentsFallback}
                          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground hover:bg-primary/90"
                          title="Send"
                        >
                          <ArrowUp className="size-4" />
                        </button>
                      ) : (
                        <ComposerPrimitive.Send
                          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
                          title="Send"
                        >
                          <ArrowUp className="size-4" />
                        </ComposerPrimitive.Send>
                      )}
                    </AuiIf>
                  </ComposerPrimitive.Root>

                  <div className="flex items-center justify-between px-0.5 text-[10.5px] text-muted-foreground">
                    <span className="truncate font-mono">
                      {selectedModel === "auto" ? "auto" : selectedModel}
                      {supportsReasoning ? ` · effort:${reasoningEffort}` : ""}
                    </span>
                    <span className="shrink-0">Enter send · Shift+Enter newline · Ctrl+V image</span>
                  </div>
                </div>
              </div>
            </ThreadPrimitive.Root>
          </div>
        </AssistantRuntimeProvider>
      </ChatToolContext.Provider>
    </TooltipProvider>
  );
}

export function ChatPage({
  providers,
  projects,
  onProjectsChange,
  activeProjectId,
  onSelectProjectId,
  initialModel,
  workspaceRoot,
  onWorkspaceChange,
  onRefreshOverview,
}: {
  providers: ProviderInfo[];
  projects: ProjectRecord[];
  onProjectsChange: (next: ProjectRecord[]) => void;
  activeProjectId: string | null;
  onSelectProjectId: (id: string | null) => void;
  initialModel?: string;
  workspaceRoot: string;
  onWorkspaceChange: (root: string) => void;
  onRefreshOverview: () => void;
}) {
  const [chats, setChats] = useState<ChatRecord[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [activeChatRecords, setActiveChatRecords] = useState<ChatMessageRecord[]>([]);
  const [activeChatTitle, setActiveChatTitle] = useState("New chat");
  const [threadKey, setThreadKey] = useState(0);
  const [selectedModel, setSelectedModel] = useState<string>(initialModel || "auto");
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>("auto");
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("ask");
  const [agentTools, setAgentTools] = useState<OpenAIToolDef[]>([]);
  const [toolMetaList, setToolMetaList] = useState<ToolMeta[]>([]);
  const [contextPreview, setContextPreview] = useState<ContextPreviewResponse | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [threadSearch, setThreadSearch] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  // Project creation dialog
  const [projDialogOpen, setProjDialogOpen] = useState(false);
  const [projName, setProjName] = useState("");
  const [projRoot, setProjRoot] = useState("");
  const [projError, setProjError] = useState<string | null>(null);
  const [creatingProj, setCreatingProj] = useState(false);

  // Rename chat dialog
  const [renameTarget, setRenameTarget] = useState<ChatRecord | null>(null);
  const [renameText, setRenameText] = useState("");

  useEffect(() => {
    if (initialModel) setSelectedModel(initialModel);
  }, [initialModel]);

  const loadChats = useCallback(async () => {
    try {
      const res = await api.chats();
      setChats(res.chats ?? []);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    loadChats();
    api
      .config()
      .then((r) => {
        const key =
          r.config?.server?.apiKeyRecords?.[0]?.key ?? r.config?.server?.apiKeys?.[0] ?? "";
        setApiKey(key);
      })
      .catch(() => {});
    api
      .workspace()
      .then((w) => {
        if (w.root) onWorkspaceChange(w.root);
      })
      .catch(() => {});
  }, [loadChats, onWorkspaceChange]);

  useEffect(() => {
    api
      .agentTools(activeProjectId)
      .then((r) => {
        setAgentTools(r.tools ?? []);
        setToolMetaList(r.toolMeta ?? []);
      })
      .catch(() => {});
    api
      .contextPreview(activeProjectId)
      .then(setContextPreview)
      .catch(() => setContextPreview(null));
  }, [activeProjectId]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );

  const supportsReasoning = useMemo(
    () => modelSupportsReasoning(selectedModel, providers),
    [selectedModel, providers],
  );

  const handleOpenChat = async (chat: ChatRecord) => {
    try {
      const res = await api.chat(chat.id);
      const full = res.chat;
      setActiveChatId(full.id);
      setActiveChatTitle(full.title);
      setActiveChatRecords(full.messages ?? []);
      onSelectProjectId(full.projectId ?? null);
      setSelectedModel(full.model || "auto");
      setReasoningEffort((full.reasoningEffort as ReasoningEffort) || "auto");
      setThreadKey((k) => k + 1);
    } catch {
      /* fallback */
    }
  };

  const handleNewChat = async (projectId: string | null) => {
    onSelectProjectId(projectId);
    try {
      const res = await api.createChat({
        title: "New chat",
        projectId,
        model: selectedModel || "auto",
        reasoningEffort,
      });
      const created = res.chat;
      setChats((prev) => [created, ...prev]);
      setActiveChatId(created.id);
      setActiveChatTitle(created.title);
      setActiveChatRecords([]);
      setThreadKey((k) => k + 1);
    } catch {
      setActiveChatId(null);
      setActiveChatTitle("New chat");
      setActiveChatRecords([]);
      setThreadKey((k) => k + 1);
    }
  };

  const handleEnsureChat = useCallback(
    async (titleHint: string): Promise<string> => {
      const res = await api.createChat({
        title: titleHint.trim().slice(0, 48) || "New chat",
        projectId: activeProjectId,
        model: selectedModel || "auto",
        reasoningEffort,
      });
      setChats((prev) => [res.chat, ...prev]);
      setActiveChatId(res.chat.id);
      setActiveChatTitle(res.chat.title);
      return res.chat.id;
    },
    [activeProjectId, selectedModel, reasoningEffort],
  );

  const handleChatUpdated = useCallback((updated: ChatRecord) => {
    setChats((prev) => {
      const exists = prev.some((c) => c.id === updated.id);
      const next = exists ? prev.map((c) => (c.id === updated.id ? updated : c)) : [updated, ...prev];
      return next.slice().sort((a, b) => b.updatedAt - a.updatedAt);
    });
    setActiveChatTitle((cur) => (updated.id === activeChatId ? updated.title : cur));
  }, [activeChatId]);

  const handleDeleteChat = async (chat: ChatRecord) => {
    try {
      await api.deleteChat(chat.id);
      setChats((prev) => prev.filter((c) => c.id !== chat.id));
      if (activeChatId === chat.id) {
        setActiveChatId(null);
        setActiveChatTitle("New chat");
        setActiveChatRecords([]);
        setThreadKey((k) => k + 1);
      }
    } catch {
      /* ignore */
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !renameText.trim()) return;
    try {
      const res = await api.updateChat(renameTarget.id, { title: renameText.trim() });
      handleChatUpdated(res.chat);
      setRenameTarget(null);
    } catch {
      /* ignore */
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setProjError(null);
    setCreatingProj(true);
    try {
      const res = await api.createProject({ name: projName.trim(), root: projRoot.trim() });
      const next = [res.project, ...projects];
      onProjectsChange(next);
      onSelectProjectId(res.project.id);
      setProjDialogOpen(false);
      setProjName("");
      setProjRoot("");
    } catch (err) {
      setProjError((err as Error).message);
    } finally {
      setCreatingProj(false);
    }
  };

  const handleDeleteProject = async (p: ProjectRecord) => {
    try {
      await api.deleteProject(p.id);
      onProjectsChange(projects.filter((x) => x.id !== p.id));
      if (activeProjectId === p.id) onSelectProjectId(null);
      await loadChats();
    } catch {
      /* ignore */
    }
  };

  const filteredChats = useMemo(() => {
    const q = threadSearch.trim().toLowerCase();
    if (!q) return chats;
    return chats.filter((c) => c.title.toLowerCase().includes(q));
  }, [chats, threadSearch]);

  const globalChats = useMemo(
    () => filteredChats.filter((c) => !c.projectId),
    [filteredChats],
  );

  const renderGroup = (
    key: string,
    title: string,
    project: ProjectRecord | null,
    groupChats: ChatRecord[],
  ) => {
    const collapsed = Boolean(collapsedGroups[key]);
    return (
      <div key={key} className="space-y-0.5">
        <div className="group flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-sidebar-accent/60">
          <button
            type="button"
            onClick={() => setCollapsedGroups((g) => ({ ...g, [key]: !g[key] }))}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            {collapsed ? (
              <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
            )}
            {project ? (
              <Folder className="size-3 shrink-0 text-muted-foreground" />
            ) : (
              <Globe className="size-3 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate text-[11.5px] font-medium text-foreground">{title}</span>
            <span className="ml-auto font-mono text-[10px] text-muted-foreground tabular-nums">
              {groupChats.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => handleNewChat(project?.id ?? null)}
            className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            title={`New chat in ${title}`}
          >
            <Plus className="size-3" />
          </button>
          {project && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  aria-label="Project menu"
                >
                  <MoreHorizontal className="size-3" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => onSelectProjectId(project.id)}>
                  <FolderOpen />
                  <span>Set active</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => handleNewChat(project.id)}>
                  <Plus />
                  <span>New chat</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem destructive onClick={() => handleDeleteProject(project)}>
                  <Trash2 />
                  <span>Remove project</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {!collapsed && (
          <div className="space-y-0.5 pl-4">
            {groupChats.length === 0 ? (
              <div className="px-2 py-1 text-[10.5px] text-muted-foreground/70">No chats</div>
            ) : (
              groupChats.map((c) => {
                const active = activeChatId === c.id;
                return (
                  <div
                    key={c.id}
                    className={cn(
                      "group flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors",
                      active
                        ? "bg-card border border-border text-foreground shadow-xs"
                        : "border border-transparent text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => handleOpenChat(c)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="truncate text-[11.5px] font-medium">{c.title}</div>
                      <div className="truncate font-mono text-[9.5px] text-muted-foreground tabular-nums">
                        {relativeTime(c.updatedAt)}
                      </div>
                    </button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          className="rounded p-0.5 opacity-0 group-hover:opacity-100 focus:opacity-100 text-muted-foreground hover:text-foreground"
                          aria-label="Chat menu"
                        >
                          <MoreHorizontal className="size-3" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onClick={() => {
                            setRenameTarget(c);
                            setRenameText(c.title);
                          }}
                        >
                          <Pencil />
                          <span>Rename</span>
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem destructive onClick={() => handleDeleteChat(c)}>
                          <Trash2 />
                          <span>Delete</span>
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden">
      {/* Left Project-grouped thread sidebar */}
      {sidebarOpen && (
        <aside className="flex w-[250px] shrink-0 flex-col border-r border-border bg-sidebar">
          <div className="flex items-center justify-between gap-1.5 border-b border-sidebar-border p-2.5">
            <Button
              size="xs"
              className="flex-1"
              onClick={() => handleNewChat(activeProjectId)}
            >
              <Plus />
              <span>New Chat</span>
            </Button>
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                setProjError(null);
                setProjRoot(workspaceRoot || "");
                setProjDialogOpen(true);
              }}
              title="New Project"
            >
              <FolderPlus className="size-3.5" />
            </Button>
          </div>

          <div className="p-2 pb-1">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={threadSearch}
                onChange={(e) => setThreadSearch(e.target.value)}
                placeholder="Search threads…"
                className="h-7 pl-7 text-[11.5px]"
              />
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-2">
            {renderGroup("global", "Global", null, globalChats)}
            {projects.map((p) =>
              renderGroup(
                p.id,
                p.name,
                p,
                filteredChats.filter((c) => c.projectId === p.id),
              ),
            )}
          </div>
        </aside>
      )}

      {/* Main Chat panel */}
      <ChatThreadInner
        key={`${activeChatId ?? "draft"}-${threadKey}`}
        chatId={activeChatId}
        initialRecords={activeChatRecords}
        initialTitle={activeChatTitle}
        providers={providers}
        selectedModel={selectedModel}
        onSelectModel={setSelectedModel}
        reasoningEffort={reasoningEffort}
        onSelectEffort={setReasoningEffort}
        supportsReasoning={supportsReasoning}
        activeProject={activeProject}
        activeProjectId={activeProjectId}
        workspaceRoot={workspaceRoot}
        approvalMode={approvalMode}
        onToggleApprovalMode={() => setApprovalMode((m) => (m === "ask" ? "auto" : "ask"))}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        sidebarOpen={sidebarOpen}
        apiKey={apiKey}
        agentTools={agentTools}
        toolMetaList={toolMetaList}
        contextPreview={contextPreview}
        onRefreshOverview={onRefreshOverview}
        onEnsureChat={handleEnsureChat}
        onChatUpdated={handleChatUpdated}
      />

      {/* New Project dialog */}
      <Dialog open={projDialogOpen} onOpenChange={setProjDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>New Project</DialogTitle>
            <DialogDescription>
              Scope chats, file tools, tasks, memories, and skills to a folder on this PC.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateProject} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="proj-name">Name</Label>
              <Input
                id="proj-name"
                required
                value={projName}
                onChange={(e) => setProjName(e.target.value)}
                placeholder="my-app"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="proj-root">Folder Path</Label>
              <Input
                id="proj-root"
                required
                value={projRoot}
                onChange={(e) => setProjRoot(e.target.value)}
                placeholder="D:\projects\my-app"
                className="font-mono"
              />
            </div>
            {projError && (
              <div className="rounded-md border border-rose-500/25 bg-rose-500/5 px-2.5 py-1.5 text-xs text-rose-700 dark:text-rose-400">
                {projError}
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setProjDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={creatingProj || !projName.trim() || !projRoot.trim()}>
                {creatingProj ? "Adding…" : "Create Project"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Rename Chat dialog */}
      <Dialog open={Boolean(renameTarget)} onOpenChange={(v) => (!v ? setRenameTarget(null) : undefined)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Rename Chat</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleRenameSubmit} className="space-y-3">
            <Input
              autoFocus
              value={renameText}
              onChange={(e) => setRenameText(e.target.value)}
              placeholder="Thread title"
            />
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setRenameTarget(null)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!renameText.trim()}>
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
