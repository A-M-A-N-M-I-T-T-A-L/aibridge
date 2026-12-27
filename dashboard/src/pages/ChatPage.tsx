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
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowUp,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileCode2,
  FilePenLine,
  Folder,
  FolderOpen,
  GitCompare,
  Loader2,
  LogIn,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  TerminalSquare,
  User,
  X,
  Zap,
} from "lucide-react";
import { api, getApiBase } from "../lib/api";
import { cn, formatDuration, providerStatus } from "../lib/format";
import type { OpenAIToolDef, ProviderInfo, TaskSummary } from "../lib/types";
import { ProviderAvatar, StatusPill } from "../components/StatusBadge";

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

const APPROVAL_REQUIRED_TOOLS = new Set(["write_file", "edit_file", "run_task"]);
const MAX_TOOL_TURNS = 12;

const STARTER_PROMPTS = [
  {
    title: "Inspect this repository",
    description: "List workspace files and map the architecture",
    prompt: "Inspect this repository structure and explain the main modules and how to run it.",
  },
  {
    title: "Summarize README.md",
    description: "Read local docs and pull out key commands",
    prompt: "Read README.md and summarize it concisely with key commands and setup steps.",
  },
  {
    title: "Run a background task",
    description: "Test the long-running task runner with live output",
    prompt: "Run a quick background task that prints the Node version and current directory, then check its output.",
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
  command?: string;
  status?: "pending-approval" | "running" | "done" | "denied" | "error";
}

interface ChatToolContextValue {
  pendingApprovals: Record<string, PendingApproval>;
  decideApproval: (toolCallId: string, approved: boolean) => void;
  toolMeta: Record<string, ToolUiMeta>;
  approvalMode: ApprovalMode;
}

const ChatToolContext = createContext<ChatToolContextValue>({
  pendingApprovals: {},
  decideApproval: () => {},
  toolMeta: {},
  approvalMode: "ask",
});

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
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

function modelSupportsReasoning(
  selectedModel: string,
  providers: ProviderInfo[],
): boolean {
  if (selectedModel === "auto" || selectedModel === "aibridge/auto") return true;
  const slash = selectedModel.indexOf("/");
  const provId = slash > 0 ? selectedModel.slice(0, slash) : selectedModel;
  const modelId = slash > 0 ? selectedModel.slice(slash + 1) : "";
  const prov = providers.find((p) => p.id === provId);
  const caps = prov?.capabilities as
    | { reasoning?: string; deepThinkToggle?: boolean }
    | undefined;
  if (caps?.reasoning && caps.reasoning !== "none") return true;
  if (caps?.deepThinkToggle === true) return true;
  if (/(reason|think|r1|o1|o3|o4|opus|sonnet|pro|max|deep|flash-thinking|qwq)/i.test(modelId)) {
    return true;
  }
  return false;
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

function extractUserAssistantHistory(messages: readonly ThreadMessage[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      const text = m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
      if (text) out.push({ role: "system", content: text });
    } else if (m.role === "user") {
      const text = m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
      if (text) out.push({ role: "user", content: text });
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
    <pre className="max-h-60 overflow-auto rounded-lg bg-[var(--terminal-bg)] p-2.5 font-mono text-[11px] leading-[1.45] border border-white/10">
      {lines.map((line, i) => {
        const cls = line.startsWith("+")
          ? "bg-emerald-500/20 text-emerald-200"
          : line.startsWith("-")
            ? "bg-rose-500/20 text-rose-200"
            : line.startsWith("...")
              ? "text-slate-400 italic"
              : "text-slate-300";
        return (
          <div key={i} className={cn("px-1.5 -mx-1 whitespace-pre-wrap break-all", cls)}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

function LiveTaskPanel({
  taskId,
  initialCommand,
}: {
  taskId: string;
  initialCommand?: string;
}) {
  const [task, setTask] = useState<TaskSummary | null>(null);
  const [killing, setKilling] = useState(false);
  const [, setTick] = useState(0);
  const termRef = useRef<HTMLPreElement>(null);

  const poll = useCallback(async () => {
    try {
      const res = await api.task(taskId);
      const t = (res.task ?? res) as TaskSummary;
      setTask(t);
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
    if (termRef.current) {
      termRef.current.scrollTop = termRef.current.scrollHeight;
    }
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
        <div className="flex items-center gap-2 min-w-0">
          <StatusPill
            kind={
              status === "running"
                ? "ready"
                : status === "killed"
                  ? "beta"
                  : status === "error"
                    ? "expired"
                    : "signin"
            }
            label={status === "running" ? "Running" : status === "killed" ? "Killed" : status === "error" ? "Error" : `Exit ${task?.exitCode ?? 0}`}
          />
          <span className="font-mono text-[var(--text-muted)] truncate">
            {task?.command ?? initialCommand ?? taskId}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="font-mono text-[var(--text-faint)] tabular-nums">
            {formatDuration(elapsed)}
          </span>
          {status === "running" && (
            <button
              type="button"
              onClick={handleKill}
              disabled={killing}
              className="inline-flex items-center gap-1 rounded-md bg-rose-500 px-2 py-0.5 text-[10.5px] font-semibold text-white hover:bg-rose-600 disabled:opacity-60"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              <span>{killing ? "…" : "Kill"}</span>
            </button>
          )}
        </div>
      </div>
      <pre
        ref={termRef}
        className="max-h-52 overflow-auto rounded-lg bg-[var(--terminal-bg)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--terminal-text)] whitespace-pre-wrap break-words border border-white/10"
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
  const { pendingApprovals, decideApproval, toolMeta } = useContext(ChatToolContext);
  const pending = pendingApprovals[toolCallId];
  const meta = toolMeta[toolCallId];
  const [expanded, setExpanded] = useState(
    toolName === "write_file" || toolName === "edit_file" || toolName === "run_task" || toolName === "get_task_status",
  );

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

  const isDiffTool = toolName === "write_file" || toolName === "edit_file";
  const isTaskTool = toolName === "run_task" || toolName === "get_task_status";
  const diffPreview = pending?.diffPreview ?? meta?.diffPreview ?? (typeof resObj?.diffPreview === "string" ? resObj.diffPreview : undefined);
  const taskId = meta?.taskId ?? (typeof resObj?.taskId === "string" ? resObj.taskId : undefined) ?? (typeof parsedArgs.taskId === "string" ? parsedArgs.taskId : undefined);
  const denied = meta?.denied || resObj?.denied === true;
  const targetLabel = String(
    parsedArgs.path ?? parsedArgs.query ?? parsedArgs.command ?? parsedArgs.taskId ?? "",
  );

  const icon = isDiffTool ? (
    <FilePenLine className="h-3.5 w-3.5 text-amber-500" />
  ) : isTaskTool ? (
    <TerminalSquare className="h-3.5 w-3.5 text-emerald-500" />
  ) : toolName === "search_files" ? (
    <Search className="h-3.5 w-3.5 text-[var(--accent)]" />
  ) : toolName === "list_files" ? (
    <FolderOpen className="h-3.5 w-3.5 text-sky-500" />
  ) : (
    <FileCode2 className="h-3.5 w-3.5 text-[var(--accent)]" />
  );

  const statusBadge = pending ? (
    <StatusPill kind="beta" label="Awaiting approval" />
  ) : denied ? (
    <StatusPill kind="expired" label="Denied" />
  ) : isError ? (
    <StatusPill kind="expired" label="Error" />
  ) : result !== undefined ? (
    <StatusPill kind="ready" label="Done" />
  ) : (
    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--accent)]">
      <Loader2 className="h-3 w-3 animate-spin" />
      Running
    </span>
  );

  return (
    <div
      className={cn(
        "my-2 rounded-xl border bg-[var(--surface-subtle)]/80 p-3 text-xs transition-colors",
        pending
          ? "border-amber-500/45 bg-amber-500/5"
          : isError || denied
            ? "border-rose-500/30"
            : "border-[var(--border)]",
      )}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 text-left"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
        )}
        <span className="shrink-0">{icon}</span>
        <span className="font-mono font-semibold text-[var(--text)] shrink-0">{toolName}</span>
        {targetLabel && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-muted)]">
            {targetLabel}
          </span>
        )}
        <span className="ml-auto shrink-0">{statusBadge}</span>
      </button>

      {/* Approval controls */}
      {pending && (
        <div className="mt-2.5 space-y-2 border-t border-amber-500/20 pt-2.5">
          {pending.previewNote && (
            <div className="text-[11px] text-[var(--text-muted)]">{pending.previewNote}</div>
          )}
          {diffPreview && <DiffBlock diff={diffPreview} />}
          {toolName === "run_task" && (
            <pre className="rounded-lg bg-[var(--terminal-bg)] px-3 py-2 font-mono text-[11px] text-amber-200 border border-white/10 overflow-x-auto">
              $ {String(parsedArgs.command ?? "")}
              {parsedArgs.cwd ? `\n(cwd: ${String(parsedArgs.cwd)})` : ""}
            </pre>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => decideApproval(toolCallId, true)}
              className="btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[11.5px] font-semibold"
            >
              <Check className="h-3.5 w-3.5" />
              <span>Approve &amp; Run</span>
            </button>
            <button
              type="button"
              onClick={() => decideApproval(toolCallId, false)}
              className="btn-ghost inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[11.5px] font-medium hover:border-rose-400/50 hover:text-rose-500"
            >
              <X className="h-3.5 w-3.5" />
              <span>Deny</span>
            </button>
          </div>
        </div>
      )}

      {/* Expanded result details */}
      {!pending && expanded && (
        <div className="mt-2 border-t border-[var(--border)] pt-2">
          {diffPreview && isDiffTool && <DiffBlock diff={diffPreview} />}
          {isTaskTool && taskId && !denied && !isError && (
            <LiveTaskPanel
              taskId={taskId}
              initialCommand={typeof parsedArgs.command === "string" ? parsedArgs.command : undefined}
            />
          )}
          {!isTaskTool && !diffPreview && result !== undefined && (
            <pre className="max-h-48 overflow-auto rounded-lg bg-[var(--surface)] border border-[var(--border)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-muted)] whitespace-pre-wrap break-words">
              {typeof result === "string"
                ? result.slice(0, 4000)
                : JSON.stringify(result, null, 2).slice(0, 4000)}
            </pre>
          )}
          {isError && result !== undefined && (
            <div className="mt-1 rounded-lg bg-rose-500/10 px-2.5 py-1.5 font-mono text-[11px] text-rose-600 dark:text-rose-300">
              {typeof resObj?.error === "string"
                ? resObj.error
                : typeof result === "string"
                  ? result
                  : JSON.stringify(result)}
            </div>
          )}
          {result === undefined && Object.keys(parsedArgs).length > 0 && (
            <pre className="max-h-36 overflow-auto rounded-lg bg-[var(--surface)] border border-[var(--border)] p-2 font-mono text-[11px] text-[var(--text-faint)]">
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
    <div className="mb-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface-subtle)]/70 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[11.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text)]"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
        <Brain className={cn("h-3.5 w-3.5 shrink-0 text-[#8b5cf6]", running && "animate-pulse")} />
        <span>{running ? "Thinking…" : "Reasoning"}</span>
        <span className="ml-auto text-[10.5px] text-[var(--text-faint)] tabular-nums">
          {text.length} chars
        </span>
      </button>
      {open && (
        <div className="max-h-56 overflow-y-auto border-t border-[var(--border)] px-3 py-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--text-muted)] whitespace-pre-wrap">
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
  return (
    <MessagePrimitive.Root className="flex justify-end gap-2.5 py-2">
      <div className="max-w-[82%] rounded-2xl rounded-tr-md bg-[var(--accent)] px-4 py-2.5 text-[14px] leading-relaxed text-white shadow-[0_6px_18px_-10px_rgba(79,110,247,0.75)]">
        <MessagePrimitive.Parts
          components={{
            Text: ({ text }) => <div className="whitespace-pre-wrap break-words">{text}</div>,
          }}
        />
      </div>
      <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)]">
        <User className="h-4 w-4" />
      </span>
    </MessagePrimitive.Root>
  );
}

function AssistantMessageBubble() {
  const custom = useAuiState((s) => s.message.metadata?.custom) as
    | { routedTo?: string; requestedModel?: string; reasoningEffort?: string }
    | undefined;
  const isRunning = useAuiState((s) => s.message.status?.type === "running");
  const hasParts = useAuiState((s) => s.message.content.length > 0);
  const isError = useAuiState(
    (s) => s.message.status?.type === "incomplete" && s.message.status.reason === "error",
  );
  const errorText = useAuiState((s) =>
    s.message.status?.type === "incomplete" && s.message.status.reason === "error"
      ? String(s.message.status.error ?? "Request failed")
      : "",
  );

  const routedTo = custom?.routedTo;
  const requestedModel = custom?.requestedModel;

  return (
    <MessagePrimitive.Root className="flex items-start gap-2.5 py-2.5">
      <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent)]/20">
        <Bot className="h-4 w-4" />
      </span>
      <div className="min-w-0 flex-1 space-y-1.5">
        {/* Model / Auto-router badge */}
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="font-semibold text-[var(--text)]">Assistant</span>
          {routedTo ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] border border-[var(--accent)]/25 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--accent)]">
              <Zap className="h-3 w-3 shrink-0" />
              <span>{requestedModel === "auto" ? `routed → ${routedTo}` : routedTo}</span>
            </span>
          ) : requestedModel ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
              <Cpu className="h-3 w-3 shrink-0" />
              <span>{requestedModel === "auto" ? "auto routing…" : requestedModel}</span>
            </span>
          ) : null}
          {custom?.reasoningEffort && custom.reasoningEffort !== "auto" && (
            <span className="rounded-full border border-[var(--border)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-faint)]">
              effort: {custom.reasoningEffort}
            </span>
          )}
        </div>

        <div className="rounded-2xl rounded-tl-md border border-[var(--border)] bg-[var(--surface)] px-4 py-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
          {!hasParts && isRunning && (
            <div className="inline-flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
              <span>{requestedModel === "auto" ? "Selecting best available provider…" : "Waiting for response…"}</span>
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
            <div className="mt-2 flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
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
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    if (open) {
      document.addEventListener("mousedown", onDoc);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
    return () => document.removeEventListener("mousedown", onDoc);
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
    ready.sort((a, b) => Number(a.provider.beta) - Number(b.provider.beta) || a.provider.name.localeCompare(b.provider.name));
    other.sort((a, b) => Number(a.provider.beta) - Number(b.provider.beta) || a.provider.name.localeCompare(b.provider.name));
    return { readyGroups: ready, otherGroups: other };
  }, [providers, search]);

  const showAuto = !search.trim() || "auto best available router".includes(search.trim().toLowerCase());
  const slash = value.indexOf("/");
  const activeProv = slash > 0 ? providers.find((p) => p.id === value.slice(0, slash)) : undefined;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="input-surface inline-flex max-w-[280px] items-center gap-2 rounded-full pl-2 pr-3 py-1.5 text-xs font-medium hover:border-[var(--border-strong)]"
      >
        {value === "auto" ? (
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#7c5cff] via-[#c058e8] to-[#ff7a59] text-white">
            <Sparkles className="h-3 w-3" />
          </span>
        ) : (
          <ProviderAvatar id={activeProv?.id ?? value.slice(0, slash)} name={activeProv?.name} size="xs" />
        )}
        <span className="truncate font-mono text-[11.5px]">
          {value === "auto" ? "Auto (best available)" : value}
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
      </button>

      {open && (
        <div className="absolute left-0 top-full z-40 mt-2 w-[340px] max-w-[90vw] overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl">
          <div className="flex items-center gap-2 border-b border-[var(--border)] px-3 py-2.5">
            <Search className="h-3.5 w-3.5 text-[var(--text-faint)] shrink-0" />
            <input
              ref={inputRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search 100+ models…"
              className="w-full bg-transparent text-xs text-[var(--text)] placeholder:text-[var(--text-faint)] focus:outline-none"
            />
            {search && (
              <button type="button" onClick={() => setSearch("")} className="text-[var(--text-faint)] hover:text-[var(--text)]">
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="max-h-[360px] overflow-y-auto p-2 space-y-2">
            {showAuto && (
              <button
                type="button"
                onClick={() => {
                  onChange("auto");
                  setOpen(false);
                }}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors",
                  value === "auto"
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "hover:bg-[var(--surface-subtle)]",
                )}
              >
                <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#7c5cff] via-[#c058e8] to-[#ff7a59] text-white">
                  <Sparkles className="h-3.5 w-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold">Auto (best available)</div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    Ranks healthy logged-in providers &amp; falls back cleanly
                  </div>
                </div>
                {value === "auto" && <Check className="h-4 w-4 shrink-0" />}
              </button>
            )}

            {readyGroups.length > 0 && (
              <div>
                <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-faint)]">
                  Ready &amp; Connected
                </div>
                {readyGroups.map(({ provider, models }) => {
                  const st = providerStatus(provider);
                  return (
                    <div key={provider.id} className="mb-1">
                      <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-semibold text-[var(--text-muted)]">
                        <span className="flex items-center gap-1.5">
                          <ProviderAvatar id={provider.id} name={provider.name} size="xs" />
                          {provider.name}
                        </span>
                        <StatusPill kind={st.kind} label={st.label} className="scale-90 origin-right" />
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
                              "flex w-full items-center justify-between rounded-lg pl-9 pr-2.5 py-1.5 text-left font-mono text-[11px]",
                              value === full
                                ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                                : "text-[var(--text)] hover:bg-[var(--surface-subtle)]",
                            )}
                          >
                            <span className="truncate">{m}</span>
                            {value === full && <Check className="h-3.5 w-3.5 shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}

            {otherGroups.length > 0 && (
              <div>
                <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-faint)]">
                  Other Providers (Sign-in / Beta)
                </div>
                {otherGroups.map(({ provider, models }) => {
                  const st = providerStatus(provider);
                  return (
                    <div key={provider.id} className="mb-1">
                      <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-semibold text-[var(--text-muted)]">
                        <span className="flex items-center gap-1.5">
                          <ProviderAvatar id={provider.id} name={provider.name} size="xs" />
                          {provider.name}
                        </span>
                        <StatusPill kind={st.kind} label={st.label} className="scale-90 origin-right" />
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
                              "flex w-full items-center justify-between rounded-lg pl-9 pr-2.5 py-1.5 text-left font-mono text-[11px]",
                              value === full
                                ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                                : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text)]",
                            )}
                          >
                            <span className="truncate">{m}</span>
                            {value === full && <Check className="h-3.5 w-3.5 shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}

            {!showAuto && readyGroups.length === 0 && otherGroups.length === 0 && (
              <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                No models match "{search}".
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ChatThreadInner({
  providers,
  selectedModel,
  onSelectModel,
  reasoningEffort,
  onSelectEffort,
  supportsReasoning,
  workspaceInput,
  onWorkspaceInputChange,
  onCommitWorkspace,
  workspaceStatus,
  approvalMode,
  onToggleApprovalMode,
  onNewChat,
  apiKey,
  agentTools,
  onRefreshOverview,
}: {
  providers: ProviderInfo[];
  selectedModel: string;
  onSelectModel: (m: string) => void;
  reasoningEffort: ReasoningEffort;
  onSelectEffort: (e: ReasoningEffort) => void;
  supportsReasoning: boolean;
  workspaceInput: string;
  onWorkspaceInputChange: (v: string) => void;
  onCommitWorkspace: () => void;
  workspaceStatus: { kind: "ok" | "error"; text: string } | null;
  approvalMode: ApprovalMode;
  onToggleApprovalMode: () => void;
  onNewChat: () => void;
  apiKey: string;
  agentTools: OpenAIToolDef[];
  onRefreshOverview: () => void;
}) {
  const [pendingApprovals, setPendingApprovals] = useState<Record<string, PendingApproval>>({});
  const [toolMeta, setToolMeta] = useState<Record<string, ToolUiMeta>>({});
  const [connecting, setConnecting] = useState(false);
  const [connectNotice, setConnectNotice] = useState<string | null>(null);

  const modelRef = useRef(selectedModel);
  const effortRef = useRef(reasoningEffort);
  const supportsReasoningRef = useRef(supportsReasoning);
  const approvalRef = useRef(approvalMode);
  const apiKeyRef = useRef(apiKey);
  const toolsRef = useRef(agentTools);
  modelRef.current = selectedModel;
  effortRef.current = reasoningEffort;
  supportsReasoningRef.current = supportsReasoning;
  approvalRef.current = approvalMode;
  apiKeyRef.current = apiKey;
  toolsRef.current = agentTools;

  const decideApproval = useCallback((toolCallId: string, approved: boolean) => {
    setPendingApprovals((prev) => {
      const entry = prev[toolCallId];
      if (entry) entry.resolve(approved);
      const next = { ...prev };
      delete next[toolCallId];
      return next;
    });
  }, []);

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

  const adapter = useMemo<ChatModelAdapter>(() => {
    return {
      async *run({ messages, abortSignal }) {
        const requestedModel = modelRef.current;
        const activeEffort = effortRef.current;
        const includeEffort = supportsReasoningRef.current && activeEffort !== "auto";
        const openaiMessages: OpenAIMessage[] = extractUserAssistantHistory(messages);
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
          if (toolsRef.current.length > 0) {
            payload.tools = toolsRef.current;
          }
          if (includeEffort) {
            payload.reasoning_effort = activeEffort;
          }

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
              msg =
                typeof obj.error === "string"
                  ? obj.error
                  : obj.error?.message ?? msg;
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
              args: safeParseArgs(tc.argsText) as any,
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
                  streamError = typeof errObj === "string" ? errObj : errObj.message ?? "Stream error";
                  continue;
                }
                const xa = parsed.x_aibridge as { routed_to?: string } | undefined;
                if (xa?.routed_to && !routedTo) {
                  routedTo = xa.routed_to;
                  dirty = true;
                }
                const choices = parsed.choices as Array<{ delta?: Record<string, unknown> }> | undefined;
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
                    if (typeof fn?.arguments === "string" && fn.arguments) cur.argsText += fn.arguments;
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
            return;
          }

          // Append assistant tool_calls message to loop history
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

          // Execute each tool call (respecting Ask vs Auto approval mode)
          for (const [idx, tc] of orderedCalls) {
            if (abortSignal.aborted) break;
            const args = safeParseArgs(tc.argsText);
            const partIndex = toolPartIndices.get(idx);

            let approved = true;
            if (approvalRef.current === "ask" && APPROVAL_REQUIRED_TOOLS.has(tc.name)) {
              let diffPreview: string | undefined;
              let previewNote: string | undefined;
              if (tc.name === "write_file" && typeof args.path === "string") {
                try {
                  const existing = await api.readFile(args.path);
                  diffPreview = computeSimpleDiff(existing.content, String(args.content ?? ""));
                  previewNote = `Overwrite ${args.path}`;
                } catch {
                  diffPreview = computeSimpleDiff("", String(args.content ?? ""));
                  previewNote = `Create new file ${args.path}`;
                }
              } else if (tc.name === "edit_file" && typeof args.path === "string") {
                try {
                  const existing = await api.readFile(args.path);
                  const target = String(args.target ?? "");
                  const replacement = String(args.replacement ?? "");
                  const next = target ? existing.content.split(target).join(replacement) : existing.content;
                  diffPreview = computeSimpleDiff(existing.content, next);
                  previewNote = `Edit ${args.path}`;
                } catch (e) {
                  previewNote = `Could not preview diff: ${(e as Error).message}`;
                }
              } else if (tc.name === "run_task") {
                previewNote = "Run a shell command in the workspace background runner";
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
              toolResult = { denied: true, error: abortSignal.aborted ? "Cancelled by user" : "Denied by user" };
              isError = true;
              setToolMeta((prev) => ({ ...prev, [tc.id]: { ...prev[tc.id], denied: true, status: "denied" } }));
            } else {
              try {
                toolResult = await api.runAgentTool(tc.name, args);
                const taskId = typeof toolResult.taskId === "string" ? toolResult.taskId : undefined;
                const diffPreview = typeof toolResult.diffPreview === "string" ? toolResult.diffPreview : undefined;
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
                setToolMeta((prev) => ({ ...prev, [tc.id]: { ...prev[tc.id], status: "error" } }));
              }
            }

            if (partIndex !== undefined) {
              allParts[partIndex] = {
                type: "tool-call",
                toolCallId: tc.id,
                toolName: tc.name,
                args: args as any,
                argsText: tc.argsText,
                result: toolResult as any,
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
      },
    };
  }, []);

  const runtime = useLocalRuntime(adapter);

  const toolContextValue = useMemo<ChatToolContextValue>(
    () => ({ pendingApprovals, decideApproval, toolMeta, approvalMode }),
    [pendingApprovals, decideApproval, toolMeta, approvalMode],
  );

  return (
    <ChatToolContext.Provider value={toolContextValue}>
      <AssistantRuntimeProvider runtime={runtime}>
        <div className="flex h-full min-h-0 flex-col">
          {/* Compact chat toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 shrink-0">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <ModelPicker value={selectedModel} providers={providers} onChange={onSelectModel} />

              {/* Reasoning Effort selector */}
              {supportsReasoning ? (
                <div
                  className="inline-flex items-center gap-0.5 rounded-full border border-[var(--border)] bg-[var(--surface-subtle)] p-0.5"
                  role="group"
                  aria-label="Reasoning effort"
                >
                  <span className="hidden sm:inline-flex items-center gap-1 pl-2 pr-1 text-[10.5px] font-medium text-[var(--text-faint)]">
                    <Brain className="h-3 w-3 text-[#8b5cf6]" />
                  </span>
                  {EFFORT_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      title={opt.hint}
                      onClick={() => onSelectEffort(opt.value)}
                      className={cn(
                        "rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors",
                        reasoningEffort === opt.value
                          ? "bg-[var(--surface)] text-[var(--accent)] shadow-xs font-semibold"
                          : "text-[var(--text-muted)] hover:text-[var(--text)]",
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              ) : (
                <span
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-faint)]"
                  title="This model does not advertise reasoning controls"
                >
                  <Brain className="h-3 w-3 opacity-50" />
                  <span>Reasoning: not supported</span>
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Workspace root input */}
              <div className="flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-subtle)] pl-2.5 pr-1 py-0.5">
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
                <input
                  value={workspaceInput}
                  onChange={(e) => onWorkspaceInputChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      onCommitWorkspace();
                    }
                  }}
                  onBlur={onCommitWorkspace}
                  placeholder="Workspace path"
                  title={workspaceStatus?.text ?? "Workspace folder for file & task tools"}
                  className="w-36 sm:w-48 bg-transparent font-mono text-[11px] text-[var(--text)] placeholder:text-[var(--text-faint)] focus:outline-none"
                />
                {workspaceStatus && (
                  <span
                    className={cn(
                      "pr-1 text-[10px]",
                      workspaceStatus.kind === "ok" ? "text-emerald-500" : "text-rose-500",
                    )}
                    title={workspaceStatus.text}
                  >
                    {workspaceStatus.kind === "ok" ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}
                  </span>
                )}
              </div>

              {/* Tool approval toggle */}
              <button
                type="button"
                onClick={onToggleApprovalMode}
                title={
                  approvalMode === "ask"
                    ? "Ask for approval before editing files or running shell commands"
                    : "Automatically execute all tool calls without prompting"
                }
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-semibold transition-colors",
                  approvalMode === "ask"
                    ? "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                    : "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                )}
              >
                {approvalMode === "ask" ? (
                  <ShieldAlert className="h-3.5 w-3.5" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5" />
                )}
                <span>{approvalMode === "ask" ? "Ask before edit/run" : "Auto-run"}</span>
              </button>

              <button
                type="button"
                onClick={onNewChat}
                className="btn-ghost inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] font-medium"
                title="Start a new chat"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>New Chat</span>
              </button>
            </div>
          </div>

          {/* Inline login/connect banner */}
          {(needsLoginBanner || connectNotice) && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-200 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span className="truncate">
                  {connectNotice ??
                    (selectedProv
                      ? `${selectedProv.name} requires a logged-in session before chatting.`
                      : "No non-beta provider is ready yet — Auto will use anonymous LongCat or connect a browser session.")}
                </span>
              </div>
              {needsLoginBanner && (
                <button
                  type="button"
                  onClick={handleConnect}
                  disabled={connecting}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-60 shrink-0"
                >
                  <LogIn className="h-3 w-3" />
                  <span>{connecting ? "Connecting…" : "Connect"}</span>
                </button>
              )}
            </div>
          )}

          {/* @assistant-ui/react Thread */}
          <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col">
            <ThreadPrimitive.Viewport className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
              <div className="mx-auto flex w-full max-w-[860px] flex-col">
                <ThreadPrimitive.Empty>
                  <div className="flex flex-col items-center justify-center py-10 text-center">
                    <div className="inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-[#4f6ef7] via-[#8b5cf6] to-[#c058e8] text-white shadow-[0_12px_28px_-10px_rgba(79,110,247,0.6)]">
                      <Sparkles className="h-7 w-7" />
                    </div>
                    <h2 className="mt-4 text-[22px] font-semibold tracking-tight text-[var(--text)]">
                      Ask anything or work on your workspace
                    </h2>
                    <p className="mt-1.5 max-w-lg text-sm text-[var(--text-muted)]">
                      Powered by{" "}
                      <span className="font-semibold text-[var(--text)]">Auto Router</span> across
                      your healthy providers with reasoning controls, local file diff approval, and
                      live background tasks.
                    </p>
                    <div className="mt-6 grid w-full max-w-[740px] grid-cols-1 gap-3 sm:grid-cols-3 text-left">
                      {STARTER_PROMPTS.map((s) => (
                        <ThreadPrimitive.Suggestion
                          key={s.title}
                          prompt={s.prompt}
                          send
                          className="card group flex flex-col gap-1 p-4 hover:border-[var(--accent)]/45 hover:bg-[var(--accent-soft)]/35 transition-all text-left cursor-pointer"
                        >
                          <span className="text-[13px] font-semibold text-[var(--text)] group-hover:text-[var(--accent)]">
                            {s.title}
                          </span>
                          <span className="text-xs text-[var(--text-muted)]">{s.description}</span>
                        </ThreadPrimitive.Suggestion>
                      ))}
                    </div>
                    <div className="mt-5 flex flex-wrap items-center justify-center gap-2 text-[11px] text-[var(--text-faint)]">
                      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1">
                        <Zap className="h-3 w-3 text-[var(--accent)]" />
                        Auto Router active
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1">
                        <GitCompare className="h-3 w-3 text-amber-500" />
                        {agentTools.length} workspace tools loaded
                      </span>
                    </div>
                  </div>
                </ThreadPrimitive.Empty>

                <ThreadPrimitive.Messages>
                  {({ message }) =>
                    message.role === "user" ? (
                      <UserMessageBubble />
                    ) : (
                      <AssistantMessageBubble />
                    )
                  }
                </ThreadPrimitive.Messages>
              </div>
            </ThreadPrimitive.Viewport>

            {/* Floating composer bar */}
            <div className="shrink-0 border-t border-[var(--border)] bg-[var(--canvas)]/85 px-4 py-3 sm:px-6 backdrop-blur-sm">
              <ComposerPrimitive.Root className="mx-auto flex w-full max-w-[860px] items-end gap-2 rounded-2xl border border-[var(--border-strong)] bg-[var(--surface)] p-2 shadow-[0_8px_24px_-14px_rgba(15,23,42,0.2)] focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent)]/15">
                <ComposerPrimitive.Input
                  placeholder={
                    selectedModel === "auto"
                      ? "Message Auto Router (asks before editing files or running tasks)…"
                      : `Message ${selectedModel}…`
                  }
                  rows={1}
                  maxRows={6}
                  className="max-h-40 min-h-[38px] flex-1 resize-none bg-transparent px-2.5 py-2 text-[14px] text-[var(--text)] placeholder:text-[var(--text-faint)] focus:outline-none"
                />
                <AuiIf condition={(s) => s.thread.isRunning}>
                  <ComposerPrimitive.Cancel
                    className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500 text-white hover:bg-rose-600 transition-colors"
                    title="Stop streaming"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                  </ComposerPrimitive.Cancel>
                </AuiIf>
                <AuiIf condition={(s) => !s.thread.isRunning}>
                  <ComposerPrimitive.Send
                    className="btn-primary inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl disabled:opacity-40"
                    title="Send message"
                  >
                    <ArrowUp className="h-4 w-4" />
                  </ComposerPrimitive.Send>
                </AuiIf>
              </ComposerPrimitive.Root>
              <div className="mx-auto mt-1.5 flex w-full max-w-[860px] items-center justify-between px-1 text-[10.5px] text-[var(--text-faint)]">
                <span>
                  Model:{" "}
                  <strong className="font-mono text-[var(--text-muted)]">
                    {selectedModel === "auto" ? "auto (best available)" : selectedModel}
                  </strong>
                  {supportsReasoning ? ` · Reasoning: ${reasoningEffort}` : ""}
                </span>
                <span>Enter to send · Shift+Enter for newline</span>
              </div>
            </div>
          </ThreadPrimitive.Root>
        </div>
      </AssistantRuntimeProvider>
    </ChatToolContext.Provider>
  );
}

export function ChatPage({
  providers,
  initialModel,
  workspaceRoot,
  onWorkspaceChange,
  onRefreshOverview,
}: {
  providers: ProviderInfo[];
  initialModel?: string;
  workspaceRoot: string;
  onWorkspaceChange: (root: string) => void;
  onRefreshOverview: () => void;
}) {
  const [selectedModel, setSelectedModel] = useState<string>(initialModel || "auto");
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>("auto");
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("ask");
  const [workspaceInput, setWorkspaceInput] = useState(workspaceRoot);
  const [workspaceStatus, setWorkspaceStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [agentTools, setAgentTools] = useState<OpenAIToolDef[]>([]);
  const [apiKey, setApiKey] = useState("");
  const [threadKey, setThreadKey] = useState(0);

  useEffect(() => {
    if (initialModel) setSelectedModel(initialModel);
  }, [initialModel]);

  useEffect(() => {
    if (workspaceRoot) setWorkspaceInput(workspaceRoot);
  }, [workspaceRoot]);

  useEffect(() => {
    api.agentTools().then((r) => setAgentTools(r.tools ?? [])).catch(() => {});
    api.config().then((r) => setApiKey(r.config?.server?.apiKeys?.[0] ?? "")).catch(() => {});
    api
      .workspace()
      .then((w) => {
        if (w.root) {
          setWorkspaceInput(w.root);
          onWorkspaceChange(w.root);
        }
      })
      .catch(() => {});
  }, [onWorkspaceChange]);

  const supportsReasoning = useMemo(
    () => modelSupportsReasoning(selectedModel, providers),
    [selectedModel, providers],
  );

  const commitWorkspace = useCallback(async () => {
    const trimmed = workspaceInput.trim();
    if (!trimmed || trimmed === workspaceRoot) return;
    try {
      const res = await api.setWorkspace(trimmed);
      setWorkspaceInput(res.root);
      onWorkspaceChange(res.root);
      setWorkspaceStatus({ kind: "ok", text: `Workspace set to ${res.root}` });
    } catch (err) {
      setWorkspaceStatus({ kind: "error", text: (err as Error).message });
    }
  }, [workspaceInput, workspaceRoot, onWorkspaceChange]);

  return (
    <ChatThreadInner
      key={threadKey}
      providers={providers}
      selectedModel={selectedModel}
      onSelectModel={setSelectedModel}
      reasoningEffort={reasoningEffort}
      onSelectEffort={setReasoningEffort}
      supportsReasoning={supportsReasoning}
      workspaceInput={workspaceInput}
      onWorkspaceInputChange={setWorkspaceInput}
      onCommitWorkspace={commitWorkspace}
      workspaceStatus={workspaceStatus}
      approvalMode={approvalMode}
      onToggleApprovalMode={() => setApprovalMode((m) => (m === "ask" ? "auto" : "ask"))}
      onNewChat={() => setThreadKey((k) => k + 1)}
      apiKey={apiKey}
      agentTools={agentTools}
      onRefreshOverview={onRefreshOverview}
    />
  );
}
