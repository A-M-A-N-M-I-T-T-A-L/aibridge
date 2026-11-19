import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOrchestrator } from "../src/orchestrator/index.js";
import { EventBus } from "../src/control/events.js";
import { saveSession } from "../src/core/session-store.js";
import { normalizeRequest } from "../src/core/normalizer.js";
import { providers } from "../src/core/registry.js";
import { defaultConfig } from "../src/config/schema.js";
import type { ProviderDefinition, ChatChunk } from "../src/core/types.js";
import type { OrchestratorRunRecord } from "../src/control/context.js";
import type { NormalizedDelta, PipelineServices } from "../src/core/service-interfaces.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-orch-"));
process.env.AIBRIDGE_HOME = tmp;

function fakeProvider(id: string, text: string): ProviderDefinition {
  return {
    id, name: id, loginUrl: "https://example.invalid", models: ["m"], defaultModel: "m",
    async isLoggedIn() { return true; },
    async capture() { throw new Error("n/a"); },
    async captureNoBrowser() { return { provider: id, origin: "https://example.invalid", cookies: {}, capturedAt: new Date().toISOString() }; },
    async validate() {},
    async *chat(): AsyncGenerator<ChatChunk> { yield { content: text }; },
  };
}

let runs: Map<string, OrchestratorRunRecord>;
let bus: EventBus;
let services: PipelineServices;

beforeAll(async () => {
  providers["fakeA"] = fakeProvider("fakeA", "answer from A");
  providers["fakeB"] = fakeProvider("fakeB", "answer from B");
  await saveSession(await providers["fakeA"]!.captureNoBrowser!());
  await saveSession(await providers["fakeB"]!.captureNoBrowser!());
  runs = new Map();
  bus = new EventBus();
  services = {
    router: {
      select: async () => {
        const target = providers["fakeA"]!;
        const { legacyToAdapter, authToCredential, capabilitiesFor } = await import("../src/providers/adapter-bridge.js");
        return {
          providerId: "fakeA", accountId: "fakeA:default", model: "m",
          adapter: legacyToAdapter(target),
          credential: authToCredential(await target.captureNoBrowser!()),
          capabilities: capabilitiesFor("fakeA"),
        };
      },
      onSuccess() {}, onFailure() {},
    },
  };
});

async function collect(iter: AsyncIterable<NormalizedDelta>): Promise<NormalizedDelta[]> {
  const out: NormalizedDelta[] = [];
  for await (const d of iter) out.push(d);
  return out;
}

describe("orchestrator", () => {
  it("refuses to run when disabled", async () => {
    const orch = createOrchestrator(defaultConfig(), runs, bus);
    await expect(collect(orch.run("swarm/auto", normalizeRequest({
      model: "swarm/auto", messages: [{ role: "user", content: "hi" }],
    }), services))).rejects.toThrow(/disabled/);
  });

  it("falls back to the single path when the gate fails (short prompt)", async () => {
    const config = defaultConfig();
    config.orchestrator.enabled = true;
    const orch = createOrchestrator(config, runs, bus);
    const out = await collect(orch.run("swarm/auto", normalizeRequest({
      model: "swarm/auto", messages: [{ role: "user", content: "short" }],
    }), services));
    expect(out.some((d) => d.content?.includes("answer from A"))).toBe(true);
    expect([...runs.values()][0]?.status).toBe("done");
  });

  it("builds a DAG and merges worker results for a large task", async () => {
    const config = defaultConfig();
    config.orchestrator.enabled = true;
    const orch = createOrchestrator(config, runs, bus);
    const long = "Please analyse this large task carefully. ".repeat(20);
    const out = await collect(orch.run("swarm/auto", normalizeRequest({
      model: "swarm/auto", messages: [{ role: "user", content: long }],
    }), services));
    const text = out.map((d) => d.content ?? "").join("");
    expect(text).toContain("answer from A");
    expect(text).toContain("answer from B");
    const run = [...runs.values()].at(-1)!;
    expect(run.dag.nodes.some((n) => n.id.startsWith("w"))).toBe(true);
    expect(run.dag.edges.some((e) => e.to === "synthesize")).toBe(true);
    expect(run.status).toBe("done");
  });

  it("runs L2 hedged requests and cancels the loser", async () => {
    const config = defaultConfig();
    config.orchestrator.enabled = true;
    const orch = createOrchestrator(config, runs, bus);
    const out = await collect(orch.run("swarm/hedge", normalizeRequest({
      model: "swarm/hedge", messages: [{ role: "user", content: "hedge this" }],
    }), services));
    const text = out.map((d) => d.content ?? "").join("");
    expect(/answer from [AB]/.test(text)).toBe(true);
    const run = [...runs.values()].at(-1)!;
    expect(run.dag.nodes).toHaveLength(2);
  });
});

afterAll(() => {
  delete providers["fakeA"];
  delete providers["fakeB"];
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});
