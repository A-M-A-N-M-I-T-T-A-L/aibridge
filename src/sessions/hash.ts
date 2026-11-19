/** Canonicalization + cumulative hashing for session prefix matching (§7.1). */
import { createHash } from "node:crypto";

export function compileIgnore(patterns: string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const p of patterns) {
    try { out.push(new RegExp(p, "g")); } catch { /* skip invalid patterns */ }
  }
  return out;
}

/**
 * Normalize cosmetic drift before hashing. Whitespace is collapsed, line endings
 * unified, and harness-injected volatile content (timestamps, cwd banners) is
 * stripped by the configurable ignore list.
 */
export function canonicalize(text: string, ignore: RegExp[] = []): string {
  let s = String(text ?? "").replace(/\r\n?/g, "\n");
  for (const re of ignore) s = s.replace(re, "");
  s = s
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s;
}

export const GENESIS_HASH = "0".repeat(64);

export function contentHash(text: string, ignore: RegExp[] = []): string {
  return createHash("sha256").update(canonicalize(text, ignore)).digest("hex");
}

export function cumulativeHash(previous: string, text: string, ignore: RegExp[] = []): string {
  return createHash("sha256").update(`${previous}\u0000${canonicalize(text, ignore)}`).digest("hex");
}

/** Build the full cumulative hash chain for a list of messages. */
export function hashChain(messages: Array<{ role: string; content: string }>, ignore: RegExp[] = []): string[] {
  const out: string[] = [];
  let prev = GENESIS_HASH;
  for (const m of messages) {
    prev = cumulativeHash(prev, `${m.role}\u0000${m.content}`, ignore);
    out.push(prev);
  }
  return out;
}

/** Longest common prefix length of two hash chains. */
export function commonPrefixLength(a: string[], b: string[]): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/** Rough token estimate (4 chars ≈ 1 token) used for the size guard. */
export function estimateTokens(text: string): number {
  return estimateTokensFromChars(text.length);
}

export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(chars / 4);
}
