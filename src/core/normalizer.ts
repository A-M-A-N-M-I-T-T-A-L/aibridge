/**
 * Request normalizer (pipeline stage 1, §5).
 * Validates the OpenAI-shaped body, coerces legacy `functions` / `function_call`
 * into `tools` / `tool_choice`, flattens multimodal content parts, and produces
 * the internal {@link ChatRequest}.
 */
import { randomUUID } from "node:crypto";
import type {
  ChatRequest,
  ContentPart,
  InternalMessage,
  InternalToolCall,
  ToolChoice,
  ToolDefinition,
} from "./architecture-types.js";

export interface RawRequest {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
  functions?: ToolDefinition[];
  function_call?: unknown;
  parallel_tool_calls?: unknown;
  reasoning_effort?: unknown;
  reasoning?: unknown;
  temperature?: unknown;
  max_tokens?: unknown;
  stream_options?: { include_usage?: boolean };
  id?: string;
  [key: string]: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function normalizeContent(value: unknown): { text: string; parts?: ContentPart[] } {
  if (typeof value === "string") return { text: value };
  if (!Array.isArray(value)) return { text: value == null ? "" : String(value) };
  const parts: ContentPart[] = [];
  let text = "";
  for (const raw of value) {
    if (typeof raw === "string") { text += raw; continue; }
    if (!isRecord(raw)) continue;
    const type = String(raw.type ?? "text");
    if (type === "text") {
      const t = String(raw.text ?? "");
      text += t;
      parts.push({ type: "text", text: t });
    } else if (type === "image_url" && isRecord(raw.image_url)) {
      parts.push({ type: "image_url", image_url: { url: String(raw.image_url.url ?? ""), detail: raw.image_url.detail as string | undefined } });
    } else if (type === "image" && isRecord(raw.image)) {
      parts.push({ type: "image_url", image_url: { url: String(raw.image.url ?? raw.image.data ?? "") } });
    } else if (type === "input_file" || type === "file") {
      const f = isRecord(raw.file) ? raw.file : raw;
      parts.push({
        type: "file",
        file: {
          filename: f.filename as string | undefined,
          file_data: f.file_data as string | undefined,
          file_id: f.file_id as string | undefined,
          data: f.data as string | undefined,
        },
      });
    } else if (raw.text !== undefined) {
      const t = String(raw.text);
      text += t;
      parts.push({ type: "text", text: t });
    }
  }
  return { text, parts: parts.length ? parts : undefined };
}

function normalizeToolCalls(value: unknown): InternalToolCall[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: InternalToolCall[] = [];
  value.forEach((raw, i) => {
    if (!isRecord(raw)) return;
    const fn = isRecord(raw.function) ? raw.function : {};
    out.push({
      id: String(raw.id ?? `call_auto_${i}`),
      name: String(fn.name ?? ""),
      arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    });
  });
  return out.length ? out : undefined;
}

function normalizeMessages(value: unknown): InternalMessage[] {
  if (!Array.isArray(value)) throw new TypeError("messages must be an array");
  if (!value.length) throw new TypeError("messages must not be empty");
  return value.map((raw, i) => {
    if (!isRecord(raw)) throw new TypeError(`messages[${i}] must be an object`);
    const role = String(raw.role ?? "user");
    if (!["system", "user", "assistant", "tool"].includes(role)) {
      throw new TypeError(`messages[${i}].role '${role}' is not supported`);
    }
    const { text, parts } = normalizeContent(raw.content);
    const msg: InternalMessage = { role: role as InternalMessage["role"], content: text };
    if (parts) msg.parts = parts;
    const calls = normalizeToolCalls(raw.tool_calls);
    if (calls) msg.toolCalls = calls;
    if (typeof raw.tool_call_id === "string") msg.toolCallId = raw.tool_call_id;
    if (typeof raw.name === "string") msg.name = raw.name;
    return msg;
  });
}

function normalizeTools(raw: RawRequest): ToolDefinition[] | undefined {
  const source = Array.isArray(raw.tools) ? raw.tools : Array.isArray(raw.functions) ? raw.functions : undefined;
  if (!source) return undefined;
  const tools: ToolDefinition[] = [];
  for (const t of source) {
    if (!isRecord(t)) continue;
    const fn = isRecord(t.function) ? t.function : t;
    const name = String(fn.name ?? "");
    if (!name) continue;
    tools.push({
      name,
      description: fn.description as string | undefined,
      parameters: isRecord(fn.parameters) ? fn.parameters : undefined,
    });
  }
  return tools.length ? tools : undefined;
}

function normalizeToolChoice(raw: RawRequest, tools?: ToolDefinition[]): ToolChoice | undefined {
  const v = raw.tool_choice ?? raw.function_call;
  if (v === undefined || v === null) return undefined;
  if (v === "none" || v === "auto" || v === "required") return v;
  if (isRecord(v) && isRecord(v.function) && typeof v.function.name === "string") {
    return { function: { name: v.function.name } };
  }
  // Legacy `function_call: { name: "..." }` (no `function` wrapper).
  if (isRecord(v) && typeof v.name === "string") {
    return { function: { name: v.name } };
  }
  if (typeof v === "string" && tools?.some((t) => t.name === v)) {
    return { function: { name: v } };
  }
  return "auto";
}

/** Validate + normalize an OpenAI chat-completions request body. */
export function normalizeRequest(raw: RawRequest): ChatRequest {
  if (typeof raw.model !== "string" || !raw.model.trim()) {
    throw new TypeError("model is required and must be a string");
  }
  const messages = normalizeMessages(raw.messages);
  const tools = normalizeTools(raw);
  const rawEffort = typeof raw.reasoning_effort === "string" ? raw.reasoning_effort.toLowerCase().trim() : undefined;
  const reasoningEffort =
    rawEffort === "none" || rawEffort === "off"
      ? "none"
      : rawEffort === "low" || rawEffort === "medium" || rawEffort === "high" || rawEffort === "max"
        ? rawEffort
        : undefined;
  const thinking =
    reasoningEffort === "none" || raw.reasoning === false
      ? false
      : reasoningEffort !== undefined || raw.reasoning === true
        ? true
        : undefined;
  const reasoning = thinking === true;
  return {
    id: typeof raw.id === "string" ? raw.id : `chatcmpl-${randomUUID()}`,
    model: raw.model.trim(),
    messages,
    stream: raw.stream === true,
    ...(tools ? { tools } : {}),
    ...(normalizeToolChoice(raw, tools) ? { toolChoice: normalizeToolChoice(raw, tools)! } : {}),
    ...(raw.parallel_tool_calls !== undefined ? { parallelToolCalls: Boolean(raw.parallel_tool_calls) } : {}),
    ...(reasoning ? { reasoningOutput: "reasoning_content" as const } : {}),
    ...(typeof raw.temperature === "number" ? { temperature: raw.temperature } : {}),
    ...(typeof raw.max_tokens === "number" ? { maxTokens: raw.max_tokens } : {}),
    extras: {
      includeUsage: raw.stream_options?.include_usage === true,
      ...(thinking !== undefined ? { thinking } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...Object.fromEntries(Object.entries(raw).filter(([k]) => !["model", "messages", "stream", "tools", "tool_choice"].includes(k))),
    },
  };
}
