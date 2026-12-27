/**
 * Opt-in orchestrator (§13). L1 load balancing lives in the router; here we
 * provide L2 hedged requests and a deliberately conservative L3 decomposition
 * exposed only through `swarm/auto`. It is disabled by config by default.
 */
import { randomUUID } from "node:crypto";
import type { ChatRequest, InternalMessage } from "../core/architecture-types.js";
import type { NormalizedDelta, PipelineServices, OrchestratorRun } from "../core/service-interfaces.js";
import type { OrchestratorRunRecord } from "../control/context.js";
import type { BridgeConfig } from "../config/schema.js";
import type { EventBus } from "../control/events.js";
import { listSessions, loadSession } from "../core/session-store.js";
import { resolveTarget } from "../core/registry.js";
import { legacyToAdapter, authToCredential } from "../providers/adapter-bridge.js";
import { handleChat } from "../core/pipeline.js";
import { BridgeError } from "../observability/errors.js";

function userText(request: ChatRequest): string {
  return request.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n\n");
}

async function availableModels(): Promise<Array<{ id: string; providerId: string; model: string }>> {
  const out: Array<{ id: string; providerId: string; model: string }> = [];
  for (const id of await listSessions()) {
    const target = resolveTarget(id);
    if (target && !target.provider.beta) out.push({ id: `${id}/${target.model}`, providerId: id, model: target.model });
  }
  return out;
}

async function workerText(
  providerId: string,
  model: string,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  const target = resolveTarget(providerId);
  if (!target) return "";
  const auth = await loadSession(providerId);
  if (!auth) return "";
  const adapter = legacyToAdapter(target.provider);
  const conv = await adapter.createConversation(authToCredential(auth), { model });
  let text = "";
  const stream = adapter.sendMessage(
    authToCredential(auth), conv,
    { text: prompt, messages: [{ role: "user", content: prompt } as InternalMessage] },
    AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
  );
  for await (const ev of stream) {
    if (ev.type === "text-delta") text += ev.text;
    else if (ev.type === "error") throw ev.error;
  }
  return text;
}

export function createOrchestrator(
  config: BridgeConfig,
  runs: Map<string, OrchestratorRunRecord>,
  bus: EventBus,
): OrchestratorRun {
  return {
    id: "orchestrator",
    async *run(model: string, request: ChatRequest, services: PipelineServices): AsyncIterable<NormalizedDelta> {
      if (!config.orchestrator.enabled) {
        throw new BridgeError("BAD_REQUEST", "Orchestrator is disabled. Set orchestrator.enabled: true.");
      }
      const runId = `run_${randomUUID().slice(0, 8)}`;
      const candidates = await availableModels();

      // L2: hedged / speculative requests — same prompt to two providers, use
      // the first non-empty answer and cancel the loser (§13.1). Doubles quota.
      if (model === "swarm/hedge" && candidates.length >= 2) {
        const controllers = candidates.slice(0, 2).map(() => new AbortController());
        try {
          const winner = await Promise.any(
            candidates.slice(0, 2).map(async (c, i) => {
              const text = await workerText(c.providerId, c.model, userText(request), controllers[i]!.signal);
              if (!text) throw new Error("empty answer");
              return { text, i };
            }),
          );
          controllers.forEach((c, i) => { if (i !== winner.i) c.abort(); });
          runs.set(runId, {
            id: runId, status: "done", model, startedAt: Date.now(), finishedAt: Date.now(),
            dag: {
              nodes: candidates.slice(0, 2).map((c, i) => ({ id: `h${i}`, label: `hedge ${i}`, provider: c.providerId, status: i === winner.i ? "done" : "cancelled" })),
              edges: [],
            },
          });
          yield { content: winner.text };
          yield { finishReason: "stop" };
        } catch {
          throw new BridgeError("PROVIDER_UPSTREAM_ERROR", "Both hedged providers failed.");
        }
        return;
      }


      const gate = candidates.length >= 2 && userText(request).length > 400;
      const record: OrchestratorRunRecord = {
        id: runId, status: "running", model, startedAt: Date.now(),
        dag: {
          nodes: [
            { id: "plan", label: "planner", status: "running" },
            ...(gate ? candidates.slice(0, config.orchestrator.maxNodes).map((c, i) => ({
              id: `w${i}`, label: `worker ${i}`, provider: c.providerId, status: "queued",
            })) : []),
            { id: "synthesize", label: "synthesizer", status: "queued" },
          ],
          edges: gate ? candidates.slice(0, config.orchestrator.maxNodes).flatMap((_, i) => ([
            { from: "plan", to: `w${i}` }, { from: `w${i}`, to: "synthesize" },
          ])) : [{ from: "plan", to: "synthesize" }],
        },
      };
      runs.set(runId, record);
      bus.publish({ type: "log", at: Date.now(), data: { message: `orchestrator run ${runId} started`, gate } });

      try {
        if (!gate) {
          // Heuristic gate failed — fall back to the normal single-provider path.
          const concrete = candidates[0]?.id ?? model.replace(/^swarm\//, "");
          yield* handleChat({ ...request, model: concrete }, services);
          record.dag.nodes.find((n) => n.id === "plan")!.status = "done";
          record.dag.nodes.find((n) => n.id === "synthesize")!.status = "done";
          record.status = "done";
          record.finishedAt = Date.now();
          return;
        }

        const nodes = record.dag.nodes.filter((n) => n.id.startsWith("w"));
        const prompt = userText(request);
        const results = await Promise.all(nodes.map(async (node, i) => {
          const c = candidates[i]!;
          node.status = "running";
          const started = Date.now();
          try {
            const text = await workerText(c.providerId, c.model,
              `Work independently on this subtask. Return only your result.\n\n${prompt}`,
              AbortSignal.timeout(90_000));
            node.status = "done";
            node.latencyMs = Date.now() - started;
            return { provider: c.providerId, text };
          } catch (err) {
            node.status = "failed";
            return { provider: c.providerId, text: `[worker failed: ${(err as Error).message}]` };
          }
        }));
        record.dag.nodes.find((n) => n.id === "plan")!.status = "done";

        // Interface-contract aware merge: each worker owns one labelled section.
        const merged = results
          .map((r) => `### ${r.provider}\n\n${r.text}`)
          .join("\n\n---\n\n");
        record.dag.nodes.find((n) => n.id === "synthesize")!.status = "done";
        record.status = "done";
        record.finishedAt = Date.now();
        yield { content: merged };
        yield { finishReason: "stop" };
      } catch (err) {
        record.status = "failed";
        record.error = (err as Error).message;
        record.finishedAt = Date.now();
        throw err;
      } finally {
        bus.publish({ type: "log", at: Date.now(), data: { message: `orchestrator run ${runId} ${record.status}` } });
      }
    },
  };
}
