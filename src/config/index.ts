/**
 * Config loader: `~/.aibridge/config.yaml` (or `AIBRIDGE_HOME`),
 * hot-reloaded and editable from either UI (ARCHITECTURE.md §15).
 *
 * Both YAML and JSON are accepted; the Zod schema fills every default so a
 * missing file is a fully valid default configuration.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { configSchema, defaultConfig, parseConfig, type BridgeConfig } from "./schema.js";
import { parseSimpleYaml, stringifySimpleYaml } from "./yaml.js";
import { sessionHome } from "../core/config.js";

export * from "./schema.js";
export { parseSimpleYaml, stringifySimpleYaml } from "./yaml.js";

export function configHome(): string {
  const ab = process.env["AIBRIDGE_HOME"];
  if (ab && ab.trim()) return path.resolve(ab.trim());
  const wb = process.env["WEBBRIDGE_HOME"];
  if (wb && wb.trim()) return path.resolve(wb.trim());
  return sessionHome();
}

export function configFile(): string {
  return path.join(configHome(), "config.yaml");
}

/** Accept both documented inline provider limits and the normalized `providers` map. */
export function normalizeConfigInput(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const obj = { ...(input as Record<string, unknown>) };
  if (obj.limits && typeof obj.limits === "object" && !Array.isArray(obj.limits)) {
    const limits = { ...(obj.limits as Record<string, unknown>) };
    const providers: Record<string, unknown> = { ...((limits.providers as Record<string, unknown>) ?? {}) };
    for (const [k, v] of Object.entries(limits)) {
      if (k === "default" || k === "jitterMs" || k === "providers") continue;
      if (v && typeof v === "object" && ("rpm" in v || "concurrency" in v)) {
        providers[k] = v;
        delete limits[k];
      }
    }
    limits.providers = providers;
    obj.limits = limits;
  }
  return obj;
}

function parseFile(text: string, file: string): unknown {
  if (file.endsWith(".json")) return JSON.parse(text);
  return parseSimpleYaml(text);
}

/** Load config from disk, falling back to defaults on a missing file. */
export async function loadConfig(file = configFile()): Promise<BridgeConfig> {
  try {
    const raw = await fs.readFile(file, "utf8");
    return parseConfig(normalizeConfigInput(parseFile(raw, file)));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaultConfig();
    throw err;
  }
}

/** Synchronous load for startup code that cannot await (e.g. CLI boot shim). */
export function loadConfigSync(file = configFile()): BridgeConfig {
  try {
    const raw = fsSync.readFileSync(file, "utf8");
    return parseConfig(normalizeConfigInput(parseFile(raw, file)));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaultConfig();
    throw err;
  }
}

/** Persist config atomically (write temp then rename). */
export async function saveConfig(config: BridgeConfig, file = configFile()): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const text = file.endsWith(".json")
    ? JSON.stringify(config, null, 2) + "\n"
    : stringifySimpleYaml(config) + "\n";
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export function generateApiKey(): string {
  return `ab-local-${randomBytes(18).toString("base64url")}`;
}

/** Ensure at least one API key exists; returns the (possibly updated) config. */
export async function ensureApiKey(file = configFile()): Promise<BridgeConfig> {
  const cfg = await loadConfig(file);
  if (cfg.server.apiKeys.length) return cfg;
  cfg.server.apiKeys.push(generateApiKey());
  await saveConfig(cfg, file);
  return cfg;
}

/** Hot reload: invoke `onChange` whenever the file is written. Returns a disposer. */
export async function watchConfig(
  onChange: (config: BridgeConfig) => void,
  file = configFile(),
): Promise<() => void> {
  let watcher: FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const { watch } = await import("node:fs");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, stringifySimpleYaml(defaultConfig()) + "\n", { flag: "a+" });
    watcher = watch(file, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        loadConfig(file).then(onChange).catch(() => { /* keep last-good config on parse error */ });
      }, 120);
    });
  } catch {
    /* platforms without fs.watch keep the last-good config; UI edits still call loadConfig */
  }
  return () => {
    if (timer) clearTimeout(timer);
    watcher?.close();
  };
}

/** Resolve the effective per-provider limit from config. */
export function limitFor(config: BridgeConfig, providerId: string): { rpm: number; concurrency: number } {
  return config.limits.providers[providerId] ?? config.limits.default;
}

/** Validate that a config object still matches the schema (used by the control API PUT). */
export function validateConfig(input: unknown): BridgeConfig {
  return configSchema.parse(normalizeConfigInput(input));
}

export const CONFIG_HOME = configHome();
export const CONFIG_FILE = configFile();
export const DEFAULT_HOME = path.join(os.homedir(), ".aibridge");
