/**
 * DeepSeek PoW solver — verified in research/providers/deepseek.md §2.4.
 *
 * The challenge (`DeepSeekHashV1`) is solved by the site's own wasm engine
 * (sha3 wasm, 26,612 bytes, byte-identical across 2025→2026). Node recipe:
 *   instance = WebAssembly.instantiate(bytes, { wbg: {} })
 *   dedicated exports: __wbindgen_export_0 (alloc), wasm_solve(sp, ...).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sleep } from "../../core/config.js";

export interface PowChallenge {
  algorithm: string; // "DeepSeekHashV1"
  challenge: string; // 40-char hex
  salt: string;
  signature: string;
  difficulty: number;
  expire_at: number; // unix seconds
}

export const DEFAULT_WASM_URL =
  "https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm";
export const EXPECTED_WASM_SIZE = 26_612;

type WasmExports = {
  __wbindgen_export_0: (len: number, align: number) => number;
  __wbindgen_add_to_stack_pointer: (delta: number) => number;
  wasm_solve: (
    sp: number,
    cP: number,
    cLen: number,
    pP: number,
    pLen: number,
    difficulty: number,
  ) => void;
  memory: { buffer: ArrayBufferLike };
};

let compiled: WebAssembly.Module | null = null;

/** Resolve the wasm bytes: env override → local repo asset → session cache → CDN download. */
export async function loadPowWasmBytes(wasmUrl?: string): Promise<Uint8Array> {
  const candidates: string[] = [];
  if (process.env["DEEPSEEK_WASM_PATH"]) candidates.unshift(process.env["DEEPSEEK_WASM_PATH"]);
  // repo asset (dev checkout / files install)
  candidates.push(path.join(process.cwd(), "assets", "deepseek-pow.wasm"));
  // cached download
  const cacheDir = process.env["WEBSESSION_HOME"]
    ? path.resolve(process.env["WEBSESSION_HOME"])
    : path.join(os.homedir(), ".websession");
  const cacheFile = path.join(cacheDir, "cache", "deepseek-pow.wasm");
  candidates.push(cacheFile);

  for (const p of candidates) {
    try {
      const stat = await fs.stat(p);
      if (stat.isFile()) {
        const bytes = new Uint8Array(await fs.readFile(p));
        if (bytes.length > 1000) return bytes;
      }
    } catch {
      /* next */
    }
  }

  for (const url of [wasmUrl, DEFAULT_WASM_URL]) {
    if (!url) continue;
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!resp.ok) continue;
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.length > 1000) {
        try {
          await fs.mkdir(path.dirname(cacheFile), { recursive: true });
          await fs.writeFile(cacheFile, bytes.subarray(0, bytes.length) as Uint8Array);
        } catch {
          /* cache write is best-effort */
        }
        return bytes;
      }
    } catch {
      /* try next */
    }
  }
  throw new Error(
    `deepseek: could not load the PoW wasm module (${EXPECTED_WASM_SIZE} B). ` +
    `Provide DEEPSEEK_WASM_PATH or allow a download of ${DEFAULT_WASM_URL}`,
  );
}

/** Solve a challenge; returns the integer answer. */
export async function solvePow(challenge: PowChallenge, wasmBytes?: Uint8Array): Promise<number> {
  if ((challenge.algorithm ?? "DeepSeekHashV1") !== "DeepSeekHashV1") {
    throw new Error(`deepseek: unknown PoW algorithm ${challenge.algorithm}`);
  }
  const bytes = wasmBytes ?? (await loadPowWasmBytes());
  if (!compiled) compiled = await WebAssembly.compile(bytes as unknown as BufferSource);
  const instance = await WebAssembly.instantiate(compiled, { wbg: {} });
  const e = instance.exports as unknown as WasmExports;

  const prefix = `${challenge.salt}_${challenge.expire_at}_`;
  const enc = new TextEncoder();
  const cBytes = enc.encode(challenge.challenge);
  const pBytes = enc.encode(prefix);

  const cP = e.__wbindgen_export_0(cBytes.length, 1) >>> 0;
  const pP = e.__wbindgen_export_0(pBytes.length, 1) >>> 0;
  new Uint8Array(e.memory.buffer, cP, cBytes.length).set(cBytes);
  new Uint8Array(e.memory.buffer, pP, pBytes.length).set(pBytes);

  const sp = e.__wbindgen_add_to_stack_pointer(-16);
  e.wasm_solve(sp, cP, cBytes.length, pP, pBytes.length, challenge.difficulty);
  const dv = new DataView(e.memory.buffer);
  const code = dv.getInt32(sp, true);
  const answer = dv.getFloat64(sp + 8, true);
  e.__wbindgen_add_to_stack_pointer(16);
  if (code === 0 || !Number.isFinite(answer) || answer <= 0) {
    throw new Error("deepseek: PoW solve failed (wasm returned failure)");
  }
  return Math.floor(answer);
}

/** Build the base64 `X-DS-PoW-Response` header value. */
export function powHeader(challenge: PowChallenge, answer: number): string {
  const payload = {
    algorithm: challenge.algorithm ?? "DeepSeekHashV1",
    challenge: challenge.challenge,
    salt: challenge.salt,
    answer,
    signature: challenge.signature,
    target_path: "/api/v0/chat/completion",
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

/** Convenience: challenge → header value (loads/solves wasm). */
export async function solveToHeader(
  challenge: PowChallenge,
  opts: { wasmBytes?: Uint8Array; maxWaitMs?: number } = {},
): Promise<string> {
  const deadline = Date.now() + (opts.maxWaitMs ?? 30_000);
  for (;;) {
    const answer = await solvePow(challenge, opts.wasmBytes);
    if (answer > 0) return powHeader(challenge, answer);
    if (Date.now() > deadline) throw new Error("deepseek: PoW deadline exceeded");
    await sleep(200);
  }
}

export { sleep };
