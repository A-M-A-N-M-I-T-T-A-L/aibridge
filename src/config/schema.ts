/** Zod-validated configuration schema (ARCHITECTURE.md §15). */
import { z } from "zod";

const limitSchema = z.object({
  rpm: z.number().int().positive().default(20),
  concurrency: z.number().int().positive().default(2),
});

export const apiKeyRecordSchema = z.object({
  id: z.string(),
  key: z.string(),
  label: z.string().default("API Key"),
  createdAt: z.number(),
  expiresAt: z.number().nullable().default(null),
});

export type ApiKeyRecord = z.infer<typeof apiKeyRecordSchema>;

export const configSchema = z.object({
  server: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().positive().max(65535).default(8787),
    apiKeys: z.array(z.string()).default([]),
    apiKeyRecords: z.array(apiKeyRecordSchema).default([]),
  }).default({}),
  session: z.object({
    ttlMinutes: z.number().int().positive().default(120),
    maxPerAccount: z.number().int().positive().default(8),
    keepRemoteHistory: z.boolean().default(false),
    hashIgnore: z.array(z.string()).default([]),
  }).default({}),
  tools: z.object({
    defaultProfile: z.enum(["xml-json", "fenced-json", "compact"]).default("xml-json"),
    maxRepairRetries: z.number().int().min(0).max(10).default(2),
    streamArguments: z.boolean().default(true),
  }).default({}),
  reasoning: z.object({
    output: z.enum(["reasoning_content", "inline", "hidden"]).default("reasoning_content"),
  }).default({}),
  limits: z.object({
    default: limitSchema.default({}),
    /** Per-provider overrides. The YAML file may also spell these directly
     *  under `limits` (e.g. `qwen: {rpm: 30}`) — the loader normalizes that. */
    providers: z.record(limitSchema).default({}),
    jitterMs: z.tuple([z.number(), z.number()]).default([150, 900]),
  }).default({}),
  routing: z.object({
    failover: z.object({
      enabled: z.boolean().default(false),
      groups: z.array(z.string()).default([]),
    }).default({}),
  }).default({}),
  orchestrator: z.object({
    enabled: z.boolean().default(false),
    maxNodes: z.number().int().positive().default(8),
    maxParallelPerAccount: z.number().int().positive().default(2),
    allowBridgeReadTools: z.boolean().default(false),
  }).default({}),
  auth: z.object({
    captureMethod: z.enum(["managed-browser", "extension", "manual"]).default("managed-browser"),
    keepalive: z.boolean().default(true),
  }).default({}),
  privacy: z.object({
    logPrompts: z.boolean().default(false),
    redact: z.array(z.string()).default(["authorization", "cookie", "set-cookie"]),
  }).default({}),
});

export type BridgeConfig = z.infer<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;

export function defaultConfig(): BridgeConfig {
  return configSchema.parse({});
}

/** Validate + fill defaults, with a helpful error that names the bad path. */
export function parseConfig(input: unknown): BridgeConfig {
  const result = configSchema.safeParse(input ?? {});
  if (!result.success) {
    const detail = result.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`invalid bridge config — ${detail}`);
  }
  return result.data;
}
