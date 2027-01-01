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
  ActionBarMorePrimitive,
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  AttachmentPrimitive,
  AuiIf,
  BranchPickerPrimitive,
  ComposerPrimitive,
  CompositeAttachmentAdapter,
  ErrorPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  WebSpeechSynthesisAdapter,
  useAuiState,
  useLocalRuntime,
  useMessageTiming,
  useToolCallElapsed,
  type ChatModelAdapter,
  type FeedbackAdapter,
  type ThreadAssistantMessagePart,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  BookmarkPlus,
  BookOpen,
  Brain,
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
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
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Plug,
  Plus,
  RotateCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Square,
  TerminalSquare,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
  Zap,
} from "lucide-react";
import { api, getApiBase } from "@/lib/api";
import { TinyAsrDictationAdapter } from "@/lib/tinyasr-dictation";
import {
  CappedImageAttachmentAdapter,
  CodeAwareTextAttachmentAdapter,
  buildContextSystemPrompt,
  buildOpenAIHistory,
  computeSimpleDiff,
  contextWindowForModel,
  estimateTokensFromText,
  formatTokenCount,
  loadFeedbackMap,
  makeUid,
  modelSupportsReasoning,
  safeParseArgs,
  saveFeedbackEntry,
  serializeThreadMessages,
  shortModelLabel,
  toInitialThreadMessages,
  type OpenAIMessage,
} from "@/lib/chat-helpers";
import { copyText, formatDuration, providerStatus, relativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type {
  ChatMessageRecord,
  ChatMessageTiming,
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
  { value: "auto", label: "Auto", hint: "Provider default" },
  { value: "none", label: "Off", hint: "Disable extended thinking" },
  { value: "low", label: "Low", hint: "Light reasoning" },
  { value: "medium", label: "Medium", hint: "Balanced reasoning" },
  { value: "high", label: "High", hint: "Deep reasoning" },
  { value: "max", label: "Max", hint: "Maximum thinking budget" },
];

const DEFAULT_APPROVAL_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_binary_file",
  "delete_file",
  "move_file",
  "copy_file",
  "run_command",
  "run_task",
  "send_task_input",
  "kill_task",
  "memory_delete",
]);
const MAX_TOOL_TURNS = 12;

const STARTER_PROMPTS = [
  {
    title: "Map repository layout",
    prompt: "Inspect this project structure and explain the main modules and how to run it.",
  },
  {
    title: "Review README & scripts",
    prompt: "Read README.md and summarize it concisely with key commands and setup steps.",
  },
  {
    title: "Check environment",
    prompt: "Run a background task that prints the Node version and current directory, then check its output.",
  },
];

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

interface ChatToolContextValue {
  pendingApprovals: Record<string, PendingApproval>;
  decideApproval: (toolCallId: string, approved: boolean) => void;
  toolMeta: Record<string, ToolUiMeta>;
  toolMetaCatalog: Record<string, ToolMeta>;
  feedbackMap: Record<string, "positive" | "negative">;
  chatId: string | null;
  speechSupported: boolean;
  onSaveMemory: (text: string) => Promise<void>;
}

const ChatToolContext = createContext<ChatToolContextValue>({
  pendingApprovals: {},
  decideApproval: () => {},
  toolMeta: {},
  toolMetaCatalog: {},
  feedbackMap: {},
  chatId: null,
  speechSupported: false,
  onSaveMemory: async () => {},
});

interface AccumToolCall {
  id: string;
  name: string;
  argsText: string;
}

function formatSeconds(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  return `${(ms / 1000).toFixed(2)}s`;
}

function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <pre className="max-h-60 overflow-auto rounded-[8px] border border-border bg-[var(--terminal-bg)] p-2.5 font-mono text-[11.5px] leading-[1.45]">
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
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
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
        className="max-h-52 overflow-auto rounded-[8px] border border-border bg-[var(--terminal-bg)] p-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--terminal-text)] whitespace-pre-wrap break-words"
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
  const { pendingApprovals, decideApproval, toolMeta, toolMetaCatalog } =
    useContext(ChatToolContext);
  const elapsedMs = useToolCallElapsed();
  const pending = pendingApprovals[toolCallId];
  const meta = toolMeta[toolCallId];
  const catalogInfo = toolMetaCatalog[toolName];
  const isMcp = toolName.startsWith("mcp__") || catalogInfo?.category === "mcp";
  const isMemory = toolName.startsWith("memory_") || catalogInfo?.category === "memory";
  const isSkill = toolName.startsWith("skill_") || catalogInfo?.category === "skill";
  const isDiffTool = toolName === "write_file" || toolName === "edit_file";
  const isBgTaskTool = toolName === "run_task" || toolName === "get_task_status";
  const isCommandTool = toolName === "run_command";
  const isTaskTool = isBgTaskTool || isCommandTool || catalogInfo?.category === "task";

  const [expanded, setExpanded] = useState(isDiffTool || isBgTaskTool || isCommandTool);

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

  const targetLabel =
    parsedArgs.source !== undefined && parsedArgs.destination !== undefined
      ? `${String(parsedArgs.source)} → ${String(parsedArgs.destination)}`
      : String(
          parsedArgs.path ??
            parsedArgs.pattern ??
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
    <FilePenLine className="size-3.5 text-[var(--wait-text)]" />
  ) : toolName === "delete_file" ? (
    <Trash2 className="size-3.5 text-[var(--bad-text)]" />
  ) : toolName === "move_file" ? (
    <ArrowRightLeft className="size-3.5 text-[var(--wait-text)]" />
  ) : toolName === "copy_file" ? (
    <Copy className="size-3.5 text-muted-foreground" />
  ) : toolName === "create_directory" ? (
    <FolderPlus className="size-3.5 text-muted-foreground" />
  ) : toolName === "glob_files" ? (
    <Search className="size-3.5 text-muted-foreground" />
  ) : toolName === "file_info" ? (
    <FileText className="size-3.5 text-muted-foreground" />
  ) : toolName === "kill_task" ? (
    <Square className="size-3.5 text-[var(--bad-text)]" />
  ) : isTaskTool ? (
    <TerminalSquare className="size-3.5 text-[var(--ok-text)]" />
  ) : isMemory ? (
    <BrainCircuit className="size-3.5 text-[var(--track-text)]" />
  ) : isSkill ? (
    <BookOpen className="size-3.5 text-muted-foreground" />
  ) : isMcp ? (
    <Plug className="size-3.5 text-muted-foreground" />
  ) : toolName === "search_files" ? (
    <Search className="size-3.5 text-muted-foreground" />
  ) : toolName === "list_files" ? (
    <FolderOpen className="size-3.5 text-muted-foreground" />
  ) : (
    <FileCode2 className="size-3.5 text-muted-foreground" />
  );

  const categoryTag = isMcp
    ? "MCP"
    : isMemory
      ? "Memory"
      : isSkill
        ? "Skill"
        : isCommandTool
          ? "Terminal"
          : isTaskTool
            ? "Task"
            : "File";

  const statusBadge = pending ? (
    <StatusPill kind="warning" label="Approve" />
  ) : denied ? (
    <StatusPill kind="error" label="Denied" />
  ) : isError ? (
    <StatusPill kind="error" label="Error" />
  ) : result !== undefined ? (
    <StatusPill kind="ready" label="Done" />
  ) : (
    <span className="inline-flex items-center gap-1 rounded-[4px] bg-chip px-1.5 py-[3px] text-[11px] font-medium text-foreground">
      <Loader2 className="size-3 animate-spin" />
      <span>Running</span>
    </span>
  );

  return (
    <div
      className={cn(
        "my-2.5 max-w-[72ch] rounded-[10px] border bg-column/60 px-3 py-2 text-[12.5px]",
        pending
          ? "border-[var(--wait-text)]/40"
          : isError || denied
            ? "border-[var(--bad-text)]/35"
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
        <Badge variant="outline" className="text-[10px] px-1.5 py-0 shrink-0">
          {categoryTag}
        </Badge>
        <span className="font-medium text-foreground shrink-0">{displayName}</span>
        {targetLabel && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted-foreground">
            {targetLabel}
          </span>
        )}
        {elapsedMs !== undefined && (
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
            {(elapsedMs / 1000).toFixed(1)}s
          </span>
        )}
        <span className="ml-auto shrink-0">{statusBadge}</span>
      </button>

      {pending && (
        <div className="mt-2.5 space-y-2 border-t border-border pt-2.5">
          {pending.previewNote && (
            <div className="text-[12px] text-muted-foreground">{pending.previewNote}</div>
          )}
          {diffPreview && <DiffBlock diff={diffPreview} />}
          {(toolName === "run_task" || toolName === "run_command") && (
            <pre className="overflow-x-auto rounded-[8px] border border-border bg-[var(--terminal-bg)] px-3 py-2 font-mono text-[11.5px] text-amber-300">
              $ {String(parsedArgs.command ?? "")}
              {parsedArgs.cwd ? `\n(cwd: ${String(parsedArgs.cwd)})` : ""}
              {parsedArgs.shell && parsedArgs.shell !== "auto" ? `\n(shell: ${String(parsedArgs.shell)})` : ""}
            </pre>
          )}
          {!diffPreview && toolName !== "run_task" && toolName !== "run_command" && Object.keys(parsedArgs).length > 0 && (
            <pre className="max-h-32 overflow-auto rounded-[8px] border border-border bg-card p-2 font-mono text-[11px] text-foreground">
              {JSON.stringify(parsedArgs, null, 2)}
            </pre>
          )}
          <div className="flex items-center gap-2">
            <Button size="xs" onClick={() => decideApproval(toolCallId, true)}>
              <Check />
              <span>Approve &amp; run</span>
            </Button>
            <Button variant="outline" size="xs" onClick={() => decideApproval(toolCallId, false)}>
              <X />
              <span>Deny</span>
            </Button>
          </div>
        </div>
      )}

      {!pending && expanded && (
        <div className="mt-2 border-t border-border pt-2">
          {diffPreview && isDiffTool && <DiffBlock diff={diffPreview} />}
          {isBgTaskTool && taskId && !denied && !isError && (
            <LiveTaskPanel
              taskId={taskId}
              initialCommand={typeof parsedArgs.command === "string" ? parsedArgs.command : undefined}
            />
          )}
          {isCommandTool && resObj && !denied && !isError && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                <div className="flex min-w-0 items-center gap-2">
                  <StatusPill
                    kind={
                      resObj.timedOut === true
                        ? "warning"
                        : resObj.exitCode === 0
                          ? "ready"
                          : "error"
                    }
                    label={
                      resObj.timedOut === true
                        ? "Timed out"
                        : `Exit ${String(resObj.exitCode ?? "?")}`
                    }
                  />
                  <span className="truncate font-mono text-muted-foreground">
                    {typeof resObj.shell === "string" ? `${resObj.shell} · ` : ""}${" "}
                    {typeof parsedArgs.command === "string" ? parsedArgs.command : ""}
                  </span>
                </div>
                {typeof resObj.elapsedMs === "number" && (
                  <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                    {formatDuration(resObj.elapsedMs)}
                  </span>
                )}
              </div>
              <pre className="max-h-56 overflow-auto rounded-[8px] border border-border bg-[var(--terminal-bg)] p-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--terminal-text)] whitespace-pre-wrap break-words">
                {typeof resObj.stdout === "string" && resObj.stdout
                  ? resObj.stdout
                  : typeof resObj.stderr === "string" && resObj.stderr
                    ? ""
                    : "(no output)"}
                {typeof resObj.stderr === "string" && resObj.stderr ? (
                  <span className="text-rose-300">
                    {typeof resObj.stdout === "string" && resObj.stdout ? "\n" : ""}
                    {resObj.stderr}
                  </span>
                ) : null}
              </pre>
            </div>
          )}
          {!isBgTaskTool && !isCommandTool && !diffPreview && result !== undefined && (
            <pre className="max-h-48 overflow-auto rounded-[8px] border border-border bg-card p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words">
              {typeof result === "string"
                ? result.slice(0, 4000)
                : JSON.stringify(result, null, 2).slice(0, 4000)}
            </pre>
          )}
          {isError && result !== undefined && (
            <div className="mt-1 rounded-[6px] bg-[var(--bad-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--bad-text)]">
              {typeof resObj?.error === "string"
                ? resObj.error
                : typeof result === "string"
                  ? result
                  : JSON.stringify(result)}
            </div>
          )}
          {result === undefined && Object.keys(parsedArgs).length > 0 && (
            <pre className="max-h-36 overflow-auto rounded-[8px] border border-border bg-card p-2 font-mono text-[11px] text-muted-foreground">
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
    <div className="mb-2.5 max-w-[72ch]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
      >
        <Brain className={cn("size-3.5 shrink-0", running && "animate-pulse")} strokeWidth={1.6} />
        <span className="font-medium">{running ? "Thinking…" : "Thought process"}</span>
        <span className="font-mono text-[11px] opacity-75 tabular-nums">
          {text.length} chars
        </span>
        {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
      </button>
      {open && (
        <div className="mt-1 max-h-56 overflow-y-auto rounded-[8px] bg-column px-3.5 py-2.5 text-[12.5px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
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

/**
 * Native assistant-ui attachment chip used in both ComposerPrimitive.Attachments
 * and MessagePrimitive.Attachments.
 */
function AttachmentChip({ removable }: { removable: boolean }) {
  const type = useAuiState((s) => s.attachment.type);
  const content = useAuiState((s) => s.attachment.content);
  const file = useAuiState((s) =>
    "file" in s.attachment ? (s.attachment as { file?: File }).file : undefined,
  );
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  const embeddedImageUrl = useMemo(() => {
    if (type !== "image" || !content) return null;
    for (const part of content) {
      if (part.type === "image" && part.image) return part.image;
    }
    return null;
  }, [type, content]);

  useEffect(() => {
    if (embeddedImageUrl || type !== "image" || !file) {
      setBlobUrl(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [embeddedImageUrl, type, file]);

  const previewUrl = embeddedImageUrl ?? blobUrl;

  if (type === "image" && previewUrl) {
    return (
      <AttachmentPrimitive.Root className="group relative size-14 shrink-0 overflow-hidden rounded-[8px] border border-border bg-secondary">
        <img src={previewUrl} alt="attachment" className="size-full object-cover" />
        {removable && (
          <AttachmentPrimitive.Remove
            className="absolute right-0.5 top-0.5 inline-flex size-4 items-center justify-center rounded-[4px] bg-black/75 text-white hover:bg-black"
            aria-label="Remove attachment"
          >
            <X className="size-2.5" />
          </AttachmentPrimitive.Remove>
        )}
      </AttachmentPrimitive.Root>
    );
  }

  return (
    <AttachmentPrimitive.Root className="inline-flex h-8 max-w-[220px] items-center gap-1.5 rounded-[8px] border border-border bg-secondary px-2.5 text-[12px] text-foreground">
      <FileText className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.6} />
      <span className="truncate font-mono text-[11.5px]">
        <AttachmentPrimitive.Name />
      </span>
      {removable && (
        <AttachmentPrimitive.Remove
          className="ml-0.5 shrink-0 rounded-[4px] p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          aria-label="Remove attachment"
        >
          <X className="size-3" />
        </AttachmentPrimitive.Remove>
      )}
    </AttachmentPrimitive.Root>
  );
}

/**
 * Assistant timing chip matching assistant-ui's own demo popover:
 *   First token   5.89s
 *   Total         6.25s
 *   Speed         10.6 tok/s
 *   Chunks        4
 */
function MessageTimingBadge() {
  const nativeTiming = useMessageTiming();
  const custom = useAuiState((s) => s.message.metadata?.custom) as
    | { timing?: ChatMessageTiming }
    | undefined;
  const timing = nativeTiming ?? custom?.timing;

  if (!timing || timing.totalStreamTime === undefined) return null;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="ml-1 inline-flex h-7 items-center rounded-[6px] px-1.5 font-mono text-[12px] text-muted-foreground tabular-nums hover:bg-accent hover:text-foreground transition-colors"
          title="Streaming timing"
        >
          {formatSeconds(timing.totalStreamTime)}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={6}
        className="w-[216px] rounded-[10px] border border-border bg-popover p-3 text-[12.5px] shadow-[0_8px_24px_rgba(0,0,0,0.16)] dark:shadow-[0_12px_32px_rgba(0,0,0,0.5)]"
      >
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-4">
            <span className="text-muted-foreground">First token</span>
            <span className="font-mono text-foreground tabular-nums">
              {formatSeconds(timing.firstTokenTime)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-4">
            <span className="text-muted-foreground">Total</span>
            <span className="font-mono text-foreground tabular-nums">
              {formatSeconds(timing.totalStreamTime)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-4">
            <span className="text-muted-foreground">Speed</span>
            <span className="font-mono text-foreground tabular-nums">
              {timing.tokensPerSecond !== undefined
                ? `${timing.tokensPerSecond.toFixed(1)} tok/s`
                : "—"}
            </span>
          </div>
          <div className="flex items-center justify-between gap-4">
            <span className="text-muted-foreground">Chunks</span>
            <span className="font-mono text-foreground tabular-nums">
              {timing.totalChunks}
            </span>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function BranchPicker() {
  return (
    <BranchPickerPrimitive.Root
      hideWhenSingleBranch
      className="inline-flex items-center gap-0.5 text-[11.5px] text-muted-foreground tabular-nums ml-1"
    >
      <BranchPickerPrimitive.Previous className="inline-flex size-6 items-center justify-center rounded-[5px] hover:bg-accent hover:text-foreground disabled:opacity-35">
        <ChevronLeft className="size-3.5" />
      </BranchPickerPrimitive.Previous>
      <span className="px-1 font-mono text-[11px]">
        <BranchPickerPrimitive.Number /> / <BranchPickerPrimitive.Count />
      </span>
      <BranchPickerPrimitive.Next className="inline-flex size-6 items-center justify-center rounded-[5px] hover:bg-accent hover:text-foreground disabled:opacity-35">
        <ChevronRight className="size-3.5" />
      </BranchPickerPrimitive.Next>
    </BranchPickerPrimitive.Root>
  );
}

function UserEditComposer() {
  return (
    <MessagePrimitive.Root className="flex justify-end py-2">
      <ComposerPrimitive.Root className="w-full max-w-[78%] rounded-[14px] border border-input bg-card p-3 focus-within:border-foreground/30">
        <ComposerPrimitive.Input
          rows={2}
          autoFocus
          className="w-full resize-none bg-transparent text-[14px] leading-relaxed text-foreground focus:outline-none"
        />
        <div className="mt-2 flex items-center justify-end gap-1.5">
          <ComposerPrimitive.Cancel asChild>
            <Button variant="ghost" size="xs">
              Cancel
            </Button>
          </ComposerPrimitive.Cancel>
          <ComposerPrimitive.Send asChild>
            <Button size="xs">Update &amp; send</Button>
          </ComposerPrimitive.Send>
        </div>
      </ComposerPrimitive.Root>
    </MessagePrimitive.Root>
  );
}

function UserMessageBubble() {
  return (
    <AuiIf condition={(s) => s.message.composer.isEditing}>
      <UserEditComposer />
    </AuiIf>
  );
}

function UserMessageView() {
  const isEditing = useAuiState((s) => s.message.composer.isEditing);
  if (isEditing) return <UserMessageBubble />;

  return (
    <MessagePrimitive.Root className="group flex flex-col items-end py-2.5">
      <div className="max-w-[78%] space-y-2">
        <MessagePrimitive.Attachments>
          {() => (
            <div className="flex flex-wrap justify-end gap-1.5">
              <AttachmentChip removable={false} />
            </div>
          )}
        </MessagePrimitive.Attachments>

        <div className="rounded-[16px] bg-secondary px-4 py-2.5 text-[14.5px] leading-[1.55] text-foreground">
          <MessagePrimitive.Parts
            components={{
              Text: ({ text }) => (
                <div className="whitespace-pre-wrap break-words">{text}</div>
              ),
            }}
          />
        </div>
      </div>

      <ActionBarPrimitive.Root
        hideWhenRunning
        className="mt-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
      >
        <BranchPicker />
        <ActionBarPrimitive.Copy
          copiedDuration={1800}
          className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-accent hover:text-foreground [&[data-copied]_svg.icon-copy]:hidden [&:not([data-copied])_svg.icon-check]:hidden"
          title="Copy"
        >
          <Copy className="icon-copy size-3.5" strokeWidth={1.65} />
          <Check className="icon-check size-3.5 text-[var(--ok-text)]" strokeWidth={1.8} />
        </ActionBarPrimitive.Copy>
        <ActionBarPrimitive.Edit
          className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-accent hover:text-foreground"
          title="Edit message"
        >
          <Pencil className="size-3.5" strokeWidth={1.65} />
        </ActionBarPrimitive.Edit>
      </ActionBarPrimitive.Root>
    </MessagePrimitive.Root>
  );
}

/**
 * Borderless assistant message directly on the canvas, matching assistant-ui's own demo:
 * ActionBar below: Copy, ThumbsUp, ThumbsDown, Speak, Reload, More (…), Timing chip (6.25s).
 */
function AssistantMessageView() {
  const { feedbackMap, chatId, speechSupported, onSaveMemory } =
    useContext(ChatToolContext);
  const msgId = useAuiState((s) => s.message.id);
  const custom = useAuiState((s) => s.message.metadata?.custom) as
    | { routedTo?: string; requestedModel?: string; reasoningEffort?: string }
    | undefined;
  const isRunning = useAuiState((s) => s.message.status?.type === "running");
  const contentParts = useAuiState((s) => s.message.content);
  const hasParts = contentParts.length > 0;
  const submittedFeedback =
    feedbackMap[`${chatId ?? "draft"}:${msgId}`] ?? null;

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

  return (
    <MessagePrimitive.Root className="group flex flex-col items-start py-3.5">
      {/* Quiet route tag only when Auto Router or explicit effort is meaningful */}
      {(routedTo || (custom?.reasoningEffort && custom.reasoningEffort !== "auto")) && (
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {routedTo && (
            <span className="inline-flex items-center gap-1 rounded-[5px] bg-chip px-1.5 py-0.5 font-mono text-[10.5px]">
              <Zap className="size-2.5" strokeWidth={1.8} />
              <span>
                {requestedModel === "auto" ? `routed → ${routedTo}` : routedTo}
              </span>
            </span>
          )}
          {custom?.reasoningEffort && custom.reasoningEffort !== "auto" && (
            <span className="font-mono text-[10.5px] opacity-80">
              effort:{custom.reasoningEffort}
            </span>
          )}
        </div>
      )}

      {/* Borderless prose directly on canvas */}
      <div className="w-full min-w-0">
        {!hasParts && isRunning && (
          <div className="inline-flex items-center gap-2 text-[13.5px] text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            <span>{requestedModel === "auto" ? "Routing request…" : "Thinking…"}</span>
          </div>
        )}

        <MessagePrimitive.Parts
          components={{
            Text: ({ text }) => <MarkdownText text={text} />,
            Reasoning: ({ text, status }) => (
              <ReasoningPanel text={text} status={status} />
            ),
            tools: { Override: ToolCallCard },
          }}
        />

        <MessagePrimitive.Error>
          <ErrorPrimitive.Root className="mt-2 flex max-w-[72ch] items-start gap-2 rounded-[8px] bg-[var(--bad-bg)] px-3 py-2 text-[13px] text-[var(--bad-text)]">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <ErrorPrimitive.Message className="break-words" />
          </ErrorPrimitive.Root>
        </MessagePrimitive.Error>
      </div>

      {/* assistant-ui ActionBar directly below prose */}
      <ActionBarPrimitive.Root
        hideWhenRunning
        className="mt-2.5 flex flex-wrap items-center gap-0.5 text-muted-foreground"
      >
        <ActionBarPrimitive.Copy
          copiedDuration={1800}
          title="Copy"
          className="inline-flex size-7 items-center justify-center rounded-[6px] hover:bg-accent hover:text-foreground transition-colors [&[data-copied]_svg.icon-copy]:hidden [&:not([data-copied])_svg.icon-check]:hidden"
        >
          <Copy className="icon-copy size-[15px]" strokeWidth={1.6} />
          <Check className="icon-check size-[15px] text-[var(--ok-text)]" strokeWidth={1.8} />
        </ActionBarPrimitive.Copy>

        <ActionBarPrimitive.FeedbackPositive
          title="Good response"
          className={cn(
            "inline-flex size-7 items-center justify-center rounded-[6px] hover:bg-accent hover:text-foreground transition-colors",
            submittedFeedback === "positive" && "text-[var(--ok-text)] bg-[var(--ok-bg)]",
          )}
        >
          <ThumbsUp className="size-[15px]" strokeWidth={1.6} />
        </ActionBarPrimitive.FeedbackPositive>

        <ActionBarPrimitive.FeedbackNegative
          title="Bad response"
          className={cn(
            "inline-flex size-7 items-center justify-center rounded-[6px] hover:bg-accent hover:text-foreground transition-colors",
            submittedFeedback === "negative" && "text-[var(--bad-text)] bg-[var(--bad-bg)]",
          )}
        >
          <ThumbsDown className="size-[15px]" strokeWidth={1.6} />
        </ActionBarPrimitive.FeedbackNegative>

        {speechSupported && (
          <>
            <AuiIf condition={(s) => s.message.speech == null}>
              <ActionBarPrimitive.Speak
                title="Read aloud"
                className="inline-flex size-7 items-center justify-center rounded-[6px] hover:bg-accent hover:text-foreground transition-colors disabled:opacity-35"
              >
                <Volume2 className="size-[15px]" strokeWidth={1.6} />
              </ActionBarPrimitive.Speak>
            </AuiIf>
            <AuiIf condition={(s) => s.message.speech != null}>
              <ActionBarPrimitive.StopSpeaking
                title="Stop reading"
                className="inline-flex size-7 items-center justify-center rounded-[6px] bg-accent text-foreground transition-colors"
              >
                <VolumeX className="size-[15px]" strokeWidth={1.6} />
              </ActionBarPrimitive.StopSpeaking>
            </AuiIf>
          </>
        )}

        <ActionBarPrimitive.Reload
          title="Regenerate"
          className="inline-flex size-7 items-center justify-center rounded-[6px] hover:bg-accent hover:text-foreground transition-colors disabled:opacity-35"
        >
          <RotateCw className="size-[14.5px]" strokeWidth={1.6} />
        </ActionBarPrimitive.Reload>

        <ActionBarMorePrimitive.Root>
          <ActionBarMorePrimitive.Trigger
            title="More actions"
            className="inline-flex size-7 items-center justify-center rounded-[6px] hover:bg-accent hover:text-foreground transition-colors"
          >
            <MoreHorizontal className="size-[15px]" strokeWidth={1.6} />
          </ActionBarMorePrimitive.Trigger>
          <ActionBarMorePrimitive.Content
            align="start"
            sideOffset={6}
            className="z-50 min-w-[172px] rounded-[10px] border border-border bg-popover p-1 text-[12.5px] text-popover-foreground shadow-[0_8px_24px_rgba(0,0,0,0.14)] dark:shadow-[0_12px_32px_rgba(0,0,0,0.48)]"
          >
            <ActionBarPrimitive.ExportMarkdown asChild>
              <ActionBarMorePrimitive.Item className="flex cursor-pointer items-center gap-2 rounded-[6px] px-2.5 py-1.5 outline-none hover:bg-accent focus:bg-accent">
                <Download className="size-3.5 text-muted-foreground" />
                <span>Export Markdown</span>
              </ActionBarMorePrimitive.Item>
            </ActionBarPrimitive.ExportMarkdown>
            {plainText && (
              <ActionBarMorePrimitive.Item
                onSelect={() => {
                  void onSaveMemory(plainText);
                }}
                className="flex cursor-pointer items-center gap-2 rounded-[6px] px-2.5 py-1.5 outline-none hover:bg-accent focus:bg-accent"
              >
                <BookmarkPlus className="size-3.5 text-muted-foreground" />
                <span>Save to memory</span>
              </ActionBarMorePrimitive.Item>
            )}
            {plainText && (
              <ActionBarMorePrimitive.Item
                onSelect={() => {
                  void copyText(plainText);
                }}
                className="flex cursor-pointer items-center gap-2 rounded-[6px] px-2.5 py-1.5 outline-none hover:bg-accent focus:bg-accent"
              >
                <Copy className="size-3.5 text-muted-foreground" />
                <span>Copy plain text</span>
              </ActionBarMorePrimitive.Item>
            )}
          </ActionBarMorePrimitive.Content>
        </ActionBarMorePrimitive.Root>

        <MessageTimingBadge />
        <BranchPicker />
      </ActionBarPrimitive.Root>
    </MessagePrimitive.Root>
  );
}

/** Inline composer model picker styled like assistant-ui demo: [Z] GLM-5.3-Flash ⌄ */
function InlineModelPicker({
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
              `${p.id}/${m}`.toLowerCase().includes(q) ||
              p.name.toLowerCase().includes(q),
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

  const showAuto =
    !search.trim() ||
    "auto best available router".includes(search.trim().toLowerCase());
  const slash = value.indexOf("/");
  const activeProv =
    slash > 0 ? providers.find((p) => p.id === value.slice(0, slash)) : undefined;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 max-w-[210px] items-center gap-1.5 rounded-[7px] px-2 text-[13px] font-medium text-foreground/90 hover:bg-accent hover:text-foreground transition-colors"
          title={value === "auto" ? "Auto Router" : value}
        >
          {value === "auto" ? (
            <span className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-[4px] bg-primary text-primary-foreground">
              <Zap className="size-3" strokeWidth={2} />
            </span>
          ) : (
            <ProviderAvatar
              id={activeProv?.id ?? value.slice(0, slash)}
              name={activeProv?.name}
              size="xs"
              inverted
            />
          )}
          <span className="truncate">{shortModelLabel(value)}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-[330px] p-0" align="start" side="top">
        <div className="flex h-9 items-center gap-2 border-b border-border px-2.5">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search 100+ models…"
            className="w-full bg-transparent text-[12.5px] text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <div className="max-h-[320px] overflow-y-auto p-1.5 space-y-2">
          {showAuto && (
            <button
              type="button"
              onClick={() => {
                onChange("auto");
                setOpen(false);
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-[6px] px-2.5 py-2 text-left transition-colors",
                value === "auto" ? "bg-secondary text-foreground" : "hover:bg-accent",
              )}
            >
              <span className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-[4px] bg-primary text-primary-foreground">
                <Zap className="size-3" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-medium">Auto (best available)</div>
                <div className="text-[11px] text-muted-foreground">
                  Routes across healthy connected providers
                </div>
              </div>
              {value === "auto" && <Check className="size-3.5 shrink-0" />}
            </button>
          )}

          {[
            { title: "Connected", groups: readyGroups },
            { title: "Other providers", groups: otherGroups },
          ].map(
            (section) =>
              section.groups.length > 0 && (
                <div key={section.title}>
                  <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                    {section.title}
                  </div>
                  {section.groups.map(({ provider, models }) => {
                    const st = providerStatus(provider);
                    return (
                      <div key={provider.id} className="mb-1">
                        <div className="flex items-center justify-between px-2 py-1 text-[11.5px] font-medium text-muted-foreground">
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
                                "flex w-full items-center justify-between rounded-[5px] pl-8 pr-2 py-1 text-left font-mono text-[11.5px]",
                                value === full
                                  ? "bg-secondary font-medium text-foreground"
                                  : "text-foreground/85 hover:bg-accent",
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
            <div className="py-6 text-center text-[12px] text-muted-foreground">
              No models match "{search}".
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Real context window meter inside the composer toolbar (e.g. "12k / 128k"). */
function ContextWindowMeter({
  selectedModel,
  providers,
  contextPrompt,
}: {
  selectedModel: string;
  providers: ProviderInfo[];
  contextPrompt: string;
}) {
  const messages = useAuiState((s) => s.thread.messages);
  const composerText = useAuiState((s) => s.composer.text);

  const usedTokens = useMemo(() => {
    let total = estimateTokensFromText(contextPrompt) + estimateTokensFromText(composerText);
    for (const m of messages) {
      for (const p of m.content) {
        if (p.type === "text" || p.type === "reasoning") {
          total += estimateTokensFromText(p.text);
        } else if (p.type === "tool-call") {
          total += estimateTokensFromText(p.argsText ?? "");
          if (p.result !== undefined) {
            total += estimateTokensFromText(
              typeof p.result === "string" ? p.result : JSON.stringify(p.result),
            );
          }
        }
      }
    }
    return total;
  }, [messages, composerText, contextPrompt]);

  const limit = useMemo(
    () => contextWindowForModel(selectedModel, providers),
    [selectedModel, providers],
  );
  const pct = Math.min(100, Math.round((usedTokens / Math.max(limit, 1)) * 100));

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            "hidden sm:inline-flex items-center px-1.5 font-mono text-[12px] tabular-nums select-none",
            pct >= 90
              ? "text-[var(--bad-text)]"
              : pct >= 75
                ? "text-[var(--wait-text)]"
                : "text-muted-foreground",
          )}
        >
          {formatTokenCount(usedTokens)} / {formatTokenCount(limit)}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">
        Estimated context usage: {usedTokens.toLocaleString()} / {limit.toLocaleString()} tokens ({pct}%)
      </TooltipContent>
    </Tooltip>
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
  const initialMessages = useMemo(
    () => toInitialThreadMessages(initialRecords),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [pendingApprovals, setPendingApprovals] = useState<Record<string, PendingApproval>>({});
  const [toolMeta, setToolMeta] = useState<Record<string, ToolUiMeta>>({});
  const [feedbackMap, setFeedbackMap] = useState<Record<string, "positive" | "negative">>(() =>
    loadFeedbackMap(),
  );
  const [connecting, setConnecting] = useState(false);
  const [connectNotice, setConnectNotice] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [dictationStatus, setDictationStatus] = useState<string | null>(null);

  const speechSupported =
    typeof window !== "undefined" && "speechSynthesis" in window;
  const dictationSupported = useMemo(() => {
    try {
      return TinyAsrDictationAdapter.isSupported();
    } catch {
      return false;
    }
  }, []);

  const modelRef = useRef(selectedModel);
  const effortRef = useRef(reasoningEffort);
  const supportsReasoningRef = useRef(supportsReasoning);
  const approvalRef = useRef(approvalMode);
  const apiKeyRef = useRef(apiKey);
  const toolsRef = useRef(agentTools);
  const toolMetaCatalogRef = useRef<Record<string, ToolMeta>>({});
  const contextPreviewRef = useRef(contextPreview);
  const projectIdRef = useRef(activeProjectId);
  const chatIdRef = useRef(chatId);
  const chatTitleRef = useRef(initialTitle);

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
  chatIdRef.current = chatId;
  chatTitleRef.current = initialTitle;

  const contextPrompt = useMemo(
    () => buildContextSystemPrompt(contextPreview),
    [contextPreview],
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

  const handleSaveMemory = useCallback(async (text: string) => {
    try {
      const title = text.replace(/\s+/g, " ").trim().slice(0, 48) || "Saved note";
      await api.createMemory({
        scope: projectIdRef.current ? "project" : "global",
        projectId: projectIdRef.current,
        title,
        content: text.slice(0, 4000),
        tags: ["chat"],
      });
      setToast("Saved to memory.");
      setTimeout(() => setToast(null), 2200);
    } catch (e) {
      setToast(`Failed to save memory: ${(e as Error).message}`);
      setTimeout(() => setToast(null), 3000);
    }
  }, []);

  const persistSnapshot = useCallback(
    async (
      currentMsgs: Parameters<typeof serializeThreadMessages>[0],
      assistantParts: ThreadAssistantMessagePart[],
      meta: { routedTo?: string; timing?: ChatMessageTiming },
      titleHint?: string,
    ) => {
      try {
        let id = chatIdRef.current;
        if (!id) {
          id = await onEnsureChat(titleHint || "New chat");
          chatIdRef.current = id;
        }
        const serialized = serializeThreadMessages(currentMsgs, assistantParts, meta);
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

  const chatModelAdapter = useMemo<ChatModelAdapter>(() => {
    return {
      async *run({ messages, abortSignal }) {
        const requestedModel = modelRef.current;
        const activeEffort = effortRef.current;
        const includeEffort = supportsReasoningRef.current && activeEffort !== "auto";
        const activePid = projectIdRef.current;

        const streamStartTime = Date.now();
        let firstTokenTime: number | undefined;
        let totalChunks = 0;

        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const titleHint = lastUser
          ? lastUser.content
              .map((p) => (p.type === "text" ? p.text : ""))
              .join(" ")
              .trim()
          : "";

        const openaiMessages: OpenAIMessage[] = buildOpenAIHistory(
          messages,
          buildContextSystemPrompt(contextPreviewRef.current),
        );
        const allParts: ThreadAssistantMessagePart[] = [];
        let routedTo: string | undefined;

        const buildTiming = (): ChatMessageTiming => {
          const totalStreamTime = Math.max(0, Date.now() - streamStartTime);
          const chars = allParts
            .filter((p): p is { type: "text"; text: string } => p.type === "text")
            .reduce((n, p) => n + p.text.length, 0);
          const tokenCount = chars > 0 ? Math.ceil(chars / 4) : undefined;
          const toolCallCount = allParts.filter((p) => p.type === "tool-call").length;
          return {
            streamStartTime,
            ...(firstTokenTime !== undefined ? { firstTokenTime } : {}),
            totalStreamTime,
            ...(tokenCount !== undefined ? { tokenCount } : {}),
            ...(totalStreamTime > 0 && tokenCount
              ? { tokensPerSecond: tokenCount / (totalStreamTime / 1000) }
              : {}),
            totalChunks,
            toolCallCount,
          };
        };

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
                  if (firstTokenTime === undefined) {
                    firstTokenTime = Date.now() - streamStartTime;
                  }
                  totalChunks += 1;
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
            const timing = buildTiming();
            yield {
              content: allParts.slice(),
              status: { type: "incomplete", reason: "error", error: streamError },
              metadata: { custom: { requestedModel, routedTo, timing } },
            };
            void persistSnapshot(messages, allParts, { routedTo, timing }, titleHint);
            return;
          }

          if (toolCalls.size === 0 || abortSignal.aborted) {
            const timing = buildTiming();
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
                  timing,
                },
              },
            };
            void persistSnapshot(messages, allParts, { routedTo, timing }, titleHint);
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
              } else if (tc.name === "run_command") {
                previewNote = "Run shell/PowerShell command in workspace and return output";
              } else if (tc.name === "run_task") {
                previewNote = "Execute shell command in background runner";
              } else if (tc.name === "send_task_input") {
                previewNote = `Send stdin input to task ${String(args.taskId ?? "")}`;
              } else if (tc.name === "kill_task") {
                previewNote = `Terminate background task ${String(args.taskId ?? "")}`;
              } else if (tc.name === "delete_file") {
                previewNote = `Delete ${String(args.path ?? "")}${args.recursive === true ? " (recursive)" : ""}`;
              } else if (tc.name === "move_file") {
                previewNote = `Move ${String(args.source ?? "")} → ${String(args.destination ?? "")}`;
              } else if (tc.name === "copy_file") {
                previewNote = `Copy ${String(args.source ?? "")} → ${String(args.destination ?? "")}`;
              } else if (tc.name === "write_binary_file") {
                previewNote = `Write binary file ${String(args.path ?? "")}`;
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
                const taskId =
                  typeof toolResult.taskId === "string" ? toolResult.taskId : undefined;
                const diffPreview =
                  typeof toolResult.diffPreview === "string"
                    ? toolResult.diffPreview
                    : undefined;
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

        const timing = buildTiming();
        yield {
          content: allParts.slice(),
          status: { type: "complete", reason: "stop" },
          metadata: { custom: { requestedModel, routedTo, timing } },
        };
        void persistSnapshot(messages, allParts, { routedTo, timing }, titleHint);
      },
    };
  }, [persistSnapshot]);

  // Native @assistant-ui/react adapters
  const attachmentAdapter = useMemo(
    () =>
      new CompositeAttachmentAdapter([
        new CappedImageAttachmentAdapter(),
        new CodeAwareTextAttachmentAdapter(),
      ]),
    [],
  );

  const speechAdapter = useMemo(
    () => (speechSupported ? new WebSpeechSynthesisAdapter() : undefined),
    [speechSupported],
  );

  const dictationAdapter = useMemo(
    () =>
      dictationSupported
        ? new TinyAsrDictationAdapter({
            language: typeof navigator !== "undefined" ? navigator.language || "en" : "en",
            onStatusText: (text) => setDictationStatus(text),
            onError: (msg) => {
              setToast(msg);
              setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 5000);
            },
          })
        : undefined,
    [dictationSupported],
  );

  const feedbackAdapter = useMemo<FeedbackAdapter>(
    () => ({
      submit: ({ message, type }) => {
        const key = `${chatIdRef.current ?? "draft"}:${message.id}`;
        saveFeedbackEntry(key, type);
        setFeedbackMap((prev) => ({ ...prev, [key]: type }));
      },
    }),
    [],
  );

  const runtime = useLocalRuntime(chatModelAdapter, {
    initialMessages,
    adapters: {
      attachments: attachmentAdapter,
      speech: speechAdapter,
      dictation: dictationAdapter,
      feedback: feedbackAdapter,
    },
  });

  const selectedProv = useMemo(() => {
    if (selectedModel === "auto" || selectedModel === "aibridge/auto") return null;
    const slash = selectedModel.indexOf("/");
    const id = slash > 0 ? selectedModel.slice(0, slash) : selectedModel;
    return providers.find((p) => p.id === id) ?? null;
  }, [selectedModel, providers]);

  const needsLoginBanner = useMemo(() => {
    if (selectedModel === "auto" || selectedModel === "aibridge/auto") {
      return (
        providers.length > 0 &&
        !providers.some((p) => (p.saved || p.anonymous) && !p.beta)
      );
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

  const memCount = contextPreview?.memories.length ?? 0;
  const skillCount = contextPreview?.enabledSkills.length ?? 0;
  const mcpCount = contextPreview?.mcpTools.length ?? 0;

  const toolContextValue = useMemo<ChatToolContextValue>(
    () => ({
      pendingApprovals,
      decideApproval,
      toolMeta,
      toolMetaCatalog,
      feedbackMap,
      chatId,
      speechSupported,
      onSaveMemory: handleSaveMemory,
    }),
    [
      pendingApprovals,
      decideApproval,
      toolMeta,
      toolMetaCatalog,
      feedbackMap,
      chatId,
      speechSupported,
      handleSaveMemory,
    ],
  );

  return (
    <TooltipProvider delayDuration={200}>
      <ChatToolContext.Provider value={toolContextValue}>
        <AssistantRuntimeProvider runtime={runtime}>
          <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
            {/* Minimal slim header strip — model & effort now live inside the unified composer */}
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3 sm:px-4">
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={onToggleSidebar}
                  title={sidebarOpen ? "Hide threads" : "Show threads"}
                  aria-label="Toggle threads sidebar"
                >
                  <PanelLeft className="size-4" strokeWidth={1.6} />
                </Button>
                <span className="truncate text-[13px] font-medium text-foreground">
                  {initialTitle || "New chat"}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {toast && (
                  <span className="hidden sm:inline-flex items-center rounded-[5px] bg-[var(--ok-bg)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--ok-text)]">
                    {toast}
                  </span>
                )}

                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="inline-flex h-7 max-w-[160px] items-center gap-1.5 rounded-[6px] bg-field px-2 text-[12px] text-foreground/85">
                      {activeProject ? (
                        <Folder className="size-3 shrink-0 text-muted-foreground" />
                      ) : (
                        <Globe className="size-3 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate">
                        {activeProject ? activeProject.name : "Global"}
                      </span>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    {activeProject ? activeProject.root : workspaceRoot || "Global workspace"}
                  </TooltipContent>
                </Tooltip>

                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className="inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[11.5px] font-mono text-muted-foreground hover:bg-accent hover:text-foreground tabular-nums transition-colors"
                      title="Active context"
                    >
                      <Layers className="size-3.5" strokeWidth={1.6} />
                      <span>
                        {memCount}M · {skillCount}S · {mcpCount}T
                      </span>
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-80 space-y-2.5 p-3">
                    <div className="text-[13px] font-medium text-foreground">Injected context</div>
                    <div className="space-y-2 text-[12px]">
                      <div>
                        <div className="mb-1 text-muted-foreground">Memories ({memCount})</div>
                        {memCount === 0 ? (
                          <div className="text-muted-foreground/70">None active</div>
                        ) : (
                          <ul className="max-h-24 space-y-0.5 overflow-y-auto">
                            {contextPreview!.memories.map((m) => (
                              <li key={m.id} className="truncate text-foreground">
                                {m.title}{" "}
                                <span className="text-muted-foreground">({m.scope})</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <div className="mb-1 text-muted-foreground">
                          Enabled skills ({skillCount})
                        </div>
                        {skillCount === 0 ? (
                          <div className="text-muted-foreground/70">None enabled</div>
                        ) : (
                          <ul className="max-h-24 space-y-0.5 overflow-y-auto">
                            {contextPreview!.enabledSkills.map((s) => (
                              <li key={s.id} className="truncate text-foreground">
                                {s.name}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <div className="mb-1 text-muted-foreground">MCP tools ({mcpCount})</div>
                        {mcpCount === 0 ? (
                          <div className="text-muted-foreground/70">No connected MCP tools</div>
                        ) : (
                          <ul className="max-h-24 space-y-0.5 overflow-y-auto font-mono text-[11.5px]">
                            {contextPreview!.mcpTools.map((t) => (
                              <li key={t.exposedName} className="truncate text-foreground">
                                {t.serverName}: {t.toolName}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  </PopoverContent>
                </Popover>

                <button
                  type="button"
                  onClick={onToggleApprovalMode}
                  title={
                    approvalMode === "ask"
                      ? "Prompt before writes, commands, memory deletes, and MCP calls"
                      : "Execute tools automatically"
                  }
                  className="inline-flex h-7 items-center gap-1.5 rounded-[6px] border border-border bg-card px-2 text-[12px] font-medium text-foreground hover:bg-column transition-colors"
                >
                  {approvalMode === "ask" ? (
                    <ShieldAlert className="size-3.5 text-[var(--wait-text)]" strokeWidth={1.7} />
                  ) : (
                    <ShieldCheck className="size-3.5 text-[var(--ok-text)]" strokeWidth={1.7} />
                  )}
                  <span className="hidden sm:inline">
                    {approvalMode === "ask" ? "Ask" : "Auto-run"}
                  </span>
                </button>
              </div>
            </div>

            {/* Optional login warning */}
            {(needsLoginBanner || connectNotice) && (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--wait-bg)] px-4 py-1.5 text-[12.5px] text-[var(--wait-text)]">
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

            {/* Thread root */}
            <ThreadPrimitive.Root className="relative flex min-h-0 flex-1 flex-col">
              <ThreadPrimitive.Viewport className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-8">
                <div className="mx-auto flex w-full max-w-[760px] flex-col">
                  <ThreadPrimitive.Empty>
                    <div className="flex flex-col items-center justify-center py-20 text-center">
                      <span className="inline-flex size-10 items-center justify-center rounded-[10px] bg-secondary text-foreground">
                        <MessageSquare className="size-5" strokeWidth={1.6} />
                      </span>
                      <h2 className="mt-4 text-[18px] font-semibold tracking-[-0.02em] text-foreground">
                        {activeProject ? activeProject.name : "What should we work on?"}
                      </h2>
                      <p className="mt-1 text-[13px] text-muted-foreground tabular-nums">
                        {agentTools.length} tools · {memCount} memories · {skillCount} skills ·{" "}
                        {mcpCount} MCP tools
                      </p>
                      <div className="mt-6 flex flex-wrap justify-center gap-2">
                        {STARTER_PROMPTS.map((s) => (
                          <ThreadPrimitive.Suggestion
                            key={s.title}
                            prompt={s.prompt}
                            send
                            className="inline-flex items-center rounded-[10px] border border-border bg-card px-3.5 py-2 text-[13px] text-foreground/90 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
                          >
                            {s.title}
                          </ThreadPrimitive.Suggestion>
                        ))}
                      </div>
                    </div>
                  </ThreadPrimitive.Empty>

                  <ThreadPrimitive.Messages>
                    {({ message }) =>
                      message.role === "user" ? (
                        <UserMessageView />
                      ) : (
                        <AssistantMessageView />
                      )
                    }
                  </ThreadPrimitive.Messages>
                </div>
              </ThreadPrimitive.Viewport>

              {/* Floating scroll to bottom */}
              <ThreadPrimitive.ScrollToBottom className="absolute bottom-[152px] left-1/2 z-10 -translate-x-1/2 inline-flex size-8 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-raise hover:bg-accent hover:text-foreground disabled:hidden">
                <ArrowDown className="size-4" />
              </ThreadPrimitive.ScrollToBottom>

              {/* Unified Composer (assistant-ui demo structure) */}
              <div className="shrink-0 bg-background px-4 pb-4 pt-1 sm:px-8">
                <div className="mx-auto w-full max-w-[760px]">
                  <ComposerPrimitive.Root className="relative rounded-[16px] border border-input bg-card transition-colors focus-within:border-foreground/30">
                    <ComposerPrimitive.AttachmentDropzone className="rounded-[16px] px-3.5 pt-3 pb-2.5 data-[dragging=true]:ring-2 data-[dragging=true]:ring-primary data-[dragging=true]:bg-column">
                      {/* Drag overlay */}
                      <div className="pointer-events-none hidden items-center justify-center gap-2 rounded-[10px] border border-dashed border-primary bg-background/90 py-2 text-[12.5px] font-medium text-primary [[data-dragging=true]_&]:flex mb-2">
                        <Upload className="size-3.5" />
                        <span>Drop images or files to attach</span>
                      </div>

                      {/* Native Composer attachments */}
                      <ComposerPrimitive.Attachments>
                        {() => (
                          <div className="inline-flex mr-2 mb-2 align-top">
                            <AttachmentChip removable />
                          </div>
                        )}
                      </ComposerPrimitive.Attachments>

                      {/* Live local TinyASR dictation status */}
                      <AuiIf condition={(s) => s.composer.dictation != null}>
                        <div className="mb-2 flex items-center gap-2 rounded-[8px] bg-secondary px-2.5 py-1.5 text-[12px] text-foreground">
                          <span className="size-1.5 rounded-full bg-[var(--bad-text)] animate-pulse" />
                          <span className="font-medium truncate">
                            {dictationStatus ?? "Listening… click Stop to transcribe locally"}
                          </span>
                        </div>
                      </AuiIf>

                      {/* Top text area */}
                      <ComposerPrimitive.Input
                        placeholder="Send a message…"
                        addAttachmentOnPaste
                        rows={1}
                        maxRows={7}
                        className="min-h-[30px] max-h-44 w-full resize-none bg-transparent px-1 py-0.5 text-[15px] leading-[1.5] text-foreground placeholder:text-muted-foreground focus:outline-none"
                      />

                      {/* Bottom toolbar: [+  Model ⌄  Effort?]  ...  [12k / 128k  Mic  ↑] */}
                      <div className="mt-2.5 flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <ComposerPrimitive.AddAttachment
                                multiple
                                aria-label="Add attachment"
                                className="inline-flex size-7 shrink-0 items-center justify-center rounded-[7px] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                              >
                                <Plus className="size-[18px]" strokeWidth={1.6} />
                              </ComposerPrimitive.AddAttachment>
                            </TooltipTrigger>
                            <TooltipContent side="top">
                              Attach images or code/text files (or paste Ctrl+V / drag &amp; drop)
                            </TooltipContent>
                          </Tooltip>

                          <InlineModelPicker
                            value={selectedModel}
                            providers={providers}
                            onChange={onSelectModel}
                          />

                          {supportsReasoning && (
                            <Popover>
                              <PopoverTrigger asChild>
                                <button
                                  type="button"
                                  className="hidden sm:inline-flex h-7 items-center gap-1 rounded-[7px] px-2 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                                  title="Reasoning effort"
                                >
                                  <Brain className="size-3.5" strokeWidth={1.6} />
                                  <span className="capitalize">
                                    {reasoningEffort === "none" ? "Off" : reasoningEffort}
                                  </span>
                                </button>
                              </PopoverTrigger>
                              <PopoverContent align="start" side="top" className="w-48 p-1">
                                {EFFORT_OPTIONS.map((opt) => (
                                  <button
                                    key={opt.value}
                                    type="button"
                                    onClick={() => onSelectEffort(opt.value)}
                                    className={cn(
                                      "flex w-full items-center justify-between rounded-[6px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors",
                                      reasoningEffort === opt.value
                                        ? "bg-secondary font-medium text-foreground"
                                        : "text-foreground/85 hover:bg-accent",
                                    )}
                                  >
                                    <span>{opt.label}</span>
                                    <span className="text-[11px] text-muted-foreground">
                                      {opt.value === "auto" ? "default" : ""}
                                    </span>
                                  </button>
                                ))}
                              </PopoverContent>
                            </Popover>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <ContextWindowMeter
                            selectedModel={selectedModel}
                            providers={providers}
                            contextPrompt={contextPrompt}
                          />

                          {dictationSupported ? (
                            <>
                              <AuiIf condition={(s) => s.composer.dictation == null}>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <ComposerPrimitive.Dictate
                                      aria-label="Voice input"
                                      className="inline-flex size-8 items-center justify-center rounded-[8px] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                                    >
                                      <Mic className="size-[17px]" strokeWidth={1.65} />
                                    </ComposerPrimitive.Dictate>
                                  </TooltipTrigger>
                                  <TooltipContent side="top">
                                    Voice dictation (local TinyASR)
                                  </TooltipContent>
                                </Tooltip>
                              </AuiIf>
                              <AuiIf condition={(s) => s.composer.dictation != null}>
                                <ComposerPrimitive.StopDictation
                                  aria-label="Stop dictation"
                                  className="inline-flex size-8 items-center justify-center rounded-[8px] bg-[var(--bad-bg)] text-[var(--bad-text)] transition-colors"
                                >
                                  <Square className="size-3 fill-current" />
                                </ComposerPrimitive.StopDictation>
                              </AuiIf>
                            </>
                          ) : (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="inline-flex size-8 items-center justify-center rounded-[8px] text-muted-foreground/40 cursor-not-allowed">
                                  <Mic className="size-[17px]" strokeWidth={1.65} />
                                </span>
                              </TooltipTrigger>
                              <TooltipContent side="top">
                                Voice dictation is not supported in this browser
                              </TooltipContent>
                            </Tooltip>
                          )}

                          <AuiIf condition={(s) => s.thread.isRunning}>
                            <ComposerPrimitive.Cancel
                              title="Stop generating"
                              className="inline-flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-foreground text-background hover:opacity-90 transition-opacity"
                            >
                              <Square className="size-3 fill-current" />
                            </ComposerPrimitive.Cancel>
                          </AuiIf>
                          <AuiIf condition={(s) => !s.thread.isRunning}>
                            <ComposerPrimitive.Send
                              title="Send message"
                              className="inline-flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-foreground text-background hover:opacity-90 disabled:bg-secondary disabled:text-muted-foreground transition-colors"
                            >
                              <ArrowUp className="size-4" strokeWidth={2} />
                            </ComposerPrimitive.Send>
                          </AuiIf>
                        </div>
                      </div>
                    </ComposerPrimitive.AttachmentDropzone>
                  </ComposerPrimitive.Root>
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
          r.config?.server?.apiKeyRecords?.[0]?.key ??
          r.config?.server?.apiKeys?.[0] ??
          "";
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

  const handleChatUpdated = useCallback(
    (updated: ChatRecord) => {
      setChats((prev) => {
        const exists = prev.some((c) => c.id === updated.id);
        const next = exists
          ? prev.map((c) => (c.id === updated.id ? updated : c))
          : [updated, ...prev];
        return next.slice().sort((a, b) => b.updatedAt - a.updatedAt);
      });
      setActiveChatTitle((cur) =>
        updated.id === activeChatId ? updated.title : cur,
      );
    },
    [activeChatId],
  );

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
      const res = await api.updateChat(renameTarget.id, {
        title: renameText.trim(),
      });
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
      const res = await api.createProject({
        name: projName.trim(),
        root: projRoot.trim(),
      });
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
        <div className="group flex items-center gap-1 rounded-[6px] px-1.5 py-1 hover:bg-sidebar-accent">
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
              <Folder className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.6} />
            ) : (
              <Globe className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.6} />
            )}
            <span className="truncate text-[12.5px] font-medium text-foreground">
              {title}
            </span>
            <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
              {groupChats.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => handleNewChat(project?.id ?? null)}
            className="rounded-[4px] p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            title={`New chat in ${title}`}
          >
            <Plus className="size-3.5" />
          </button>
          {project && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="rounded-[4px] p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  aria-label="Project menu"
                >
                  <MoreHorizontal className="size-3.5" />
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
          <div className="ml-3.5 space-y-0.5 border-l border-border pl-2">
            {groupChats.length === 0 ? (
              <div className="px-2 py-1 text-[11.5px] text-muted-foreground/75">
                No chats yet
              </div>
            ) : (
              groupChats.map((c) => {
                const active = activeChatId === c.id;
                return (
                  <div
                    key={c.id}
                    className={cn(
                      "group flex items-center gap-1 rounded-[6px] px-2 py-1.5 transition-colors",
                      active
                        ? "bg-sidebar-row-active text-foreground"
                        : "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => handleOpenChat(c)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="truncate text-[12.5px] font-medium">{c.title}</div>
                      <div className="truncate text-[10.5px] text-muted-foreground tabular-nums">
                        {relativeTime(c.updatedAt)}
                      </div>
                    </button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          className="rounded-[4px] p-0.5 opacity-0 group-hover:opacity-100 focus:opacity-100 text-muted-foreground hover:text-foreground"
                          aria-label="Chat menu"
                        >
                          <MoreHorizontal className="size-3.5" />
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
      {/* Left project-grouped thread rail */}
      {sidebarOpen && (
        <aside className="flex w-[248px] shrink-0 flex-col border-r border-border bg-column/60">
          <div className="flex items-center gap-1.5 p-2.5 pb-2">
            <Button
              size="xs"
              className="flex-1"
              onClick={() => handleNewChat(activeProjectId)}
            >
              <Plus />
              <span>New chat</span>
            </Button>
            <Button
              variant="outline"
              size="icon-sm"
              className="size-7"
              onClick={() => {
                setProjError(null);
                setProjRoot(workspaceRoot || "");
                setProjDialogOpen(true);
              }}
              title="New project"
            >
              <FolderPlus className="size-3.5" />
            </Button>
          </div>

          <div className="px-2.5 pb-2">
            <div className="flex h-8 items-center gap-2 rounded-[6px] bg-field px-2.5">
              <Search className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                value={threadSearch}
                onChange={(e) => setThreadSearch(e.target.value)}
                placeholder="Search threads…"
                className="w-full bg-transparent text-[12.5px] text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-3">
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

      {/* Main assistant-ui thread */}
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
        onToggleApprovalMode={() =>
          setApprovalMode((m) => (m === "ask" ? "auto" : "ask"))
        }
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
            <DialogTitle>New project</DialogTitle>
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
              <Label htmlFor="proj-root">Folder path</Label>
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
              <div className="rounded-[6px] bg-[var(--bad-bg)] px-2.5 py-1.5 text-[12px] text-[var(--bad-text)]">
                {projError}
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setProjDialogOpen(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={creatingProj || !projName.trim() || !projRoot.trim()}
              >
                {creatingProj ? "Adding…" : "Create project"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Rename Chat dialog */}
      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(v) => (!v ? setRenameTarget(null) : undefined)}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Rename chat</DialogTitle>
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
