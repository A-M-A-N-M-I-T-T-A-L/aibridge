import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadPowWasmBytes, solvePow, powHeader, type PowChallenge } from "../src/providers/deepseek/pow.js";

const CH: PowChallenge = {
  algorithm: "DeepSeekHashV1",
  challenge: "b0000b22959bad0cc1ecbbfa07f97191b20332fa10d7341ff9c7ba6e7ed927f1",
  salt: "dde3ed472be5a2494ee0",
  signature: "test",
  difficulty: 144_000, // real-world scale (Fly143 pow_native.py example); solves in ~35ms
  expire_at: 1_777_057_596_443,
};

describe("deepseek pow", () => {
  it("loads the wasm bytes (asset or CDN fallback)", async () => {
    const bytes = await loadPowWasmBytes();
    expect(bytes.length).toBeGreaterThan(20_000);
  });

  it("solves a real-shaped challenge and builds the header payload", async () => {
    const bytes = await loadPowWasmBytes(path.join(process.cwd(), "assets", "deepseek-pow.wasm"));
    const answer = await solvePow(CH, bytes);
    expect(Number.isFinite(answer)).toBe(true);
    expect(answer).toBeGreaterThan(0);
    expect(answer).toBeLessThan(1_000_000); // nonce range sanity

    const header = powHeader(CH, answer);
    const decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    expect(decoded.algorithm).toBe("DeepSeekHashV1");
    expect(decoded.answer).toBe(answer);
    expect(decoded.target_path).toBe("/api/v0/chat/completion");
    expect(decoded.challenge).toBe(CH.challenge);
  });
});
