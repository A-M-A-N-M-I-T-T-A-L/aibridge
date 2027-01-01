import { describe, expect, it, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  TinyAsrService,
  downsampleTo16k,
  findTinyAsrWasmDir,
  pcm16Base64ToFloat32,
  resolveTinyAsrLanguage,
  resolveTinyAsrModel,
} from "../src/control/asr.js";
import { createDaemon } from "../src/daemon/index.js";

describe("TinyASR local speech-to-text", () => {
  let tmp: string;
  let daemon: Awaited<ReturnType<typeof createDaemon>>;
  let token: string;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-asr-"));
    process.env.AIBRIDGE_HOME = tmp;
    daemon = await createDaemon({ host: "127.0.0.1", port: 0, workspaceRoot: tmp, enableUi: false });
    token = daemon.context.sessionToken;
  });

  afterAll(async () => {
    await daemon.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("ships vendored TinyASR WASM and worker assets", () => {
    const dir = findTinyAsrWasmDir();
    expect(dir).toBeTruthy();
    expect(fs.existsSync(path.join(dir!, "tinyasr.wasm"))).toBe(true);
    expect(fs.existsSync(path.join(dir!, "tinyasr-relaxed.wasm"))).toBe(true);
    expect(fs.existsSync(path.join(dir!, "worker.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(dir!, "LICENSE"))).toBe(true);
  });

  it("resolves language codes and model packs", () => {
    expect(resolveTinyAsrModel("en")).toEqual({ model: "en-ru-uk", language: "en" });
    expect(resolveTinyAsrModel("en-US")).toEqual({ model: "en-ru-uk", language: "en" });
    expect(resolveTinyAsrModel("fr-CA")).toEqual({ model: "fr-de", language: "fr" });
    expect(resolveTinyAsrModel("hi-IN")).toEqual({ model: "hi-mr-ur", language: "hi" });
    expect(resolveTinyAsrModel("zh-CN")).toEqual({ model: "zh", language: "zh-Hans" });
    expect(resolveTinyAsrLanguage("pt-BR", ["es", "it", "pt"])).toBe("pt");
    expect(resolveTinyAsrModel("unknown-lang")).toEqual({ model: "en-ru-uk", language: "en" });
  });

  it("decodes PCM16 base64 and resamples to 16 kHz", () => {
    const pcm = Buffer.alloc(6);
    pcm.writeInt16LE(0, 0);
    pcm.writeInt16LE(16384, 2);
    pcm.writeInt16LE(-32768, 4);
    const decoded = pcm16Base64ToFloat32(pcm.toString("base64"));
    expect(decoded.length).toBe(3);
    expect(decoded[0]).toBeCloseTo(0, 4);
    expect(decoded[1]).toBeCloseTo(0.5, 4);
    expect(decoded[2]).toBeCloseTo(-1, 4);

    const ds = downsampleTo16k(new Float32Array(48_000).fill(0.25), 48_000);
    expect(ds.length).toBe(16_000);
    expect(ds[0]).toBeCloseTo(0.25, 4);

    expect(() => pcm16Base64ToFloat32("")).toThrow(/empty/i);
    expect(() => pcm16Base64ToFloat32("not!valid")).toThrow(/invalid base64/i);
    expect(() => pcm16Base64ToFloat32(Buffer.from([1]).toString("base64"))).toThrow(/even/i);
  });

  it("reports status and protects /api/transcribe", async () => {
    const svc = new TinyAsrService();
    const st = svc.status("en-US");
    expect(st.engine).toBe("tinyasr");
    expect(st.available).toBe(true);
    expect(st.model).toBe("en-ru-uk");
    expect(st.language).toBe("en");
    await svc.close();

    const unauth = await daemon.fastify.inject({ method: "GET", url: "/api/asr/status" });
    expect(unauth.statusCode).toBe(401);

    const okStatus = await daemon.fastify.inject({
      method: "GET",
      url: "/api/asr/status?language=en",
      headers: { "x-aibridge-token": token },
    });
    expect(okStatus.statusCode).toBe(200);
    expect(okStatus.json().engine).toBe("tinyasr");
    expect(okStatus.json().available).toBe(true);

    const badAudio = await daemon.fastify.inject({
      method: "POST",
      url: "/api/transcribe",
      headers: { "x-aibridge-token": token },
      payload: { audioBase64: "not!valid" },
    });
    expect(badAudio.statusCode).toBe(400);

    const missing = await daemon.fastify.inject({
      method: "POST",
      url: "/api/transcribe",
      headers: { "x-aibridge-token": token },
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
  });
});
