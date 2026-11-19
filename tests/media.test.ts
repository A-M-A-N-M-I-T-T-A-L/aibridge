import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { storeBlob, getBlob, readBlobBytes, listBlobs, sha256, toFileMeta } from "../src/media/blob-store.js";
import { AttachmentServiceImpl } from "../src/media/attachments.js";
import { normalizeRequest } from "../src/core/normalizer.js";
import { handleChat } from "../src/core/pipeline.js";
import { authToCredential, capabilitiesFor } from "../src/providers/adapter-bridge.js";
import type { RouteTarget, NormalizedDelta } from "../src/core/service-interfaces.js";
import type { FileInput, ProviderEvent, UploadedRef } from "../src/core/architecture-types.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-media-"));
process.env.AIBRIDGE_HOME = tmp;

describe("blob store", () => {
  beforeEach(() => { try { fs.rmSync(path.join(tmp, "blobs"), { recursive: true, force: true }); } catch { /* ignore */ } });

  it("deduplicates by hash and exposes an unguessable local URL", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const a = await storeBlob(bytes, "a.png", "image/png");
    const b = await storeBlob(bytes, "b.png", "image/png");
    expect(a.id).toBe(b.id);
    expect(a.id.length).toBeGreaterThan(16);
    expect(a.url).toBe(`/files/${a.id}`);
    expect(sha256(bytes)).toBe(a.sha256);
    const meta = toFileMeta(a);
    expect(meta.name).toBe("a.png");
    expect((await readBlobBytes(a.id))?.length).toBe(4);
    expect((await getBlob(a.id))?.mime).toBe("image/png");
    expect(await listBlobs()).toHaveLength(1);
  });

  it("rejects oversized blobs", async () => {
    await expect(storeBlob(new Uint8Array(20), "big.bin", "application/octet-stream", { maxBytes: 10 })).rejects.toThrow(/maxFileBytes/);
  });
});

describe("attachment service", () => {
  it("decodes a data URI and caches uploads by SHA-256", async () => {
    const uploads: FileInput[] = [];
    const svc = new AttachmentServiceImpl({
      capabilities: { images: true, maxFileBytes: 1_000_000 },
      upload: async (f) => { uploads.push(f); return { id: `u${uploads.length}`, name: f.name, mime: f.mime, size: f.bytes.length }; },
    });
    const data = "data:image/png;base64," + Buffer.from([9, 8, 7]).toString("base64");
    const req = normalizeRequest({
      model: "m",
      messages: [{ role: "user", content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: data } },
        { type: "image_url", image_url: { url: data } },
      ] }],
    });
    const out = await svc.prepare(req);
    expect(uploads).toHaveLength(1);
    expect(out.uploads).toHaveLength(1);
    expect(out.request.messages[0]!.content).toContain("[image: attachment.png (u1)]");
  });

  it("rejects/reroutes unsupported modalities and converts oversized text", async () => {
    const req = normalizeRequest({ model: "m", messages: [{ role: "user", content: [
      { type: "text", text: "x".repeat(200) },
      { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
    ] }] });
    await expect(new AttachmentServiceImpl({ capabilities: { images: false }, maxPromptChars: 50 }).prepare(req))
      .rejects.toThrow(/does not support images/);
    const rerouted = await new AttachmentServiceImpl({ capabilities: { images: false }, onUnsupported: () => "reroute" }).prepare(req);
    expect(rerouted.request.extras?.rerouteRequired).toBe("images");

    const big = normalizeRequest({ model: "m", messages: [{ role: "user", content: [{ type: "text", text: "y".repeat(200) }] }] });
    const virt = await new AttachmentServiceImpl({ maxPromptChars: 50 }).prepare(big);
    expect(virt.request.messages[0]!.content).toContain("[attached file: pasted-text.txt");
  });

  it("materializes generated data-URI files into the blob store", async () => {
    const svc = new AttachmentServiceImpl({});
    const uri = "data:application/pdf;base64," + Buffer.from("%PDF-1.4").toString("base64");
    const local = await svc.materialize({ id: "x", name: "doc.pdf", mime: "application/pdf", size: 8, url: uri });
    expect(local.url).toMatch(/^\/files\//);
    expect((await readBlobBytes(local.id as string))?.length).toBe(8);
  });

  it("materializes provider file events in the pipeline", async () => {
    const events: ProviderEvent[] = [
      { type: "text-delta", text: "here" },
      { type: "file", ref: { id: "r1", name: "out.txt", mime: "text/plain", size: 3, url: "data:text/plain;base64,aGk=" } },
      { type: "done", reason: "stop" },
    ];
    const adapter = {
      id: "fake", displayName: "Fake", capabilities: capabilitiesFor("longcat"),
      auth: { loginSpec: { startUrl: "x", successWhen: [] }, validate: async () => ({ state: "ACTIVE" as const, valid: true }) },
      listModels: async () => [],
      createConversation: async () => ({ id: "c", providerId: "fake", accountId: "a" }),
      sendMessage: async function* () { yield* events; },
    };
    const target: RouteTarget = {
      providerId: "fake", accountId: "a", model: "fake/m", adapter,
      credential: authToCredential({ provider: "fake", origin: "x", cookies: {}, capturedAt: new Date().toISOString() }),
      capabilities: adapter.capabilities,
    };
    const out: NormalizedDelta[] = [];
    for await (const d of handleChat(normalizeRequest({ model: "fake/m", messages: [{ role: "user", content: "hi" }] }), {
      attachments: new AttachmentServiceImpl({}),
      router: { select: async () => target, onSuccess: () => {}, onFailure: () => {} },
    })) out.push(d);
    expect(out.some((d) => d.files?.[0]?.url?.startsWith("/files/"))).toBe(true);
  });
});

afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
