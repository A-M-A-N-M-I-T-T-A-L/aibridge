import type { DictationAdapter } from "@assistant-ui/react";
import { api } from "./api";

const TARGET_SAMPLE_RATE = 16_000;

function downsampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  if (!Number.isFinite(fromRate) || fromRate <= 0 || fromRate === TARGET_SAMPLE_RATE) {
    return input;
  }
  const ratio = fromRate / TARGET_SAMPLE_RATE;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

function float32ChunksToPcm16Base64(chunks: Float32Array[]): string {
  let total = 0;
  for (const c of chunks) total += c.length;
  const pcm = new Int16Array(total);
  let offset = 0;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      const s = Math.max(-1, Math.min(1, c[i] ?? 0));
      pcm[offset++] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
  }
  const bytes = new Uint8Array(pcm.buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export interface TinyAsrDictationOptions {
  language?: string;
  onError?: (message: string) => void;
  onStatusText?: (text: string | null) => void;
}

/**
 * DictationAdapter backed by the local daemon's TinyASR WebAssembly engine
 * (`POST /api/transcribe`). Works offline across Brave, Chrome, Edge, and Firefox
 * with zero external cloud speech requests.
 */
export class TinyAsrDictationAdapter implements DictationAdapter {
  private readonly language: string;
  private readonly onError?: (message: string) => void;
  private readonly onStatusText?: (text: string | null) => void;
  readonly disableInputDuringDictation = false;

  constructor(options: TinyAsrDictationOptions = {}) {
    const navLang = typeof navigator !== "undefined" && navigator.language ? navigator.language : "en";
    this.language = (options.language ?? navLang).split("-")[0] || "en";
    this.onError = options.onError;
    this.onStatusText = options.onStatusText;
  }

  static isSupported(): boolean {
    if (typeof window === "undefined") return false;
    const hasMic = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    return hasMic && typeof AudioCtx === "function";
  }

  listen(): DictationAdapter.Session {
    const speechStartCallbacks = new Set<() => void>();
    const speechEndCallbacks = new Set<(result: DictationAdapter.Result) => void>();
    const speechCallbacks = new Set<(result: DictationAdapter.Result) => void>();

    const chunks: Float32Array[] = [];
    let audioCtx: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let processor: ScriptProcessorNode | null = null;
    let stream: MediaStream | null = null;
    let sampleRate = TARGET_SAMPLE_RATE;
    let cancelled = false;
    let stopping = false;

    const cleanupAudio = () => {
      try { processor?.disconnect(); } catch { /* ignore */ }
      try { source?.disconnect(); } catch { /* ignore */ }
      if (stream) {
        for (const t of stream.getTracks()) {
          try { t.stop(); } catch { /* ignore */ }
        }
        stream = null;
      }
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
      processor = null;
      source = null;
    };

    const fail = (message: string) => {
      cleanupAudio();
      this.onStatusText?.(null);
      this.onError?.(message);
      session.status = { type: "ended", reason: "error", error: { message } };
      for (const cb of speechEndCallbacks) cb({ transcript: "", isFinal: true });
    };

    const session: DictationAdapter.Session = {
      status: { type: "starting" },
      stop: async () => {
        if (session.status.type === "ended" || stopping) return;
        stopping = true;
        cleanupAudio();
        if (cancelled) return;
        if (chunks.length === 0) {
          this.onStatusText?.(null);
          session.status = { type: "ended", reason: "stopped" };
          for (const cb of speechEndCallbacks) cb({ transcript: "", isFinal: true });
          return;
        }
        this.onStatusText?.("Transcribing locally with TinyASR…");
        try {
          const downsampled = chunks.map((c) => downsampleTo16k(c, sampleRate));
          const audioBase64 = float32ChunksToPcm16Base64(downsampled);
          const res = await api.transcribe(audioBase64, TARGET_SAMPLE_RATE, this.language);
          const text = (res.text ?? "").trim();
          this.onStatusText?.(null);
          if (text) {
            for (const cb of speechCallbacks) cb({ transcript: text, isFinal: true });
          } else {
            this.onError?.("No speech detected. Try speaking closer to the microphone.");
          }
          session.status = { type: "ended", reason: "stopped" };
          for (const cb of speechEndCallbacks) cb({ transcript: text, isFinal: true });
        } catch (err) {
          fail(`Voice transcription failed: ${(err as Error).message}`);
        }
      },
      cancel: () => {
        cancelled = true;
        cleanupAudio();
        this.onStatusText?.(null);
        if (session.status.type !== "ended") {
          session.status = { type: "ended", reason: "cancelled" };
        }
      },
      onSpeechStart: (cb) => {
        speechStartCallbacks.add(cb);
        return () => { speechStartCallbacks.delete(cb); };
      },
      onSpeechEnd: (cb) => {
        speechEndCallbacks.add(cb);
        return () => { speechEndCallbacks.delete(cb); };
      },
      onSpeech: (cb) => {
        speechCallbacks.add(cb);
        return () => { speechCallbacks.delete(cb); };
      },
    };

    void (async () => {
      try {
        // Check model cache state up front so first-run users get clear feedback.
        let statusHint = "Listening… click Stop to transcribe locally";
        try {
          const st = await api.asrStatus(this.language);
          if (!st.available) {
            fail("TinyASR WASM assets are missing on the daemon.");
            return;
          }
          if (!st.downloaded) {
            statusHint = "Listening… (first run downloads ~32 MB TinyASR model on stop)";
          }
        } catch {
          /* continue to capture; transcribe call will report any daemon error */
        }

        const mic = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (cancelled || stopping) {
          for (const t of mic.getTracks()) t.stop();
          return;
        }
        stream = mic;
        const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        audioCtx = new AudioCtx();
        sampleRate = audioCtx.sampleRate;
        source = audioCtx.createMediaStreamSource(mic);
        processor = audioCtx.createScriptProcessor(4096, 1, 1);
        processor.onaudioprocess = (ev) => {
          if (cancelled || stopping) return;
          const ch = ev.inputBuffer.getChannelData(0);
          chunks.push(new Float32Array(ch));
        };
        source.connect(processor);
        processor.connect(audioCtx.destination);
        session.status = { type: "running" };
        this.onStatusText?.(statusHint);
        for (const cb of speechStartCallbacks) cb();
      } catch (err) {
        const msg =
          err instanceof Error && err.name === "NotAllowedError"
            ? "Microphone permission denied. Allow mic access and try again."
            : `Microphone error: ${(err as Error).message}`;
        fail(msg);
      }
    })();

    return session;
  }
}
