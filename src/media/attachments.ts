/**
 * Attachment service (§8.1): extracts image/file parts from OpenAI messages,
 * validates and caches uploads, and applies a fallback policy for unsupported
 * modalities. Generated files are materialized into the local blob store.
 */
import type {
  ChatRequest,
  ContentPart,
  InternalMessage,
  FileInput,
  UploadedRef,
  GeneratedFileRef,
  ProviderCapabilities,
} from "../core/architecture-types.js";
import type { AttachmentService, PreparedMedia } from "../core/service-interfaces.js";
import { BridgeError } from "../observability/errors.js";
import { storeBlob, downloadRemote, sha256, toFileMeta } from "./blob-store.js";

export interface AttachmentOptions {
  capabilities?: Partial<ProviderCapabilities>;
  maxFileBytes?: number;
  allowedMime?: string[];
  maxPromptChars?: number;
  onUnsupported?: (kind: "images" | "files") => "reject" | "reroute" | "ignore";
  upload?: (file: FileInput) => Promise<UploadedRef>;
  headers?: Record<string, string>;
}

const DEFAULT_MIME = ["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf", "text/plain"];

function decodeDataUri(url: string): { mime: string; bytes: Uint8Array; name: string } {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (!m) throw new Error("not a data URI");
  const mime = m[1] || "application/octet-stream";
  const bytes = m[2]
    ? Uint8Array.from(Buffer.from(m[3]!, "base64"))
    : new TextEncoder().encode(decodeURIComponent(m[3]!));
  const ext = mime.split("/")[1]?.split("+")[0] ?? "bin";
  return { mime, bytes, name: `attachment.${ext}` };
}

async function fetchBytes(url: string, headers?: Record<string, string>): Promise<{ mime: string; bytes: Uint8Array; name: string }> {
  const resp = await fetch(url, { headers: headers ?? {}, signal: AbortSignal.timeout(20_000) });
  if (!resp.ok) throw new Error(`attachment fetch failed: HTTP ${resp.status}`);
  const mime = resp.headers.get("content-type")?.split(";")[0] ?? "application/octet-stream";
  let name = new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "attachment";
  try { name = decodeURIComponent(name); } catch { /* keep */ }
  return { mime, bytes: new Uint8Array(await resp.arrayBuffer()), name };
}

export class AttachmentServiceImpl implements AttachmentService {
  private readonly opts: AttachmentOptions;

  constructor(opts: AttachmentOptions = {}) {
    this.opts = opts;
  }

  async prepare(request: ChatRequest): Promise<PreparedMedia> {
    const uploads: UploadedRef[] = [];
    const cache = new Map<string, UploadedRef>();
    const messages: InternalMessage[] = [];

    for (const msg of request.messages) {
      const parts = msg.parts ? [...msg.parts] : undefined;
      if (!parts?.length) { messages.push(msg); continue; }
      const rebuilt: ContentPart[] = [];
      const textSegments: string[] = [];

      for (const part of parts) {
        if (part.type === "text" || part.type === "input_text") {
          const text = part.text ?? "";
          if (this.opts.maxPromptChars && text.length > this.opts.maxPromptChars) {
            // Oversize pasted text → virtual file upload (§8.1).
            const file: FileInput = {
              name: "pasted-text.txt", mime: "text/plain", bytes: new TextEncoder().encode(text),
            };
            const ref = await this.upload(file, cache, uploads);
            const marker = `[attached file: ${ref.name} (${ref.id})]`;
            rebuilt.push({ type: "text", text: marker });
            textSegments.push(marker);
          } else {
            rebuilt.push(part);
            textSegments.push(text);
          }
          continue;
        }

        if (part.type === "image_url" && part.image_url?.url) {
          if (this.opts.capabilities?.images === false) {
            const policy = this.handleUnsupported("images", request);
            if (policy === "ignore") continue;
            const marker = "[image omitted: provider has no vision support]";
            rebuilt.push({ type: "text", text: marker });
            textSegments.push(marker);
            continue;
          }
          try {
            const decoded = part.image_url.url.startsWith("data:")
              ? decodeDataUri(part.image_url.url)
              : await fetchBytes(part.image_url.url, this.opts.headers);
            const ref = await this.upload(decoded, cache, uploads);
            const marker = `[image: ${ref.name} (${ref.id})]`;
            rebuilt.push({ type: "text", text: marker });
            textSegments.push(marker);
          } catch (err) {
            textSegments.push(`[image unavailable: ${(err as Error).message}]`);
          }
          continue;
        }

        if (part.type === "file" && part.file) {
          if (this.opts.capabilities?.files === false) {
            const policy = this.handleUnsupported("files", request);
            if (policy === "ignore") continue;
          }
          try {
            const raw = part.file.file_data ?? part.file.data ?? "";
            const decoded = raw.startsWith("data:")
              ? decodeDataUri(raw)
              : { mime: "application/octet-stream", bytes: Uint8Array.from(Buffer.from(raw, "base64")), name: part.file.filename ?? "file.bin" };
            const ref = await this.upload(decoded, cache, uploads);
            const marker = `[file: ${ref.name} (${ref.id})]`;
            rebuilt.push({ type: "text", text: marker });
            textSegments.push(marker);
          } catch (err) {
            textSegments.push(`[file unavailable: ${(err as Error).message}]`);
          }
        }
      }

      const content = textSegments.join("") || msg.content;
      messages.push({ ...msg, content, parts: rebuilt });
    }

    return { request: { ...request, messages }, uploads };
  }

  private async upload(
    input: { mime: string; bytes: Uint8Array; name: string },
    cache: Map<string, UploadedRef>,
    uploads: UploadedRef[],
  ): Promise<UploadedRef> {
    const maxBytes = this.opts.maxFileBytes ?? this.opts.capabilities?.maxFileBytes ?? 20 * 1024 * 1024;
    if (input.bytes.byteLength > maxBytes) {
      throw new Error(`${input.name} exceeds maxFileBytes (${input.bytes.byteLength} > ${maxBytes})`);
    }
    if (this.opts.allowedMime && !this.opts.allowedMime.includes(input.mime)) {
      if (!(input.mime.startsWith("image/") && this.opts.allowedMime.includes("image/*"))) {
        throw new Error(`MIME ${input.mime} is not allowed`);
      }
    }
    const key = sha256(input.bytes);
    const cached = cache.get(key);
    if (cached) return cached;
    const file: FileInput = { ...input };
    let ref: UploadedRef;
    if (this.opts.upload) {
      ref = await this.opts.upload(file);
    } else {
      const blob = await storeBlob(file.bytes, file.name, file.mime, { maxBytes });
      ref = toFileMeta(blob);
    }
    ref.sha256 ??= key;
    cache.set(key, ref);
    uploads.push(ref);
    return ref;
  }

  private handleUnsupported(kind: "images" | "files", request: ChatRequest): "reject" | "reroute" | "ignore" {
    const policy = this.opts.onUnsupported?.(kind) ?? "reject";
    if (policy === "reroute") {
      request.extras = { ...request.extras, rerouteRequired: kind };
      return "reroute";
    }
    if (policy === "ignore") return "ignore";
    throw new BridgeError("UNSUPPORTED_MODALITY", `This provider does not support ${kind}.`, {
      detail: { kind },
    });
  }

  /** Download a provider-generated file into the local blob store immediately. */
  async materialize(ref: GeneratedFileRef): Promise<GeneratedFileRef> {
    if (!ref.url) return ref;
    if (ref.url.startsWith("/files/")) return ref; // already local
    if (ref.url.startsWith("data:")) {
      const decoded = decodeDataUri(ref.url);
      const blob = await storeBlob(decoded.bytes, ref.name || decoded.name, ref.mime || decoded.mime);
      return { ...ref, ...toFileMeta(blob), url: blob.url };
    }
    if (/^https?:\/\//.test(ref.url)) {
      const blob = await downloadRemote(ref.url, ref.name, ref.mime, { headers: this.opts.headers });
      return { ...ref, ...toFileMeta(blob), url: blob.url };
    }
    return ref;
  }
}

export function createAttachmentService(opts: AttachmentOptions = {}): AttachmentService {
  return new AttachmentServiceImpl(opts);
}

export { DEFAULT_MIME };
