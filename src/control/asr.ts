/**
 * Local on-device speech-to-text powered by TinyASR (WebAssembly + Node worker_threads).
 * Zero cloud speech endpoints: audio stays on 127.0.0.1. Model weights (~30 MB INT4 +
 * ~2 MB Silero VAD) are downloaded lazily on first use into ~/.aibridge/models/tinyasr.
 */
import fsSync from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { sessionHome } from "../core/config.js";

const HF_REPO = "TelegramMessenger/TinyASR";
const HF_REVISION = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239";
const HF_BASE_URL = `https://huggingface.co/${HF_REPO}/resolve/${HF_REVISION}/models`;
const VAD_FILE = "silero_vad.onnx.gz";
const TARGET_SAMPLE_RATE = 16_000;
const MAX_AUDIO_BASE64_BYTES = 10 * 1024 * 1024;
const DEFAULT_LANGUAGE = "en";
const DEFAULT_BEAM = 4;

export const TINYASR_MODELS: Record<string, readonly string[]> = {
  "en-ru-uk": ["en", "ru", "uk"],
  "en-es-it-pt": ["es", "it", "pt"],
  "fr-de": ["fr", "de"],
  "nl-sv-no-da-is-af": ["nl", "sv", "no-Bokmål", "no-Nynorsk", "da", "is", "af"],
  "pl-cs-sk": ["pl", "cs", "sk"],
  "bg-sr-hr-bs-sl-mk": ["bg", "sr", "sr_latn", "hr", "bs", "sl", "mk"],
  "hu-fi-et": ["hu", "fi", "et"],
  "ro-sq": ["ro", "sq"],
  "lt-lv": ["lt", "lv"],
  el: ["el"],
  be: ["be"],
  "tr-az": ["tr", "az"],
  ar: ["ar", "ar-EG", "ar-Levantine", "ar-Gulf", "ar-IQ", "ar-MA", "ar-DZ", "ar-TN", "ar-LY", "ar-SD", "ar-YE", "ar-MR"],
  he: ["he"],
  fa: ["fa"],
  "hi-mr-ur": ["hi", "hi-Deva", "mr", "mr-Deva", "ur"],
  bn: ["bn"],
  "gu-bn-pa-si-or-as": ["gu", "bn", "pa", "si", "or", "as"],
  "ta-te-kn-ml": ["ta", "te", "kn", "ml"],
  zh: ["zh-Hans", "zh-Hant"],
  yue: ["yue"],
  ja: ["ja", "ja-Hira", "ja-Kana"],
  ko: ["ko"],
  vi: ["vi"],
  "th-lo": ["th", "lo"],
  "id-ms": ["id", "ms"],
  my: ["my"],
  "en-km": ["km"],
};

const LANG_ALIASES: Record<string, string> = {
  nb: "no-bokmål",
  nn: "no-nynorsk",
  "zh-cn": "zh-hans",
  "zh-sg": "zh-hans",
  "zh-tw": "zh-hant",
  "zh-hk": "zh-hant",
  "zh-mo": "zh-hant",
};

function normalizeLang(code: string): string {
  const norm = code.trim().toLowerCase().replace(/_/g, "-");
  return LANG_ALIASES[norm] ?? norm;
}

export function resolveTinyAsrLanguage(language: string, modelLanguages: readonly string[]): string | undefined {
  const wanted = normalizeLang(language);
  if (!wanted) return undefined;
  const base = wanted.split("-")[0];
  return (
    modelLanguages.find((c) => normalizeLang(c) === wanted) ??
    modelLanguages.find((c) => normalizeLang(c).split("-")[0] === base)
  );
}

export function resolveTinyAsrModel(language = DEFAULT_LANGUAGE): { model: string; language: string } {
  const entries = Object.entries(TINYASR_MODELS);
  for (const [model, langs] of entries) {
    const matched = resolveTinyAsrLanguage(language, langs);
    if (matched) return { model, language: matched };
  }
  return { model: "en-ru-uk", language: "en" };
}

export function tinyAsrCacheDir(): string {
  return path.join(sessionHome(), "models", "tinyasr");
}

export function resolveTinyAsrWasmCandidates(): string[] {
  const candidates: string[] = [];
  if (process.env["TINYASR_WASM_DIR"]?.trim()) {
    candidates.push(process.env["TINYASR_WASM_DIR"].trim());
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(here, "..", "assets", "tinyasr"),
      path.resolve(here, "..", "..", "assets", "tinyasr"),
      path.resolve(here, "..", "..", "..", "assets", "tinyasr"),
    );
  } catch {
    /* ignore */
  }
  candidates.push(path.join(process.cwd(), "assets", "tinyasr"));
  return [...new Set(candidates)];
}

export function findTinyAsrWasmDir(): string | undefined {
  for (const dir of resolveTinyAsrWasmCandidates()) {
    if (
      fsSync.existsSync(path.join(dir, "tinyasr.wasm")) &&
      fsSync.existsSync(path.join(dir, "worker.mjs"))
    ) {
      return dir;
    }
  }
  return undefined;
}

export function pcm16Base64ToFloat32(base64: string): Float32Array {
  const clean = base64.trim().replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, "");
  if (!clean) throw new Error("audioBase64 is empty");
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error("invalid base64 audio payload");
  }
  const buf = Buffer.from(clean, "base64");
  if (buf.length > MAX_AUDIO_BASE64_BYTES) {
    throw new Error("audio payload exceeds 10 MB limit");
  }
  if (buf.length < 2 || buf.length % 2 !== 0) {
    throw new Error("PCM16 audio must contain an even number of bytes");
  }
  const samples = buf.length / 2;
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = buf.readInt16LE(i * 2) / 32768;
  }
  return out;
}

export function downsampleTo16k(samples: Float32Array, fromRate: number): Float32Array {
  if (!Number.isFinite(fromRate) || fromRate <= 0 || fromRate === TARGET_SAMPLE_RATE || samples.length === 0) {
    return samples;
  }
  const ratio = fromRate / TARGET_SAMPLE_RATE;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = samples[idx] ?? 0;
    const b = samples[Math.min(idx + 1, samples.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

interface WorkerResponse {
  type: "ready" | "done" | "failed" | "loadFailed";
  id?: number;
  info?: { languages: string[] };
  result?: string;
  message?: string;
}

export interface AsrStatus {
  engine: "tinyasr";
  available: boolean;
  downloaded: boolean;
  model: string;
  language: string;
  cacheDir: string;
  downloading: boolean;
  error?: string;
}

export class TinyAsrService {
  private readonly workers = new Map<string, Promise<WorkerHandle>>();
  private readonly downloads = new Map<string, Promise<string>>();
  private lastError: string | undefined;
  private activeDownloads = 0;

  status(language = DEFAULT_LANGUAGE): AsrStatus {
    const { model, language: resolvedLang } = resolveTinyAsrModel(language);
    const cacheDir = tinyAsrCacheDir();
    const modelPath = path.join(cacheDir, `${model}.tzf.gz`);
    const vadPath = path.join(cacheDir, VAD_FILE);
    const downloaded = fsSync.existsSync(modelPath) && fsSync.existsSync(vadPath);
    return {
      engine: "tinyasr",
      available: Boolean(findTinyAsrWasmDir()),
      downloaded,
      model,
      language: resolvedLang,
      cacheDir,
      downloading: this.activeDownloads > 0,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  private async ensureFile(filename: string): Promise<string> {
    const cacheDir = tinyAsrCacheDir();
    const dest = path.join(cacheDir, filename);
    if (fsSync.existsSync(dest)) return dest;

    const existing = this.downloads.get(dest);
    if (existing) return existing;

    const promise = (async () => {
      this.activeDownloads++;
      try {
        await fsp.mkdir(cacheDir, { recursive: true });
        const url = `${HF_BASE_URL}/${filename}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
        if (!res.ok) {
          throw new Error(`Failed to download TinyASR asset ${filename} (HTTP ${res.status})`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
        await fsp.writeFile(tmp, buf);
        await fsp.rename(tmp, dest);
        return dest;
      } finally {
        this.activeDownloads--;
        this.downloads.delete(dest);
      }
    })();

    this.downloads.set(dest, promise);
    return promise;
  }

  private getWorker(model: string): Promise<WorkerHandle> {
    const cached = this.workers.get(model);
    if (cached) return cached;

    const wasmDir = findTinyAsrWasmDir();
    if (!wasmDir) {
      return Promise.reject(new Error("TinyASR WASM assets not found under assets/tinyasr"));
    }

    const handlePromise = (async (): Promise<WorkerHandle> => {
      const [modelPath, vadPath] = await Promise.all([
        this.ensureFile(`${model}.tzf.gz`),
        this.ensureFile(VAD_FILE),
      ]);
      const worker = new Worker(path.join(wasmDir, "worker.mjs"), {
        workerData: { model: modelPath, vad: vadPath },
      });
      const pending = new Map<number, { resolve: (v: string) => void; reject: (e: Error) => void }>();
      let nextId = 1;
      let languages: string[] = [];

      await new Promise<void>((resolve, reject) => {
        const onMsg = (msg: WorkerResponse) => {
          if (msg.type === "ready") {
            languages = msg.info?.languages ?? [];
            worker.off("message", onMsg);
            resolve();
          } else if (msg.type === "loadFailed") {
            worker.off("message", onMsg);
            reject(new Error(msg.message ?? "TinyASR worker failed to initialize"));
          }
        };
        worker.on("message", onMsg);
        worker.once("error", reject);
      });

      worker.on("message", (msg: WorkerResponse) => {
        if (msg.id === undefined) return;
        const job = pending.get(msg.id);
        if (!job) return;
        pending.delete(msg.id);
        if (msg.type === "done") job.resolve(msg.result ?? "");
        else job.reject(new Error(msg.message ?? "TinyASR transcription failed"));
      });

      worker.on("exit", () => {
        this.workers.delete(model);
        for (const [, job] of pending) {
          job.reject(new Error("TinyASR worker exited unexpectedly"));
        }
        pending.clear();
      });

      return {
        languages,
        transcribe(samples: Float32Array, language: string, beam: number, keyterms?: string) {
          return new Promise<string>((resolve, reject) => {
            const id = nextId++;
            pending.set(id, { resolve, reject });
            worker.postMessage(
              { id, request: { samples, language, beam, keyterms } },
              [samples.buffer as ArrayBuffer],
            );
          });
        },
        close() {
          return worker.terminate();
        },
      };
    })();

    handlePromise.catch((err) => {
      this.lastError = (err as Error).message;
      this.workers.delete(model);
    });
    this.workers.set(model, handlePromise);
    return handlePromise;
  }

  async transcribe(input: {
    audioBase64: string;
    sampleRate?: number;
    language?: string;
    beam?: number;
    keyterms?: string[];
  }): Promise<{ ok: true; text: string; elapsedMs: number; model: string; language: string }> {
    const started = Date.now();
    const raw = pcm16Base64ToFloat32(input.audioBase64);
    const samples = downsampleTo16k(raw, input.sampleRate ?? TARGET_SAMPLE_RATE);
    if (samples.length === 0) {
      throw new Error("empty audio recording");
    }
    const { model, language } = resolveTinyAsrModel(input.language ?? DEFAULT_LANGUAGE);
    const beam =
      typeof input.beam === "number" && Number.isInteger(input.beam) && input.beam >= 1 && input.beam <= 8
        ? input.beam
        : DEFAULT_BEAM;

    try {
      const worker = await this.getWorker(model);
      const effectiveLang = resolveTinyAsrLanguage(language, worker.languages) ?? worker.languages[0] ?? language;
      const keyterms = input.keyterms?.filter(Boolean).join(", ") || undefined;
      const text = await worker.transcribe(samples, effectiveLang, beam, keyterms);
      this.lastError = undefined;
      return {
        ok: true,
        text,
        elapsedMs: Math.max(0, Date.now() - started),
        model,
        language: effectiveLang,
      };
    } catch (err) {
      this.lastError = (err as Error).message;
      throw err;
    }
  }

  async close(): Promise<void> {
    const active = [...this.workers.values()];
    this.workers.clear();
    await Promise.allSettled(
      active.map(async (p) => {
        try {
          const w = await p;
          await w.close();
        } catch {
          /* ignore */
        }
      }),
    );
  }
}

interface WorkerHandle {
  languages: string[];
  transcribe(samples: Float32Array, language: string, beam: number, keyterms?: string): Promise<string>;
  close(): Promise<number>;
}
