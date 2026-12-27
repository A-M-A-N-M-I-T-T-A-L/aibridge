/**
 * Conformance harness (§18): a deterministic scripted agent loop against a
 * fake filesystem, fixture scrubbing, and a capability matrix renderer.
 */
import type {
  ProviderAdapter,
  Credential,
  InternalMessage,
  ToolDefinition,
  ProviderEvent,
} from "../core/architecture-types.js";
import { ToolEmulatorImpl } from "../tools/emulator.js";
import { prepareTools } from "../tools/render.js";
import { normalizeRequest } from "../core/normalizer.js";

export class FakeFs {
  readonly files = new Map<string, string>();
  write(path: string, content: string): void { this.files.set(path, content); }
  read(path: string): string | undefined { return this.files.get(path); }
  snapshot(): Record<string, string> { return Object.fromEntries(this.files); }
}

export const WRITE_TOOL: ToolDefinition = {
  name: "write_file",
  description: "Write text to a file",
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
};

export interface ScriptedLoopOptions {
  task: string;
  expectedFile?: string;
  maxTurns?: number;
}

export interface ScriptedLoopResult {
  fs: FakeFs;
  turns: number;
  toolCalls: number;
  ok: boolean;
  transcript: string[];
}

/** Drive one provider through a write-file loop without a real harness. */
export async function scriptedLoop(
  adapter: ProviderAdapter,
  cred: Credential,
  opts: ScriptedLoopOptions,
): Promise<ScriptedLoopResult> {
  const fs = new FakeFs();
  const emulator = new ToolEmulatorImpl({ maxRepairRetries: 1 });
  const messages: InternalMessage[] = [
    {
      role: "user",
      content: `${opts.task}\n\nWhen you have the file content, call write_file with the path and the complete content.`,
    },
  ];
  let toolCalls = 0;
  const transcript: string[] = [];
  const controller = new AbortController();

  for (let turn = 0; turn < (opts.maxTurns ?? 3); turn++) {
    const request = normalizeRequest({
      model: `${adapter.id}/m`,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      tools: [WRITE_TOOL],
      tool_choice: turn === 0 ? "required" : "auto",
    });
    const prepared = prepareTools(request, { providerId: adapter.id, model: "m" });
    const conv = await adapter.createConversation(cred, { model: "m" });
    const events = adapter.sendMessage(
      cred, conv,
      { text: prepared.messages.map((m) => m.content).join("\n\n"), messages: prepared.messages },
      controller.signal,
    );
    let text = "";
    const calls = new Map<number, { id?: string; name?: string; args: string }>();
    for await (const delta of emulator.parseStream(events, prepared.profile!, prepared)) {
      if (delta.content) text += delta.content;
      for (const c of delta.toolCalls ?? []) {
        const prior = calls.get(c.index) ?? { args: "" };
        prior.id ??= c.id;
        prior.name ??= c.function?.name;
        prior.args += c.function?.arguments ?? "";
        calls.set(c.index, prior);
      }
    }
    for (const call of calls.values()) {
      try {
        const args = JSON.parse(call.args || "{}") as { path?: string; content?: string };
        if (call.name === "write_file" && args.path && typeof args.content === "string") {
          fs.write(args.path, args.content);
          toolCalls++;
          messages.push({
            role: "user",
            content: `<tool_result id="${call.id ?? "call_unknown"}" name="write_file">written ${args.path}</tool_result>`,
          });
        }
      } catch { /* malformed args ignored — conformance score suffers */ }
    }
    transcript.push(text);
    if (!opts.expectedFile || fs.read(opts.expectedFile) !== undefined) break;
  }
  return {
    fs,
    turns: transcript.length,
    toolCalls,
    ok: opts.expectedFile ? fs.read(opts.expectedFile) !== undefined : toolCalls > 0,
    transcript,
  };
}

/** Redact tokens/cookies from a recorded provider fixture. */
export function scrubFixture(text: string): string {
  return text
    .replace(/(cookie|authorization|set-cookie)\s*[:=]\s*[^\r\n,;}]+/gi, "$1: [REDACTED]")
    .replace(/Bearer\s+[\w.=-]+/gi, "Bearer [REDACTED]")
    .replace(/(sk|wb|ab)-[A-Za-z0-9_-]{16,}/g, "[REDACTED]");
}

export interface CapabilityResult {
  provider: string;
  tools?: number;
  images?: boolean;
  thinking?: boolean;
  streaming?: boolean;
}

/** Render the auto-generated capability matrix (Markdown). */
export function capabilityMatrix(results: CapabilityResult[]): string {
  const lines = ["| provider | tools | images | thinking | streaming |", "|---|---|---|---|---|"];
  for (const r of results) {
    lines.push(
      `| ${r.provider} | ${r.tools === undefined ? "—" : `${Math.round(r.tools * 100)}%`} | ${r.images ? "yes" : "no"} | ${r.thinking ? "yes" : "no"} | ${r.streaming ? "yes" : "no"} |`,
    );
  }
  return lines.join("\n");
}
