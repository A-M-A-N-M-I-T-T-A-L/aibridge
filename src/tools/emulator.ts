/**
 * Tool-call emulation service (§6). Wires protocol preparation, the streaming
 * parser, validation/repair and corrective retries into the pipeline.
 */
import type {
  ChatRequest,
  PreparedRequest,
  ProviderEvent,
  ToolDefinition,
  InternalMessage,
  ToolProfile,
} from "../core/architecture-types.js";
import type { NormalizedDelta, ToolEmulator } from "../core/service-interfaces.js";
import { BridgeError } from "../observability/errors.js";
import { metrics, metricKeys } from "../observability/metrics.js";
import { prepareTools, correctiveMessage, DESCRIBE_TOOL } from "./render.js";
import { ToolStreamParser } from "./parser.js";
import type { RenderOptions } from "./render.js";

export interface ToolEmulatorOptions extends RenderOptions {
  maxRepairRetries?: number;
  onEvent?: (event: { type: string; [key: string]: unknown }) => void;
}

export class ToolEmulatorImpl implements ToolEmulator {
  constructor(private readonly opts: ToolEmulatorOptions = {}) {}

  prepare(request: ChatRequest, target: { providerId: string; model: string }): PreparedRequest {
    return prepareTools(request, target, this.opts);
  }

  async *parseStream(
    events: AsyncIterable<ProviderEvent>,
    profile: ToolProfile,
    request: PreparedRequest,
    resend?: (messages: InternalMessage[]) => AsyncIterable<ProviderEvent>,
  ): AsyncIterable<NormalizedDelta> {
    if (!profile) {
      for await (const ev of events) {
        if (ev.type === "text-delta") yield { content: ev.text };
        else if (ev.type === "reasoning-delta") yield { reasoning: ev.text };
        else if (ev.type === "usage") yield { usage: { prompt_tokens: ev.usage.promptTokens, completion_tokens: ev.usage.completionTokens, total_tokens: ev.usage.totalTokens, estimated: ev.usage.estimated } };
        else if (ev.type === "error") throw ev.error;
        else if (ev.type === "done") yield { finishReason: ev.reason === "filtered" ? "content_filter" : ev.reason };
      }
      return;
    }
    yield* this.parse(events, profile, request, resend, 0);
  }

  private async *parse(
    events: AsyncIterable<ProviderEvent>,
    profile: NonNullable<PreparedRequest["profile"]>,
    request: PreparedRequest,
    resend: ((messages: InternalMessage[]) => AsyncIterable<ProviderEvent>) | undefined,
    retry: number,
  ): AsyncIterable<NormalizedDelta> {
    const tools: ToolDefinition[] = request.tools ?? [];
    const invalid: string[] = [];
    let describeRequested: string | undefined;
    const parser = new ToolStreamParser(profile, {
      streamArguments: profile.streamArguments,
      knownTools: tools,
      onInvalid: (reason) => {
        invalid.push(reason);
        metrics.inc(metricKeys.repairs);
        this.opts.onEvent?.({ type: "tool.repair", reason, retry });
      },
      onCall: (name) => {
        if (name === DESCRIBE_TOOL) return;
        request.toolIds.set(`call_${name}`, name);
      },
    });

    let finishReason: NormalizedDelta["finishReason"] = "stop";
    for await (const ev of events) {
      switch (ev.type) {
        case "text-delta": {
          for (const delta of parser.push(ev.text)) {
            if (this.isMeta(delta)) { describeRequested ??= this.metaName(delta); continue; }
            yield delta;
          }
          break;
        }
        case "reasoning-delta":
          // Reasoning is parsed first and never fed into the tool parser (§10).
          yield { reasoning: ev.text };
          break;
        case "usage":
          yield { usage: { prompt_tokens: ev.usage.promptTokens, completion_tokens: ev.usage.completionTokens, total_tokens: ev.usage.totalTokens, estimated: ev.usage.estimated } };
          break;
        case "done":
          finishReason = ev.reason === "filtered" ? "content_filter" : ev.reason;
          break;
        case "error":
          throw ev.error;
        default:
          break;
      }
    }
    for (const delta of parser.end()) {
      if (this.isMeta(delta)) { describeRequested ??= this.metaName(delta); continue; }
      yield delta;
    }

    // describe_tool is resolved by the bridge itself, never shown to the harness.
    if (describeRequested && resend && retry < (this.opts.maxRepairRetries ?? 2)) {
      const tool = tools.find((t) => t.name === describeRequested);
      const schema = tool ? profile.renderSchema(tool) : "unknown tool";
      const followup: InternalMessage = {
        role: "user",
        content: `${profile.resultOpen("describe", DESCRIBE_TOOL)}\n${schema}\n${profile.resultClose}\nNow answer using the tool you need.`,
      };
      yield* this.parse(resend([...request.messages, followup]), profile, request, resend, retry + 1);
      return;
    }

    const hasCalls = parser.calls.filter((c) => c.name !== DESCRIBE_TOOL).length > 0;
    const maxRetries = this.opts.maxRepairRetries ?? 2;
    const required = request.toolChoice === "required" || (typeof request.toolChoice === "object" && Boolean(request.toolChoice.function.name));
    const named = typeof request.toolChoice === "object" ? request.toolChoice.function.name : undefined;
    const wrongName = named && hasCalls && !parser.calls.some((c) => c.name === named);

    if ((invalid.length || (required && !hasCalls) || wrongName) && resend && retry < maxRetries) {
      const reason = invalid.join("; ") ||
        (wrongName ? `you called the wrong tool; you must call ${named}` : "no tool call was emitted");
      yield* this.parse(resend([...request.messages, correctiveMessage(reason, tools)]), profile, request, resend, retry + 1);
      return;
    }

    if (invalid.length || (required && !hasCalls)) {
      const message = invalid.length
        ? `Tool call could not be parsed after ${retry} repair attempt(s): ${invalid[0]}`
        : "No tool call was emitted although one was required.";
      if (required) {
        throw new BridgeError("TOOL_PROTOCOL_VIOLATION", message, { detail: invalid });
      }
      yield { content: `\n\n[webbridge] ${message}` };
    }
    if (hasCalls) yield { finishReason: "tool_calls" };
    else if (finishReason !== "stop") yield { finishReason };
  }

  private isMeta(delta: NormalizedDelta): boolean {
    return Boolean(delta.toolCalls?.some((c) => c.function?.name === DESCRIBE_TOOL));
  }

  private metaName(delta: NormalizedDelta): string | undefined {
    const call = delta.toolCalls?.find((c) => c.function?.name === DESCRIBE_TOOL);
    return call?.function?.arguments ? safeArgName(call.function.arguments) : undefined;
  }
}

function safeArgName(raw: string): string | undefined {
  try {
    const v = JSON.parse(raw) as { name?: string };
    return typeof v.name === "string" ? v.name : undefined;
  } catch {
    return undefined;
  }
}
