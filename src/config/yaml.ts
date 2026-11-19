/**
 * Tiny YAML subset parser for the bridge config file.
 *
 * Supports what `config.yaml` actually uses: indentation-based nested maps,
 * `- ` sequences, inline arrays/objects, quoted strings (with escapes),
 * numbers, booleans, null and `#` comments. It intentionally does NOT try to
 * be a general YAML implementation — no anchors, block scalars or flow
 * multi-line values. Keeping it dependency-free means the package works
 * offline with no native addons.
 */

function stripComment(line: string): string {
  let quote: string | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === "\\" && quote === '"') { escaped = true; continue; }
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  return line;
}

/** Quote bare keys + single-quoted values so JSON.parse can handle flow collections. */
function jsonish(src: string): string {
  let out = src.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_m, body: string) =>
    JSON.stringify(body.replace(/\\'/g, "'")),
  );
  out = out.replace(/([{,]\s*)([A-Za-z_$][\w$.-]*)(\s*:)/g, '$1"$2"$3');
  out = out.replace(/,\s*([}\]])/g, "$1");
  return out;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "") return "";
  if (s.startsWith('"')) return JSON.parse(s);
  if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith("[") || s.startsWith("{")) {
    try { return JSON.parse(s); } catch { return JSON.parse(jsonish(s)); }
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

interface Frame {
  indent: number;
  value: Record<string, unknown> | unknown[];
}

/** Parse a YAML subset into plain JS. Throws with a line number on malformed input. */
export function parseSimpleYaml(input: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: Frame[] = [{ indent: -1, value: root }];
  const lines = input.split(/\r?\n/);

  for (let li = 0; li < lines.length; li++) {
    const cleaned = stripComment(lines[li]!).replace(/\t/g, "  ");
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const text = cleaned.trim();

    while (stack.length > 1 && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const parent = stack[stack.length - 1]!;

    if (text.startsWith("- ")) {
      if (!Array.isArray(parent.value)) throw new Error(`yaml line ${li + 1}: sequence outside an array`);
      const item = text.slice(2).trim();
      if (item === "") {
        const child: Record<string, unknown> = {};
        parent.value.push(child);
        stack.push({ indent: indent + 2, value: child });
      } else if (/^[\w$.-]+\s*:/.test(item)) {
        const child = parseMapLine(item, li + 1);
        parent.value.push(child);
        stack.push({ indent: indent + 2, value: child });
      } else {
        parent.value.push(parseScalar(item));
      }
      continue;
    }

    if (!Array.isArray(parent.value)) {
      const [key, value] = parseMapLine(text, li + 1);
      const k = Object.keys(key)[0]!;
      const v = key[k];
      if (v !== undefined) {
        parent.value[k] = v;
      } else if (value !== undefined && value !== "") {
        const child: unknown[] = [];
        for (const piece of splitInlineList(value)) child.push(parseScalar(piece));
        parent.value[k] = child;
      } else {
        const child: Record<string, unknown> = {};
        parent.value[k] = child;
        stack.push({ indent, value: child });
      }
    }
  }
  return root;
}

function splitInlineList(value: string): string[] {
  // Only used when a map key has no scalar on the same line; kept for
  // forward-compat with `key:\n  - a` style where the first item is indented.
  return [value];
}

function parseMapLine(text: string, lineNo: number): [Record<string, unknown>, string | undefined] {
  const idx = findColon(text);
  if (idx < 0) throw new Error(`yaml line ${lineNo}: expected "key: value"`);
  const key = text.slice(0, idx).trim().replace(/^["']|["']$/g, "");
  const rest = text.slice(idx + 1).trim();
  if (!key) throw new Error(`yaml line ${lineNo}: empty key`);
  if (rest === "") return [{ [key]: undefined }, undefined];
  return [{ [key]: parseScalar(rest) }, rest];
}

function findColon(text: string): number {
  let quote: string | undefined;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) { if (ch === quote) quote = undefined; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
    else if (ch === ":" && depth === 0) return i;
  }
  return -1;
}

/** Serialize a config object back to the documented YAML subset. */
export function stringifySimpleYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    return value.map((v) => {
      if (typeof v === "object" && v !== null) {
        const nested = stringifySimpleYaml(v, indent + 2).trimStart();
        return `${pad}- ${nested}`;
      }
      return `${pad}- ${formatScalar(v)}`;
    }).join("\n");
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value as Record<string, unknown>).map(([k, v]) => {
      if (v && typeof v === "object") {
        if (Array.isArray(v) && v.every((x) => typeof x !== "object")) {
          return `${pad}${k}: [${v.map(formatScalar).join(", ")}]`;
        }
        return `${pad}${k}:\n${stringifySimpleYaml(v, indent + 2)}`;
      }
      return `${pad}${k}: ${formatScalar(v)}`;
    }).join("\n");
  }
  return pad + formatScalar(value);
}

function formatScalar(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (v === undefined) return "null";
  return String(v);
}
