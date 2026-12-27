/** Shared TUI palette — mirrors the website design tokens. */
export const TUI = {
  ink: "#E9E9F2",
  dim: "#8F8FA3",
  paper: "#101014",
  panel: "#17171D",
  hairline: "#26262E",
  amber: "#F4C03E",
  violet: "#7C78F2",
  ok: "#7FD4B0",
  bad: "#E5484D",
} as const;

/** Per-provider brand color + 2-char monogram (matches website/public/logos). */
export const BRAND: Record<string, { color: string; glyph: string }> = {
  qwen: { color: "#615CED", glyph: "Qw" },
  zai: { color: "#3A4150", glyph: "Za" },
  deepseek: { color: "#4D6BFE", glyph: "DS" },
  mimo: { color: "#FF6900", glyph: "Mi" },
  longcat: { color: "#00C2A8", glyph: "LC" },
  kimi: { color: "#2A2A30", glyph: "Ki" },
  meta: { color: "#0081FB", glyph: "Me" },
  grok: { color: "#33333B", glyph: "Gk" },
  gemini: { color: "#4796E3", glyph: "Ge" },
  copilot: { color: "#3B4252", glyph: "Co" },
  chatgpt: { color: "#10A37F", glyph: "GP" },
  tencent: { color: "#0052D9", glyph: "Tc" },
  claude: { color: "#D97757", glyph: "Cl" },
  mistral: { color: "#FF7000", glyph: "Ms" },
  perplexity: { color: "#20B8CD", glyph: "Pp" },
};

export function brandFor(id: string): { color: string; glyph: string } {
  return BRAND[id] ?? { color: TUI.dim, glyph: id.slice(0, 2) };
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinnerFrame(tick: number): string {
  return FRAMES[tick % FRAMES.length];
}

/** Word-wrap text to a width (LF-aware). Good enough for terminal slicing. */
export function wrapText(s: string, width: number): string[] {
  const w = Math.max(16, width);
  const out: string[] = [];
  for (const raw of s.split("\n")) {
    if (!raw) {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of raw.split(" ")) {
      const next = line ? line + " " + word : word;
      if (next.length <= w) {
        line = next;
        continue;
      }
      if (line) out.push(line);
      if (word.length <= w) {
        line = word;
      } else {
        let rest = word;
        while (rest.length > w) {
          out.push(rest.slice(0, w));
          rest = rest.slice(w);
        }
        line = rest;
      }
    }
    out.push(line);
  }
  return out;
}
