/**
 * Streaming tool-call parser state machine (§6.3).
 *
 * TEXT → MAYBE_OPEN → IN_CALL → CALL_DONE → TEXT. At most
 * `openTag.length - 1` characters are ever held back, so ordinary text is
 * flushed immediately and a half-emitted tag never leaks to the harness.
 * Reasoning is handled *before* this parser by the emulator (§10).
 */
import { randomUUID } from "node:crypto";
import type { ToolDefinition, ToolProfile } from "../core/architecture-types.js";
import type { NormalizedDelta } from "../core/service-interfaces.js";
import { stripFences, parseCallObject, validateToolCall } from "./repair.js";

export interface ParserOptions {
  streamArguments?: boolean;
  knownTools?: ToolDefinition[];
  onInvalid?: (reason: string, raw: string) => void;
  onCall?: (name: string, id: string) => void;
  /** Emit call blocks buffered (one delta) instead of chunking arguments. */
  chunkSize?: number;
}

export class ToolStreamParser {
  private state: "TEXT" | "IN_CALL" = "TEXT";
  private buf = "";
  private callBuf = "";
  private index = 0;
  readonly calls: Array<{ id: string; name: string; arguments: string }> = [];

  constructor(
    private readonly profile: ToolProfile,
    private readonly opts: ParserOptions = {},
  ) {}

  push(text: string): NormalizedDelta[] {
    if (!text) return [];
    const out: NormalizedDelta[] = [];
    if (this.state === "IN_CALL") {
      this.callBuf += text;
      const closeAt = this.callBuf.indexOf(this.profile.closeTag);
      if (closeAt >= 0) {
        const inside = this.callBuf.slice(0, closeAt);
        const rest = this.callBuf.slice(closeAt + this.profile.closeTag.length);
        this.callBuf = "";
        this.state = "TEXT";
        out.push(...this.finalize(inside));
        if (rest) out.push(...this.push(rest));
      }
      return out;
    }

    this.buf += text;
    for (;;) {
      if (this.buf.startsWith(this.profile.openTag)) {
        const rest = this.buf.slice(this.profile.openTag.length);
        this.state = "IN_CALL";
        this.callBuf = rest;
        this.buf = "";
        // The remainder of this chunk is the call body — do not loop back into
        // TEXT handling, or it would be flushed to the harness as content.
        const closeAt = this.callBuf.indexOf(this.profile.closeTag);
        if (closeAt >= 0) {
          const inside = this.callBuf.slice(0, closeAt);
          const tail = this.callBuf.slice(closeAt + this.profile.closeTag.length);
          this.callBuf = "";
          this.state = "TEXT";
          out.push(...this.finalize(inside));
          if (tail) out.push(...this.push(tail));
        }
        break;
      }
      if (this.profile.bareJsonFallback && this.buf.trimStart().startsWith("{")) {
        const ready = this.tryBareJson(out);
        if (ready) continue;
      }
      const hold = this.holdbackLength(this.buf);
      if (hold > 0) {
        if (hold < this.buf.length) out.push({ content: this.buf.slice(0, this.buf.length - hold) });
        this.buf = this.buf.slice(this.buf.length - hold);
      } else if (this.buf) {
        out.push({ content: this.buf });
        this.buf = "";
      }
      break;
    }
    return out;
  }

  end(): NormalizedDelta[] {
    const out: NormalizedDelta[] = [];
    if (this.state === "IN_CALL" && this.callBuf) {
      this.opts.onInvalid?.("unterminated tool call (missing close tag)", this.callBuf);
      // Do not leak the raw block as user-visible text; the emulator either
      // retries with a corrective turn or emits a clean warning.
      this.callBuf = "";
    }
    if (this.buf) {
      out.push({ content: this.buf });
      this.buf = "";
    }
    return out;
  }

  /** How many trailing characters could still become the opening tag. */
  private holdbackLength(buf: string): number {
    const tag = this.profile.openTag;
    const max = Math.min(tag.length - 1, buf.length);
    for (let k = max; k > 0; k--) {
      if (buf.slice(-k) === tag.slice(0, k)) return k;
    }
    return 0;
  }

  private tryBareJson(out: NormalizedDelta[]): boolean {
    const start = this.buf.search(/\S/);
    if (start < 0) return false;
    const s = this.buf.slice(start);
    if (!s.startsWith("{")) return false;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (esc) { esc = false; continue; }
      if (ch === "\\" && inStr) { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) { end = i + 1; break; }
    }
    if (end < 0) return false; // incomplete — keep holding
    const candidate = s.slice(0, end);
    const parsed = parseCallObject(candidate);
    const known = this.opts.knownTools ?? [];
    if (parsed && known.some((t) => t.name === parsed.name)) {
      this.buf = s.slice(end) + this.buf.slice(0, start);
      out.push(...this.emitCall(parsed.name, parsed.arguments));
      return true;
    }
    return false;
  }

  private finalize(raw: string): NormalizedDelta[] {
    const cleaned = this.profile.fenceTolerant ? stripFences(raw) : raw.trim();
    const parsed = parseCallObject(cleaned);
    if (!parsed) {
      this.opts.onInvalid?.("could not parse tool call JSON", cleaned);
      return [];
    }
    const validated = validateToolCall({ name: parsed.name, arguments: parsed.arguments }, this.opts.knownTools ?? []);
    if (!validated.ok) {
      this.opts.onInvalid?.(validated.error ?? "invalid tool call", cleaned);
      return [];
    }
    return this.emitCall(validated.name, validated.arguments, validated.fuzzyName, validated.repaired);
  }

  private emitCall(name: string, args: string, _fuzzy?: string, _repaired?: boolean): NormalizedDelta[] {
    const id = `call_${randomUUID().slice(0, 12)}`;
    const index = this.index++;
    this.calls.push({ id, name, arguments: args });
    this.opts.onCall?.(name, id);
    const out: NormalizedDelta[] = [
      { toolCalls: [{ index, id, type: "function", function: { name, arguments: "" } }] },
    ];
    if (this.opts.streamArguments && args.length > 1) {
      const size = this.opts.chunkSize ?? 48;
      for (let i = 0; i < args.length; i += size) {
        out.push({ toolCalls: [{ index, function: { arguments: args.slice(i, i + size) } }] });
      }
    } else {
      out.push({ toolCalls: [{ index, function: { arguments: args } }] });
    }
    return out;
  }
}
