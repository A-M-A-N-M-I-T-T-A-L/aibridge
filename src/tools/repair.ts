/** JSON repair, schema validation and type coercion (§6.4). */
import { Ajv } from "ajv";
import type { ToolDefinition } from "../core/architecture-types.js";

const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
const compiled = new Map<string, ReturnType<typeof ajv.compile> | null>();

export function stripFences(text: string): string {
  let out = text.trim();
  out = out.replace(/^```(?:json|tool_call|javascript|js)?\s*/i, "");
  out = out.replace(/\s*```$/, "");
  return out.trim();
}

/** Cheap structural repairs for model-generated JSON. */
export function repairJson(input: string): { value: unknown; repaired: boolean } | null {
  const fenced = stripFences(input);
  try { return { value: JSON.parse(fenced), repaired: fenced !== input.trim() }; } catch { /* continue */ }

  let s = fenced;
  // Trailing commas in objects/arrays.
  s = s.replace(/,\s*([}\]])/g, "$1");
  // Single-quoted strings (naive but effective for tool arguments).
  if (/'[^']*'/.test(s) && !/"/.test(s)) s = s.replace(/'/g, '"');
  // Unescaped newlines inside string literals.
  s = s.replace(/"((?:[^"\\]|\\.)*)"/g, (_m, body: string) => `"${body.replace(/\r?\n/g, "\\n")}"`);
  // Truncated closing braces/brackets.
  let opens = 0, closes = 0;
  let inString = false, escaped = false;
  for (const ch of s) {
    if (escaped) { escaped = false; continue; }
    if (ch === "\\" && inString) { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (!inString) { if (ch === "{" || ch === "[") opens++; if (ch === "}" || ch === "]") closes++; }
  }
  if (opens > closes) s += "}".repeat(opens - closes);

  try { return { value: JSON.parse(s), repaired: true }; } catch { return null; }
}

function schemaType(schema: Record<string, unknown>): string | undefined {
  const t = schema.type;
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.find((x) => x !== "null") as string | undefined;
  return undefined;
}

/** Coerce obvious type mismatches ("5" → 5) where the schema is explicit. */
export function coerceToSchema(value: unknown, schema: unknown): { value: unknown; changed: boolean } {
  if (!schema || typeof schema !== "object") return { value, changed: false };
  const s = schema as Record<string, unknown>;
  const type = schemaType(s);
  let changed = false;
  let out = value;

  if (type === "number" || type === "integer") {
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
      const n = Number(value);
      out = type === "integer" ? Math.trunc(n) : n;
      changed = true;
    }
  } else if (type === "boolean") {
    if (value === "true" || value === 1) { out = true; changed = true; }
    else if (value === "false" || value === 0) { out = false; changed = true; }
  } else if (type === "string" && typeof value === "number") {
    out = String(value); changed = true;
  } else if (type === "array" && Array.isArray(s.items) === false && s.items && !Array.isArray(value)) {
    out = [value]; changed = true;
  }

  if (Array.isArray(out) && s.items) {
    if (Array.isArray(s.items)) {
      out = out.map((v, i) => {
        const itemSchema = (s.items as unknown[])[i];
        if (!itemSchema) return v;
        const r = coerceToSchema(v, itemSchema);
        changed ||= r.changed;
        return r.value;
      });
    } else {
      out = out.map((v) => {
        const r = coerceToSchema(v, s.items);
        changed ||= r.changed;
        return r.value;
      });
    }
  }
  if (out && typeof out === "object" && !Array.isArray(out) && s.properties && typeof s.properties === "object") {
    const props = s.properties as Record<string, unknown>;
    const obj = { ...(out as Record<string, unknown>) };
    for (const [k, v] of Object.entries(obj)) {
      if (!props[k]) continue;
      const r = coerceToSchema(v, props[k]);
      changed ||= r.changed;
      obj[k] = r.value;
    }
    out = obj;
  }
  return { value: out, changed };
}

function validatorFor(tool: ToolDefinition) {
  const schema = (tool.parameters ?? { type: "object" }) as object;
  const key = `${tool.name}:${JSON.stringify(schema)}`;
  if (!compiled.has(key)) {
    try {
      if (compiled.size > 512) compiled.clear();
      compiled.set(key, ajv.compile(schema));
    } catch {
      compiled.set(key, null); // invalid schema — skip validation rather than block the call
    }
  }
  return compiled.get(key) ?? undefined;
}

export interface ValidatedCall {
  ok: boolean;
  name: string;
  arguments: string;
  repaired: boolean;
  error?: string;
  fuzzyName?: string;
}

/** Validate one `{name, arguments}` object against the harness tool list. */
export function validateToolCall(
  parsed: unknown,
  tools: ToolDefinition[],
): ValidatedCall {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, name: "", arguments: "{}", repaired: false, error: "tool call is not an object" };
  }
  const obj = parsed as Record<string, unknown>;
  let name = String(obj.name ?? "");
  const fuzzy = fuzzyMatchTool(name, tools);
  let fuzzyName: string | undefined;
  if (!tools.some((t) => t.name === name) && fuzzy) { name = fuzzy; fuzzyName = fuzzy; }
  const tool = tools.find((t) => t.name === name);

  let argsValue: unknown = obj.arguments ?? {};
  if (typeof argsValue === "string") {
    const r = repairJson(argsValue);
    if (r) { argsValue = r.value; } else {
      return { ok: false, name, arguments: "{}", repaired: false, error: `arguments for ${name} is not valid JSON`, fuzzyName };
    }
  }
  const coerced = tool ? coerceToSchema(argsValue, tool.parameters) : { value: argsValue, changed: false };
  let error: string | undefined;
  if (tool) {
    const validate = validatorFor(tool);
    if (validate && !validate(coerced.value)) {
      error = ajv.errorsText(validate.errors, { separator: "; " });
    }
  } else {
    error = `unknown tool '${name}'`;
  }
  return {
    ok: !error,
    name,
    arguments: JSON.stringify(coerced.value ?? {}),
    repaired: coerced.changed || Boolean(fuzzyName),
    error,
    fuzzyName,
  };
}

export function fuzzyMatchTool(name: string, tools: ToolDefinition[]): string | undefined {
  if (!name) return undefined;
  const norm = (s: string) => s.toLowerCase().replace(/[\s._-]+/g, "");
  const target = norm(name);
  return tools.find((t) => norm(t.name) === target)?.name;
}

/** Split a JSON object string into name + arguments after repair (used by the streaming parser). */
export function parseCallObject(text: string): { name: string; arguments: string } | null {
  const r = repairJson(text);
  if (!r || !r.value || typeof r.value !== "object" || Array.isArray(r.value)) return null;
  const obj = r.value as Record<string, unknown>;
  return {
    name: String(obj.name ?? ""),
    arguments: typeof obj.arguments === "string" ? obj.arguments : JSON.stringify(obj.arguments ?? {}),
  };
}
