import { describe, it, expect } from "vitest";
import { parseSimpleYaml, stringifySimpleYaml } from "../src/config/yaml.js";
import { parseConfig, defaultConfig } from "../src/config/schema.js";
import { normalizeConfigInput, configHome, generateApiKey } from "../src/config/index.js";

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
