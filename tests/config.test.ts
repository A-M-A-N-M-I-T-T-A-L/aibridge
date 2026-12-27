import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { parseSimpleYaml, stringifySimpleYaml } from "../src/config/yaml.js";
import { parseConfig, defaultConfig } from "../src/config/schema.js";
import {
  normalizeConfigInput,
  configHome,
  generateApiKey,
  resolveKeyExpiry,
  createApiKeyRecord,
  maskApiKey,
  listApiKeySummaries,
  deleteApiKey,
  verifyApiKey,
  saveConfig,
  loadConfig,
  ensureApiKey,
} from "../src/config/index.js";

describe("config yaml subset", () => {
  it("parses nested maps, inline objects, arrays, regex strings and booleans", () => {
    const input = `
server:
  host: 127.0.0.1
  port: 8787
  apiKeys: ["ab-local-abc"]
session:
  ttlMinutes: 120
  keepRemoteHistory: false
  hashIgnore: ["\\\\d{4}-\\\\d{2}-\\\\d{2}T[\\\\d:.]+Z"]
tools:
  defaultProfile: xml-json
  streamArguments: true
limits:
  default: { rpm: 20, concurrency: 2 }
  qwen: { rpm: 30, concurrency: 3 }
  jitterMs: [150, 900]
`;
    const parsed = parseSimpleYaml(input) as Record<string, any>;
    expect(parsed.server).toMatchObject({ host: "127.0.0.1", port: 8787 });
    expect(parsed.server.apiKeys).toEqual(["ab-local-abc"]);
    expect(parsed.session.keepRemoteHistory).toBe(false);
    expect(parsed.session.hashIgnore[0]).toContain("\\d{4}");
    expect(parsed.limits.default).toEqual({ rpm: 20, concurrency: 2 });
    expect(parsed.limits.jitterMs).toEqual([150, 900]);
  });

  it("round-trips a default config through the documented subset", () => {
    const text = stringifySimpleYaml(defaultConfig());
    const parsed = parseSimpleYaml(text);
    const cfg = parseConfig(normalizeConfigInput(parsed));
    expect(cfg.server.port).toBe(8787);
    expect(cfg.limits.jitterMs).toEqual([150, 900]);
    expect(cfg.tools.defaultProfile).toBe("xml-json");
  });

  it("fills every default from an empty object and validates bad values", () => {
    const cfg = parseConfig({});
    expect(cfg.reasoning.output).toBe("reasoning_content");
    expect(cfg.orchestrator.enabled).toBe(false);
    expect(() => parseConfig({ server: { port: 99999 } })).toThrow(/port/);
  });

  it("prefers AIBRIDGE_HOME over legacy WEBBRIDGE_HOME and generates ab-local keys", () => {
    const prevA = process.env.AIBRIDGE_HOME;
    const prevW = process.env.WEBBRIDGE_HOME;
    try {
      process.env.AIBRIDGE_HOME = "/tmp/primary-ab";
      process.env.WEBBRIDGE_HOME = "/tmp/legacy-wb";
      expect(configHome()).toContain("primary-ab");
      delete process.env.AIBRIDGE_HOME;
      expect(configHome()).toContain("legacy-wb");
      expect(generateApiKey()).toMatch(/^ab-local-/);
    } finally {
      if (prevA === undefined) delete process.env.AIBRIDGE_HOME; else process.env.AIBRIDGE_HOME = prevA;
      if (prevW === undefined) delete process.env.WEBBRIDGE_HOME; else process.env.WEBBRIDGE_HOME = prevW;
    }
  });
});

describe("apiKeyRecords lifecycle", () => {
  it("resolves expiry presets and indefinite keys", () => {
    const now = 1_700_000_000_000;
    expect(resolveKeyExpiry("1h", now)).toBe(now + 3_600_000);
    expect(resolveKeyExpiry("24h", now)).toBe(now + 86_400_000);
    expect(resolveKeyExpiry("7d", now)).toBe(now + 7 * 86_400_000);
    expect(resolveKeyExpiry("30d", now)).toBe(now + 30 * 86_400_000);
    expect(resolveKeyExpiry("90d", now)).toBe(now + 90 * 86_400_000);
    expect(resolveKeyExpiry("1y", now)).toBe(now + 365 * 86_400_000);
    expect(resolveKeyExpiry("indefinite", now)).toBeNull();
    expect(resolveKeyExpiry(null, now)).toBeNull();
    expect(resolveKeyExpiry(undefined, now)).toBeNull();
  });

  it("creates, masks, lists (incl. legacy), verifies, and deletes API keys", () => {
    const now = 1_700_000_000_000;
    const cfg = defaultConfig();

    // Open auth when neither apiKeys nor apiKeyRecords has any entries.
    expect(verifyApiKey(cfg, "anything", now)).toEqual({ valid: true });

    const active = createApiKeyRecord({ label: "Editor", expiresIn: "7d" }, now);
    const indefinite = createApiKeyRecord({ label: "CI", expiresIn: "indefinite" }, now);
    const expired = createApiKeyRecord({ label: "Temp", expiresAt: now - 1 }, now);
    const legacyKey = "ab-local-legacyKeyValue1234";
    const expectedLegacyId = `legacy_${createHash("sha256").update(legacyKey).digest("hex").slice(0, 10)}`;

    expect(active.id).toMatch(/^key_[0-9a-f]{12}$/);
    expect(active.key).toMatch(/^ab-local-/);
    expect(indefinite.expiresAt).toBeNull();
    expect(maskApiKey(legacyKey)).toBe("ab-local-…1234");
    expect(maskApiKey("sk-1234567890wxyz")).toBe("sk-1…wxyz");

    cfg.server.apiKeyRecords.push(active, indefinite, expired);
    cfg.server.apiKeys.push(legacyKey);

    const summaries = listApiKeySummaries(cfg, now);
    expect(summaries).toHaveLength(4);
    expect(summaries.find((s) => s.id === active.id)).toMatchObject({
      label: "Editor",
      preview: maskApiKey(active.key),
      createdAt: now,
      expiresAt: now + 7 * 86_400_000,
      expired: false,
      legacy: false,
    });
    expect(summaries.find((s) => s.id === indefinite.id)).toMatchObject({
      expiresAt: null,
      expired: false,
      legacy: false,
    });
    expect(summaries.find((s) => s.id === expired.id)).toMatchObject({
      expired: true,
      legacy: false,
    });
    expect(summaries.find((s) => s.id === expectedLegacyId)).toMatchObject({
      preview: "ab-local-…1234",
      createdAt: null,
      expiresAt: null,
      expired: false,
      legacy: true,
    });

    expect(verifyApiKey(cfg, active.key, now)).toEqual({ valid: true, id: active.id, label: "Editor" });
    expect(verifyApiKey(cfg, indefinite.key, now + 10 * 365 * 86_400_000)).toEqual({ valid: true, id: indefinite.id, label: "CI" });
    expect(verifyApiKey(cfg, expired.key, now)).toEqual({ valid: false, expired: true, id: expired.id, label: "Temp" });
    expect(verifyApiKey(cfg, legacyKey, now)).toEqual({ valid: true, id: expectedLegacyId, label: "Legacy Key" });
    expect(verifyApiKey(cfg, "ab-local-wrong", now)).toEqual({ valid: false });

    expect(deleteApiKey(cfg, active.id)).toBe(true);
    expect(deleteApiKey(cfg, indefinite.key)).toBe(true);
    expect(deleteApiKey(cfg, expectedLegacyId)).toBe(true);
    expect(deleteApiKey(cfg, "nonexistent")).toBe(false);
    expect(cfg.server.apiKeyRecords.map((r) => r.id)).toEqual([expired.id]);
    expect(cfg.server.apiKeys).toEqual([]);
  });

  it("round-trips apiKeyRecords through saveConfig/loadConfig YAML and respects ensureApiKey", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aibridge-cfg-"));
    const file = path.join(dir, "config.yaml");
    try {
      const cfg = defaultConfig();
      const rec = createApiKeyRecord({ label: "Local #1", expiresIn: "30d" }, 1_700_000_000_000);
      cfg.server.apiKeyRecords.push(rec);
      await saveConfig(cfg, file);

      const reloaded = await loadConfig(file);
      expect(reloaded.server.apiKeyRecords).toEqual([rec]);
      expect(reloaded.server.apiKeys).toEqual([]);

      const ensured = await ensureApiKey(file);
      expect(ensured.server.apiKeys).toEqual([]);
      expect(ensured.server.apiKeyRecords).toEqual([rec]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
