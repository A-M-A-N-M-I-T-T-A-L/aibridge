/**
 * Tool prompt rendering + history rewrite (§6.1, §6.2, §6.5, §6.6).
 * The web chat only exchanges text, so we teach it a text protocol and later
 * translate the model's text back into OpenAI tool_calls.
 */
import type {
  ChatRequest,
  InternalMessage,
  InternalToolCall,
  PreparedRequest,
  ToolDefinition,
  ToolProfile,
  ToolChoice,
} from "../core/architecture-types.js";
import { getProfile, withOptions } from "./profiles.js";

export const DESCRIBE_TOOL = "describe_tool";

export interface RenderOptions {
  defaultProfile?: string;
  streamArguments?: boolean;
  maxPromptChars?: number;
  /** Put the tool protocol in a leading system message instead of the first user message. */
  asSystem?: boolean;
}

const INSTRUCTIONS = (profile: ToolProfile) => `You can call tools. To call one or more tools, reply with ONLY blocks in this exact format and nothing after them:

${profile.openTag}
{"name": "<tool_name>", "arguments": { ... valid JSON ... }}
${profile.closeTag}

Rules:
- Arguments must be valid JSON matching the schema.
- Do not wrap blocks in markdown code fences.
- Do not emit DSML, <|DSML|>, <function_calls>, or <invoke> markup — emit only ${profile.openTag} JSON blocks.
- After emitting tool calls, stop and wait for results.
- If no tool is needed, answer normally.
- Never claim you called a tool unless you emitted a block.`;

function oneLine(tool: ToolDefinition): string {
  return `<tool name="${tool.name}">${(tool.description ?? "").replace(/\s+/g, " ").slice(0, 100)}</tool>`;
}

/** Render tool schemas, dropping to one-line descriptions for the tail when oversized. */
export function renderToolPrompt(
  profile: ToolProfile,
  tools: ToolDefinition[],
  toolChoice: ToolChoice | undefined,
  maxPromptChars = 16_000,
): string {
  const full = tools.map((t) => profile.renderSchema(t)).join("\n");
  let schemaBlock = full;
  const tiered = full.length > maxPromptChars;
  if (tiered) {
    const keep = Math.max(1, Math.floor((maxPromptChars * 0.7) / Math.max(1, full.length / tools.length)));
    const head = tools.slice(0, keep).map((t) => profile.renderSchema(t));
    const tail = tools.slice(keep).map(oneLine);
    const describe: ToolDefinition = {
      name: DESCRIBE_TOOL,
      description: "Expand the full JSON schema for one tool whose description was abbreviated.",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    };
    schemaBlock = [...head, ...tail, profile.renderSchema(describe)].join("\n");
  }

  const choiceHint =
    toolChoice === "none"
      ? "\nDo NOT call any tool in this turn."
      : toolChoice === "required"
        ? "\nYou MUST call at least one tool."
        : typeof toolChoice === "object"
          ? `\nYou MUST call the tool '${toolChoice.function.name}'.`
          : "";

  const memoryHint = tools.some((t) => t.name === "memory_list" || t.name === "memory_save")
    ? "\n- Memory tools store cross-session notes only; if memory_list returns empty, still use earlier turns already visible in the current conversation."
    : "";

  return `${INSTRUCTIONS(profile)}${memoryHint}${choiceHint}\n\nAvailable tools:\n${schemaBlock}`;
}

function toolCallToBlock(call: InternalToolCall, profile: ToolProfile): string {
  const name = call.name || "unknown_tool";
  let args = call.arguments;
  try {
    const parsed = JSON.parse(args);
    args = JSON.stringify({ name, arguments: parsed });
  } catch {
    args = JSON.stringify({ name, arguments: {} });
  }
  return `${profile.openTag}\n${args}\n${profile.closeTag}`;
}

/** Rewrite assistant tool_calls and tool results into text the web chat understands. */
export function rewriteMessage(
  msg: InternalMessage,
  profile: ToolProfile,
  toolIds: Map<string, string>,
  external: Set<string>,
): InternalMessage {
  if (msg.role === "assistant" && msg.toolCalls?.length) {
    const blocks = msg.toolCalls.map((c) => {
      toolIds.set(c.id, c.name);
      external.add(c.name);
      return toolCallToBlock(c, profile);
    });
    const text = [msg.content, ...blocks].filter(Boolean).join("\n");
    return { ...msg, content: text, toolCalls: undefined };
  }
  if (msg.role === "tool") {
    const name = toolIds.get(msg.toolCallId ?? "") ?? msg.name ?? "unknown_tool";
    const text = `${profile.resultOpen(msg.toolCallId ?? "unknown", name)}\n${msg.content}\n${profile.resultClose}`;
    return { role: "user", content: text, parts: msg.parts };
  }
  return msg;
}

/** Full preparation step for a request that has tools. */
export function prepareTools(
  request: ChatRequest,
  target: { providerId: string; model: string },
  opts: RenderOptions = {},
): PreparedRequest {
  const profile = withOptions(
    getProfile(opts.defaultProfile, target.providerId, target.model),
    { streamArguments: opts.streamArguments },
  );
  const toolIds = new Map<string, string>();
  const external = new Set<string>();
  const tools = request.tools ?? [];

  // tool_choice "none": do not inject the protocol; strip tool history to text.
  if (!tools.length || request.toolChoice === "none") {
    const messages = request.messages.map((m) => ({ ...m, toolCalls: undefined }));
    return {
      ...request,
      providerId: target.providerId,
      providerModel: target.model,
      profile: undefined,
      toolIds,
      externalToolNames: external,
      messages,
    };
  }

  const toolPrompt = renderToolPrompt(profile, tools, request.toolChoice, opts.maxPromptChars);
  let messages: InternalMessage[] = request.messages.map((m) => rewriteMessage(m, profile, toolIds, external));

  if (opts.asSystem) {
    messages = [{ role: "system", content: toolPrompt }, ...messages];
  } else {
    const firstUser = messages.findIndex((m) => m.role === "user");
    if (firstUser >= 0) {
      const m = messages[firstUser]!;
      messages[firstUser] = { ...m, content: `${toolPrompt}\n\n---\n\n${m.content}` };
    } else {
      messages = [{ role: "system", content: toolPrompt }, ...messages];
    }
  }

  return {
    ...request,
    providerId: target.providerId,
    providerModel: target.model,
    profile,
    toolPrompt,
    toolIds,
    externalToolNames: external,
    messages,
  };
}

/** A hidden corrective turn appended after a malformed tool call (§6.4). */
export function correctiveMessage(reason: string, tools: ToolDefinition[]): InternalMessage {
  const names = tools.map((t) => t.name).join(", ");
  return {
    role: "user",
    content: `[correction] ${reason}. Available tools: ${names}. Reply with a corrected ${"<tool_call>"} block only.`,
  };
}
