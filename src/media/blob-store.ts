/**
 * Content-addressed local blob store with unguessable file IDs and LRU eviction
 * (§8.2). Binary payloads never live in the JSON state store.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { sessionHome } from "../core/config.js";
import type { GeneratedFileRef, UploadedRef } from "../core/architecture-types.js";

export interface StoredBlob extends GeneratedFileRef {
  sha256: string;
  localPath: string;
  lastUsed: number;
}

interface BlobIndex {
  version: 1;
  blobs: Record<string, StoredBlob>;
  byHash: Record<string, string>;
}

export function blobDir(): string {
  return path.join(sessionHome(), "blobs");
}

function indexPath(): string {
  return path.join(blobDir(), "index.json");
}

async function readIndex(): Promise<BlobIndex> {
  try {
    const parsed = JSON.parse(await fs.readFile(indexPath(), "utf8")) as BlobIndex;
    if (parsed?.version === 1 && parsed.blobs && parsed.byHash) return parsed;
  } catch { /* missing / corrupt */ }
  return { version: 1, blobs: {}, byHash: {} };
}

async function writeIndex(index: BlobIndex): Promise<void> {
  await fs.mkdir(blobDir(), { recursive: true });
  const target = indexPath();
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(index, null, 2), { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Store bytes; identical content reuses the same blob (content-addressed dedup). */
export async function storeBlob(
  bytes: Uint8Array,
  name: string,
  mime: string,
  opts: { maxBytes?: number; maxTotalBytes?: number } = {},
): Promise<StoredBlob> {
  if (opts.maxBytes && bytes.byteLength > opts.maxBytes) {
    throw new Error(`blob ${name} exceeds maxFileBytes (${bytes.byteLength} > ${opts.maxBytes})`);
  }
  const hash = sha256(bytes);
  const index = await readIndex();
  const existingId = index.byHash[hash];
  if (existingId && index.blobs[existingId]) {
    const b = index.blobs[existingId]!;
    b.lastUsed = Date.now();
    await writeIndex(index);
    return b;
  }
  const id = randomBytes(18).toString("base64url");
  const localPath = path.join(blobDir(), id);
  await fs.mkdir(blobDir(), { recursive: true });
  await fs.writeFile(localPath, bytes, { mode: 0o600 });
  const blob: StoredBlob = {
    id, name: path.basename(name).slice(0, 200), mime, size: bytes.byteLength,
    sha256: hash, localPath, lastUsed: Date.now(),
    url: `/files/${id}`,
  };
  index.blobs[id] = blob;
  index.byHash[hash] = id;
  await writeIndex(index);
  await evictIfNeeded(index, opts.maxTotalBytes ?? 256 * 1024 * 1024);
  return blob;
}

async function evictIfNeeded(index: BlobIndex, maxTotalBytes: number): Promise<void> {
  const blobs = Object.values(index.blobs).sort((a, b) => a.lastUsed - b.lastUsed);
  const total = blobs.reduce((n, b) => n + b.size, 0);
  if (total <= maxTotalBytes) return;
  let bytes = total;
  for (const b of blobs) {
    if (bytes <= maxTotalBytes) break;
    await fs.unlink(b.localPath).catch(() => {});
    delete index.blobs[b.id];
    delete index.byHash[b.sha256];
    bytes -= b.size;
  }
  await writeIndex(index);
}

export async function getBlob(id: string): Promise<StoredBlob | null> {
  const index = await readIndex();
  const b = index.blobs[id];
  if (!b) return null;
  b.lastUsed = Date.now();
  await writeIndex(index);
  return b;
}

export async function readBlobBytes(id: string): Promise<Buffer | null> {
  const b = await getBlob(id);
  if (!b) return null;
  try { return await fs.readFile(b.localPath); } catch { return null; }
}

export async function listBlobs(): Promise<StoredBlob[]> {
  return Object.values((await readIndex()).blobs).sort((a, b) => b.lastUsed - a.lastUsed);
}

/** Download an expiring provider URL into the blob store (§8.2). */
export async function downloadRemote(
  url: string,
  name: string,
  mime: string,
  opts: { headers?: Record<string, string>; maxBytes?: number; signal?: AbortSignal } = {},
): Promise<StoredBlob> {
  const resp = await fetch(url, {
    headers: opts.headers ?? {},
    signal: opts.signal ?? AbortSignal.timeout(30_000),
  });
  if (!resp.ok) throw new Error(`generated file download failed: HTTP ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  return storeBlob(bytes, name, mime, { maxBytes: opts.maxBytes });
}

/** Convert a blob to the metadata shape used in `x_aibridge.files[]`. */
export function toFileMeta(blob: StoredBlob): UploadedRef & { url?: string } {
  return { id: blob.id, name: blob.name, mime: blob.mime, size: blob.size, sha256: blob.sha256, url: blob.url };
}
