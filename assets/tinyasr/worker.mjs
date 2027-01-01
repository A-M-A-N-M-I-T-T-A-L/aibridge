// Local TinyASR WebAssembly worker (runs inside Node worker_threads).
// Loads unmodified Apache-2.0 tinyasr-relaxed.wasm / tinyasr.wasm from the same directory.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { gunzipSync } from "node:zlib";

const ERROR_LENGTH = 512;
const port = parentPort;
const data = workerData;
const wasmDir = dirname(fileURLToPath(import.meta.url));

let tinyasr;
let models = 0;

function reply(message) {
  port.postMessage(message);
}

function instantiate() {
  const imports = { env: { now: () => performance.now() / 1e3 } };
  const instantiateBuild = (file) =>
    new WebAssembly.Instance(
      new WebAssembly.Module(readFileSync(join(wasmDir, file))),
      imports,
    ).exports;
  try {
    return instantiateBuild("tinyasr-relaxed.wasm");
  } catch {
    return instantiateBuild("tinyasr.wasm");
  }
}

function copyIn(bytes) {
  const pointer = tinyasr.tinyasr_alloc(bytes.length);
  new Uint8Array(tinyasr.memory.buffer).set(bytes, pointer);
  return pointer;
}

function withString(text, use) {
  const bytes = new TextEncoder().encode(`${text}\0`);
  const pointer = copyIn(bytes);
  try {
    return use(pointer);
  } finally {
    tinyasr.tinyasr_dealloc(pointer, bytes.length);
  }
}

function readString(pointer) {
  const memory = new Uint8Array(tinyasr.memory.buffer);
  let end = pointer;
  while (memory[end]) end++;
  return new TextDecoder().decode(memory.subarray(pointer, end));
}

function withError(call, failure) {
  const error = tinyasr.tinyasr_alloc(ERROR_LENGTH);
  new Uint8Array(tinyasr.memory.buffer).fill(0, error, error + ERROR_LENGTH);
  try {
    const result = call(error);
    if (!result) throw new Error(`${failure}: ${readString(error)}`);
    return result;
  } finally {
    tinyasr.tinyasr_dealloc(error, ERROR_LENGTH);
  }
}

function load() {
  tinyasr = instantiate();
  const model = gunzipSync(readFileSync(data.model));
  const vad = gunzipSync(readFileSync(data.vad));
  const modelPointer = copyIn(model);
  const vadPointer = copyIn(vad);
  try {
    models = withError(
      (error) =>
        tinyasr.tinyasr_load(
          modelPointer,
          model.length,
          vadPointer,
          vad.length,
          error,
          ERROR_LENGTH,
        ),
      "tinyasr could not read the model",
    );
  } finally {
    tinyasr.tinyasr_dealloc(modelPointer, model.length);
    tinyasr.tinyasr_dealloc(vadPointer, vad.length);
  }
  const count = tinyasr.tinyasr_lang_count(models);
  const languages = Array.from({ length: count }, (_, index) =>
    readString(tinyasr.tinyasr_lang(models, index)),
  );
  reply({ type: "ready", info: { languages } });
}

function transcribe(request) {
  const { samples } = request;
  if (!samples || samples.length === 0) return "";
  const file = withString(request.language, (language) =>
    withError(
      (error) =>
        tinyasr.tinyasr_file_new(
          models,
          language,
          request.beam,
          error,
          ERROR_LENGTH,
        ),
      "tinyasr refused the utterance",
    ),
  );
  try {
    if (request.keyterms) {
      withString(request.keyterms, (keyterms) =>
        tinyasr.tinyasr_file_set_context(file, keyterms, 0, 0, 0),
      );
    }
    const bytes = samples.length * Float32Array.BYTES_PER_ELEMENT;
    const audio = tinyasr.tinyasr_alloc(bytes);
    try {
      new Float32Array(tinyasr.memory.buffer, audio, samples.length).set(samples);
      tinyasr.tinyasr_file_push(file, audio, samples.length);
    } finally {
      tinyasr.tinyasr_dealloc(audio, bytes);
    }
    tinyasr.tinyasr_file_finish(file);
    const words = [];
    for (;;) {
      const piece = tinyasr.tinyasr_file_next(file);
      if (!piece) break;
      words.push(...JSON.parse(readString(piece)));
    }
    return words
      .map((word, index) => (index && !word.join ? " " : "") + word.text)
      .join("")
      .trim();
  } finally {
    tinyasr.tinyasr_file_free(file);
  }
}

port.on("message", ({ id, request }) => {
  try {
    reply({ type: "done", id, result: transcribe(request) });
  } catch (error) {
    reply({ type: "failed", id, message: String(error) });
  }
});

try {
  load();
} catch (error) {
  reply({ type: "loadFailed", message: String(error) });
}
