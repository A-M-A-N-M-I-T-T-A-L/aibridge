import type {
  AttachmentAdapter,
  CompleteAttachment,
  PendingAttachment,
  ThreadAssistantMessagePart,
  ThreadMessage,
  ThreadMessageLike,
  ThreadSuggestion,
} from "@assistant-ui/react";
import type {
  ChatFileAttachment,
  ChatImageAttachment,
  ChatMessageRecord,
  ChatMessageTiming,
  ContextPreviewResponse,
  ProviderInfo,
} from "./types";

export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const CODE_TEXT_EXTENSIONS =
  ".txt,.md,.markdown,.json,.js,.mjs,.cjs,.ts,.tsx,.jsx,.css,.scss,.html,.htm,.yaml,.yml,.toml,.csv,.log,.py,.go,.rs,.sh,.ps1,.sql,.xml,.env,.gitignore";

export const CODE_TEXT_ACCEPT = [
  "text/*",
  "application/json",
  "application/javascript",
  "application/xml",
  CODE_TEXT_EXTENSIONS,
].join(",");

/**
 * Custom text/code attachment adapter for @assistant-ui/react CompositeAttachmentAdapter.
 * Extends SimpleTextAttachmentAdapter coverage to source code extensions and enforces a 512 KB cap.
 */
export class CodeAwareTextAttachmentAdapter implements AttachmentAdapter {
  accept = CODE_TEXT_ACCEPT;

  async add({ file }: { file: File }): Promise<PendingAttachment> {
    if (file.size > MAX_FILE_BYTES) {
      throw new Error(`File "${file.name}" exceeds 512 KB text limit.`);
    }
    return {
      id: makeUid("att"),
      type: "document",
      name: file.name || "attachment.txt",
      contentType: file.type || "text/plain",
      file,
      status: { type: "requires-action", reason: "composer-send" },
    };
  }

  async send(
    attachment: PendingAttachment,
    options?: { signal?: AbortSignal },
  ): Promise<CompleteAttachment> {
    if (options?.signal?.aborted) {
      const err = new Error("Attachment read aborted");
      err.name = "AbortError";
      throw err;
    }
    const text = await attachment.file.text();
    const safeName = attachment.name
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    return {
      ...attachment,
      status: { type: "complete" },
      content: [
        {
          type: "text",
          text: `<attached_file name="${safeName}" mime="${attachment.contentType || "text/plain"}" bytes="${attachment.file.size}">\n${text}\n</attached_file>`,
        },
      ],
    };
  }

  async remove(): Promise<void> {}
}

/**
 * Image attachment adapter with an 8 MB cap returning data-URL image parts for vision models.
 */
export class CappedImageAttachmentAdapter implements AttachmentAdapter {
  accept = "image/*";

  async add({ file }: { file: File }): Promise<PendingAttachment> {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error(`Image "${file.name}" exceeds 8 MB limit.`);
    }
    return {
      id: makeUid("img"),
      type: "image",
      name: file.name || "pasted-image.png",
      contentType: file.type || "image/png",
      file,
      status: { type: "requires-action", reason: "composer-send" },
    };
  }

  async send(
    attachment: PendingAttachment,
    options?: { signal?: AbortSignal },
  ): Promise<CompleteAttachment> {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      const onAbort = () => {
        reader.abort();
        const err = new Error("Image read aborted");
        err.name = "AbortError";
        reject(err);
      };
      reader.onload = () => {
        options?.signal?.removeEventListener("abort", onAbort);
        resolve(String(reader.result ?? ""));
      };
      reader.onerror = () => {
        options?.signal?.removeEventListener("abort", onAbort);
        reject(reader.error ?? new Error("Failed to read image"));
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      reader.readAsDataURL(attachment.file);
    });
    return {
      ...attachment,
      status: { type: "complete" },
      content: [
        {
          type: "image",
          image: dataUrl,
          filename: attachment.name,
        },
      ],
    };
  }

  async remove(): Promise<void> {}
}

export function makeUid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export type OpenAIContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface OpenAIMessage {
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

export function modelSupportsReasoning(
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
  return /(reason|think|r1|o1|o3|o4|opus|sonnet|pro|max|deep|flash-thinking|qwq)/i.test(
    modelId,
  );
}

/** Real provider context window limit from backend capabilities (defaults to 64k for auto/unknown). */
export function contextWindowForModel(
  selectedModel: string,
  providers: ProviderInfo[],
): number {
  if (selectedModel === "auto" || selectedModel === "aibridge/auto") {
    const readyCaps = providers
      .filter((p) => (p.saved || p.anonymous) && !p.beta)
      .map((p) => Number((p.capabilities as { contextTokens?: number } | undefined)?.contextTokens))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (readyCaps.length > 0) return Math.max(...readyCaps);
    return 128_000;
  }
  const slash = selectedModel.indexOf("/");
  const provId = slash > 0 ? selectedModel.slice(0, slash) : selectedModel;
  const prov = providers.find((p) => p.id === provId);
  const n = Number((prov?.capabilities as { contextTokens?: number } | undefined)?.contextTokens);
  return Number.isFinite(n) && n > 0 ? n : 64_000;
}

/** Format compact token counters matching assistant-ui demo ("830k", "1M", "1.4k"). */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return k >= 10 || k % 1 === 0 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
  }
  return String(Math.round(tokens));
}

export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function shortModelLabel(selectedModel: string): string {
  if (selectedModel === "auto" || selectedModel === "aibridge/auto") return "Auto";
  const slash = selectedModel.indexOf("/");
  return slash > 0 ? selectedModel.slice(slash + 1) : selectedModel;
}

export function computeSimpleDiff(
  oldText: string,
  newText: string,
  maxLines = 80,
): string {
  if (oldText === newText) return "(no changes)";
  const oldLines = oldText.length ? oldText.split(/\r?\n/) : [];
  const newLines = newText.length ? newText.split(/\r?\n/) : [];
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (
    oldEnd >= prefix &&
    newEnd >= prefix &&
    oldLines[oldEnd] === newLines[newEnd]
  ) {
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
    return [
      ...out.slice(0, maxLines),
      `... (${out.length - maxLines} more line(s))`,
    ].join("\n");
  }
  return out.join("\n");
}

export function safeParseArgs(raw: string): Record<string, unknown> {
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

export function buildContextSystemPrompt(
  ctx: ContextPreviewResponse | null,
): string {
  if (!ctx) return "";
  const sections: string[] = [];
  if (ctx.project) {
    sections.push(`Active project: ${ctx.project.name} (${ctx.project.root})`);
  }
  if (ctx.memories.length > 0) {
    const memLines = ctx.memories.map(
      (m) =>
        `- [${m.scope}] ${m.title}: ${m.content.replace(/\s+/g, " ").slice(0, 600)}`,
    );
    sections.push(`Persistent memories:\n${memLines.join("\n")}`);
  }
  if (ctx.enabledSkills.length > 0) {
    const skillLines = ctx.enabledSkills.map(
      (s) =>
        `- ${s.name} (id: ${s.id})${s.description ? `: ${s.description}` : ""}`,
    );
    sections.push(
      `Available skills (call skill_read with id to load full SKILL.md instructions):\n${skillLines.join("\n")}`,
    );
  }
  if (ctx.mcpTools.length > 0) {
    const mcpLines = ctx.mcpTools.map(
      (t) => `- ${t.exposedName} (${t.serverName}): ${t.description}`,
    );
    sections.push(`Connected MCP tools:\n${mcpLines.join("\n")}`);
  }
  return sections.join("\n\n");
}

/** Extract images & text files from a ThreadMessage's native attachments + content parts. */
function extractMessageMedia(m: ThreadMessage): {
  images: ChatImageAttachment[];
  files: ChatFileAttachment[];
} {
  const images: ChatImageAttachment[] = [];
  const files: ChatFileAttachment[] = [];
  const seenImages = new Set<string>();
  const seenFiles = new Set<string>();

  const pushImage = (url: string, name: string, mime = "image/png") => {
    if (!url || seenImages.has(url)) return;
    seenImages.add(url);
    images.push({
      id: makeUid("img"),
      name: name || "image.png",
      mime,
      size: Math.round((url.length * 3) / 4),
      dataUrl: url,
    });
  };

  const pushFile = (name: string, content: string, mime = "text/plain") => {
    const key = `${name}:${content.length}`;
    if (seenFiles.has(key)) return;
    seenFiles.add(key);
    files.push({
      id: makeUid("file"),
      name: name || "attachment.txt",
      mime,
      size: content.length,
      content,
    });
  };

  if (m.role === "user") {
    for (const att of m.attachments ?? []) {
      const content = (att as CompleteAttachment).content ?? [];
      for (const part of content) {
        if (part.type === "image") {
          pushImage(
            part.image,
            part.filename ?? att.name,
            att.contentType ?? "image/png",
          );
        } else if (part.type === "text") {
          pushFile(att.name, part.text, att.contentType ?? "text/plain");
        }
      }
    }
    for (const part of m.content) {
      if (part.type === "image") {
        pushImage(part.image, part.filename ?? "image.png");
      }
    }
  }

  return { images, files };
}

export function buildOpenAIHistory(
  messages: readonly ThreadMessage[],
  contextPrompt: string,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  if (contextPrompt.trim()) {
    out.push({ role: "system", content: contextPrompt });
  }
  for (const m of messages) {
    if (m.role === "system") {
      const text = m.content
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n")
        .trim();
      if (text) out.push({ role: "system", content: text });
    } else if (m.role === "user") {
      const text = m.content
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n")
        .trim();
      const { images, files } = extractMessageMedia(m);
      let fullText = text;
      if (files.length > 0) {
        const blocks = files.map((f) =>
          f.content.startsWith("<attached_file ")
            ? `\n\n${f.content}`
            : `\n\n<attached_file name="${f.name}" mime="${f.mime}" bytes="${f.size}">\n${f.content}\n</attached_file>`,
        );
        fullText = `${fullText}${blocks.join("")}`.trim();
      }
      if (!fullText && images.length > 0) {
        fullText = "Inspect the attached image(s).";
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
      const text = m.content
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n")
        .trim();
      if (text) out.push({ role: "assistant", content: text });
    }
  }
  return out;
}

export function toInitialThreadMessages(
  records: ChatMessageRecord[],
): ThreadMessageLike[] {
  const out: ThreadMessageLike[] = [];
  for (const r of records) {
    if (r.role !== "user" && r.role !== "assistant" && r.role !== "system") {
      continue;
    }
    if (r.role === "user") {
      const attachments: CompleteAttachment[] = [];
      for (const img of r.images ?? []) {
        attachments.push({
          id: img.id || makeUid("img"),
          type: "image",
          name: img.name || "image.png",
          contentType: img.mime || "image/png",
          status: { type: "complete" },
          content: [{ type: "image", image: img.dataUrl, filename: img.name }],
        });
      }
      for (const f of r.attachments ?? []) {
        attachments.push({
          id: f.id || makeUid("file"),
          type: "document",
          name: f.name || "file.txt",
          contentType: f.mime || "text/plain",
          status: { type: "complete" },
          content: [{ type: "text", text: f.content }],
        });
      }
      out.push({
        id: r.id,
        role: "user",
        content: [{ type: "text", text: r.content }],
        createdAt: new Date(r.createdAt || Date.now()),
        ...(attachments.length > 0 ? { attachments } : {}),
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
      out.push({
        id: r.id,
        role: "assistant",
        content: parts as unknown as ThreadMessageLike["content"],
        createdAt: new Date(r.createdAt || Date.now()),
        metadata: {
          custom: {
            ...(r.routedTo ? { routedTo: r.routedTo } : {}),
            ...(r.timing ? { timing: r.timing } : {}),
          },
        },
      });
    }
  }
  return out;
}

export function serializeThreadMessages(
  messages: readonly ThreadMessage[],
  assistantParts?: ThreadAssistantMessagePart[],
  meta?: { routedTo?: string; timing?: ChatMessageTiming },
): ChatMessageRecord[] {
  const out: ChatMessageRecord[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "system") {
      continue;
    }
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
          args: (part.args && typeof part.args === "object"
            ? part.args
            : {}) as Record<string, unknown>,
          ...(part.result !== undefined ? { result: part.result } : {}),
          ...(part.isError ? { isError: true } : {}),
        });
      }
    }
    const custom = (m.metadata?.custom ?? {}) as {
      routedTo?: string;
      timing?: ChatMessageTiming;
    };
    const nativeTiming = (
      m.metadata as { timing?: ChatMessageTiming } | undefined
    )?.timing;
    const timing = nativeTiming ?? custom.timing;
    const { images, files } =
      m.role === "user"
        ? extractMessageMedia(m)
        : { images: [], files: [] };

    const rec: ChatMessageRecord = {
      id: m.id,
      role: m.role,
      content: textParts.join("\n"),
      createdAt: m.createdAt ? m.createdAt.getTime() : Date.now(),
    };
    if (reasoningParts.length > 0) rec.reasoning = reasoningParts.join("\n");
    if (custom.routedTo) rec.routedTo = custom.routedTo;
    if (toolCalls.length > 0) rec.toolCalls = toolCalls;
    if (images.length > 0) rec.images = images;
    if (files.length > 0) rec.attachments = files;
    if (timing) rec.timing = timing;
    out.push(rec);
  }

  if (assistantParts) {
    const text = assistantParts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    const reasoning = assistantParts
      .filter(
        (p): p is { type: "reasoning"; text: string } => p.type === "reasoning",
      )
      .map((p) => p.text)
      .join("\n");
    const toolCalls = assistantParts
      .filter(
        (
          p,
        ): p is Extract<ThreadAssistantMessagePart, { type: "tool-call" }> =>
          p.type === "tool-call",
      )
      .map((p) => ({
        id: p.toolCallId,
        name: p.toolName,
        args: (p.args && typeof p.args === "object"
          ? p.args
          : {}) as Record<string, unknown>,
        ...(p.result !== undefined ? { result: p.result } : {}),
        ...(p.isError ? { isError: true } : {}),
      }));
    out.push({
      id: makeUid("msg"),
      role: "assistant",
      content: text,
      ...(reasoning ? { reasoning } : {}),
      ...(meta?.routedTo ? { routedTo: meta.routedTo } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(meta?.timing ? { timing: meta.timing } : {}),
      createdAt: Date.now(),
    });
  }

  return out;
}

const FEEDBACK_STORAGE_KEY = "aibridge-message-feedback";

export function loadFeedbackMap(): Record<string, "positive" | "negative"> {
  try {
    const raw = localStorage.getItem(FEEDBACK_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, "positive" | "negative">)
      : {};
  } catch {
    return {};
  }
}

export function saveFeedbackEntry(
  key: string,
  value: "positive" | "negative",
): void {
  try {
    const map = loadFeedbackMap();
    map[key] = value;
    localStorage.setItem(FEEDBACK_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore storage errors */
  }
}

/**
 * Generates contextual follow-up suggestion pills purely client-side
 * after an assistant reply settles (zero extra upstream LLM calls).
 */
export function buildFollowUpSuggestions(
  messages: readonly ThreadMessage[],
): readonly ThreadSuggestion[] {
  const lastAssistant = [...messages]
    .reverse()
    .find((m) => m.role === "assistant");
  if (!lastAssistant) return [];

  const text = lastAssistant.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join(" ")
    .toLowerCase();
  const toolNames = lastAssistant.content
    .filter((p) => p.type === "tool-call")
    .map((p) => (p as { toolName: string }).toolName);

  if (toolNames.includes("run_task") || toolNames.includes("get_task_status")) {
    return [
      { prompt: "Explain the output and any warnings or errors." },
      { prompt: "Suggest the next command to verify this." },
    ];
  }
  if (
    toolNames.includes("list_files") ||
    toolNames.includes("read_file") ||
    toolNames.includes("search_files")
  ) {
    return [
      { prompt: "Summarize the key files and how they connect." },
      { prompt: "Point out any bugs or improvements to make." },
    ];
  }
  if (toolNames.includes("write_file") || toolNames.includes("edit_file")) {
    return [
      { prompt: "Run the relevant checks or tests for this change." },
      { prompt: "Review the diff for edge cases." },
    ];
  }
  if (text.includes("```") || /function |const |import |class /.test(text)) {
    return [
      { prompt: "Show a concise example or test for this." },
      { prompt: "Walk through any edge cases or trade-offs." },
    ];
  }
  if (text.length > 180) {
    return [
      { prompt: "Summarize that in 3 concise bullets." },
      { prompt: "Give me a concrete next step." },
    ];
  }
  return [
    { prompt: "Elaborate with a practical example." },
    { prompt: "Compare alternative approaches." },
  ];
}
