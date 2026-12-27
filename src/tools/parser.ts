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

const PIPE_SEP = "[|｜](?:\\s*[|｜])?";
const DSML_OPEN_PREFIX = `<\\s*${PIPE_SEP}\\s*DSML\\s*${PIPE_SEP}\\s*`;
const DSML_CLOSE_PREFIX = `<\\s*/\\s*${PIPE_SEP}\\s*DSML\\s*${PIPE_SEP}\\s*`;

const XML_OPEN_TAG_RE = new RegExp(
  `(?:${DSML_OPEN_PREFIX}(?<dsmlTag>function_calls|calls|invoke)(?:\\s[^>]*)?>|<(?<xmlTag>function_calls|invoke)(?:\\s[^>]*)?>)`,
  "i",
);

const XML_CLOSE_RE: Record<string, RegExp> = {
  "dsml-calls": new RegExp(`${DSML_CLOSE_PREFIX}calls\\s*>`, "i"),
  "dsml-function_calls": new RegExp(`${DSML_CLOSE_PREFIX}function_calls\\s*>`, "i"),
  "dsml-invoke": new RegExp(`${DSML_CLOSE_PREFIX}invoke\\s*>`, "i"),
  "xml-function_calls": /<\/function_calls\s*>/i,
  "xml-invoke": /<\/invoke\s*>/i,
};

const INVOKE_RE = new RegExp(
  `(?:${DSML_OPEN_PREFIX}invoke\\s+(?<dsmlAttrs>[^>]*)>(?<dsmlBody>[\\s\\S]*?)${DSML_CLOSE_PREFIX}invoke\\s*>|<invoke\\s+(?<xmlAttrs>[^>]*)>(?<xmlBody>[\\s\\S]*?)</invoke\\s*>)`,
  "gi",
);

const PARAM_RE = new RegExp(
  `(?:${DSML_OPEN_PREFIX}parameter\\s+(?<dsmlAttrs>[^>]*)>(?<dsmlBody>[\\s\\S]*?)${DSML_CLOSE_PREFIX}parameter\\s*>|<parameter\\s+(?<xmlAttrs>[^>]*)>(?<xmlBody>[\\s\\S]*?)</parameter\\s*>)`,
  "gi",
);

function isPipe(ch: string): boolean {
  return ch === "|" || ch === "｜";
}

function isDsmlOpenPrefix(tail: string): boolean {
  if (!tail.startsWith("<")) return false;
  let i = 1;
  const len = tail.length;
  const skipWs = () => { while (i < len && /\s/.test(tail[i]!)) i++; };

  skipWs();
  if (i >= len) return true;
  if (!isPipe(tail[i]!)) return false;
  i++;
  skipWs();
  if (i >= len) return true;
  if (isPipe(tail[i]!)) {
    i++;
    skipWs();
    if (i >= len) return true;
  }

  const marker = "dsml";
  for (let m = 0; m < marker.length; m++) {
    if (i >= len) return true;
    if (tail[i]!.toLowerCase() !== marker[m]) return false;
    i++;
  }

  skipWs();
  if (i >= len) return true;
  if (!isPipe(tail[i]!)) return false;
  i++;
  skipWs();
  if (i >= len) return true;
  if (isPipe(tail[i]!)) {
    i++;
    skipWs();
    if (i >= len) return true;
  }

  const rest = tail.slice(i).toLowerCase();
  for (const tag of ["calls", "function_calls", "invoke"] as const) {
    if (tag.startsWith(rest)) return true;
    if (rest.startsWith(tag)) {
      const after = rest.slice(tag.length);
      if (tag === "invoke") return /^\s[^>]*$/.test(after);
      return /^\s*$/.test(after);
    }
  }
  return false;
}

function couldBeXmlOpenPrefix(tail: string): boolean {
  if (!tail.startsWith("<")) return false;
  const lower = tail.toLowerCase();
  for (const tag of ["<function_calls", "<invoke"] as const) {
    if (tag.startsWith(lower)) return true;
    if (lower.startsWith(tag)) {
      const after = lower.slice(tag.length);
      if (tag === "<invoke") return /^\s[^>]*$/.test(after);
      return /^\s*$/.test(after);
    }
  }
  return isDsmlOpenPrefix(tail);
}

function parseXmlAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of attrText.matchAll(/([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? "";
  }
  return attrs;
}

function decodeXmlParam(raw: string, stringAttr: string | undefined): unknown {
  const flag = stringAttr?.trim().toLowerCase();
  if (flag === "true") return raw;
  const trimmed = raw.trim();
  if (flag === "false") {
    try { return JSON.parse(trimmed); } catch { return raw; }
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return JSON.parse(trimmed); } catch { return trimmed; }
  }
  return trimmed;
}

export class ToolStreamParser {
  private state: "TEXT" | "IN_CALL" | "IN_XML" = "TEXT";
  private buf = "";
  private callBuf = "";
  private xmlBuf = "";
  private xmlCloseRe?: RegExp;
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

    if (this.state === "IN_XML") {
      this.xmlBuf += text;
      return this.consumeXml(out);
    }

    this.buf += text;
    for (;;) {
      const openAt = this.buf.indexOf(this.profile.openTag);
      const xmlMatch = XML_OPEN_TAG_RE.exec(this.buf);
      if (openAt >= 0 && (!xmlMatch || openAt <= xmlMatch.index)) {
        if (openAt > 0) out.push({ content: this.buf.slice(0, openAt) });
        const rest = this.buf.slice(openAt + this.profile.openTag.length);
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
      if (xmlMatch) {
        if (xmlMatch.index > 0) out.push({ content: this.buf.slice(0, xmlMatch.index) });
        const dsmlTag = xmlMatch.groups?.dsmlTag?.toLowerCase();
        const xmlTag = xmlMatch.groups?.xmlTag?.toLowerCase();
        const key = dsmlTag ? `dsml-${dsmlTag}` : `xml-${xmlTag}`;
        this.state = "IN_XML";
        this.xmlCloseRe = XML_CLOSE_RE[key];
        this.xmlBuf = this.buf.slice(xmlMatch.index);
        this.buf = "";
        this.consumeXml(out);
        break;
      }
      if (this.profile.bareJsonFallback && this.buf.trimStart().startsWith("{")) {
        const ready = this.tryBareJson(out);
        if (ready) continue;
      }
      const hold = Math.max(this.holdbackLength(this.buf), this.xmlHoldbackLength(this.buf));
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
    if (this.state === "IN_XML" && this.xmlBuf) {
      this.opts.onInvalid?.("unterminated tool call (missing close tag)", this.xmlBuf);
      this.xmlBuf = "";
      this.xmlCloseRe = undefined;
      this.state = "TEXT";
    }
    if (this.buf) {
      out.push({ content: this.buf });
      this.buf = "";
    }
    return out;
  }

  private consumeXml(out: NormalizedDelta[]): NormalizedDelta[] {
    const closeRe = this.xmlCloseRe;
    const closeMatch = closeRe ? closeRe.exec(this.xmlBuf) : null;
    if (closeMatch) {
      const endAt = closeMatch.index + closeMatch[0].length;
      const block = this.xmlBuf.slice(0, endAt);
      const tail = this.xmlBuf.slice(endAt);
      this.xmlBuf = "";
      this.xmlCloseRe = undefined;
      this.state = "TEXT";
      out.push(...this.finalizeXml(block));
      if (tail) out.push(...this.push(tail));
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

  /** How many trailing characters could still become a DSML/XML tool tag. */
  private xmlHoldbackLength(buf: string): number {
    const lt = buf.lastIndexOf("<");
    if (lt < 0) return 0;
    const tail = buf.slice(lt);
    return couldBeXmlOpenPrefix(tail) ? tail.length : 0;
  }

  private finalizeXml(block: string): NormalizedDelta[] {
    const out: NormalizedDelta[] = [];
    let count = 0;
    for (const inv of block.matchAll(INVOKE_RE)) {
      count++;
      const attrsStr = inv.groups?.dsmlAttrs ?? inv.groups?.xmlAttrs ?? "";
      const body = inv.groups?.dsmlBody ?? inv.groups?.xmlBody ?? "";
      const attrs = parseXmlAttrs(attrsStr);
      const name = attrs.name ?? "";
      const args: Record<string, unknown> = {};
      for (const pm of body.matchAll(PARAM_RE)) {
        const pAttrs = parseXmlAttrs(pm.groups?.dsmlAttrs ?? pm.groups?.xmlAttrs ?? "");
        const pRaw = pm.groups?.dsmlBody ?? pm.groups?.xmlBody ?? "";
        if (pAttrs.name) args[pAttrs.name] = decodeXmlParam(pRaw, pAttrs.string);
      }
      const validated = validateToolCall({ name, arguments: args }, this.opts.knownTools ?? []);
      if (!validated.ok) {
        this.opts.onInvalid?.(validated.error ?? "invalid tool call", inv[0]);
        continue;
      }
      out.push(...this.emitCall(validated.name, validated.arguments, validated.fuzzyName, validated.repaired));
    }
    if (count === 0) {
      this.opts.onInvalid?.("could not parse DSML/XML tool call", block);
    }
    return out;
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
