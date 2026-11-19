import { describe, it, expect } from "vitest";
import { parseSimpleYaml, stringifySimpleYaml } from "../src/config/yaml.js";
import { parseConfig, defaultConfig } from "../src/config/schema.js";
import { normalizeConfigInput } from "../src/config/index.js";

describe("config yaml subset", () => {
  it("parses nested maps, inline objects, arrays, regex strings and booleans", () => {
    const input = `
server:
  host: 127.0.0.1
  port: 4141
  apiKeys: ["wb-local-abc"]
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
    expect(parsed.server).toMatchObject({ host: "127.0.0.1", port: 4141 });
    expect(parsed.server.apiKeys).toEqual(["wb-local-abc"]);
    expect(parsed.session.keepRemoteHistory).toBe(false);
    expect(parsed.session.hashIgnore[0]).toContain("\\d{4}");
    expect(parsed.limits.default).toEqual({ rpm: 20, concurrency: 2 });
    expect(parsed.limits.jitterMs).toEqual([150, 900]);
  });

  it("round-trips a default config through the documented subset", () => {
    const text = stringifySimpleYaml(defaultConfig());
    const parsed = parseSimpleYaml(text);
    const cfg = parseConfig(normalizeConfigInput(parsed));
    expect(cfg.server.port).toBe(4141);
    expect(cfg.limits.jitterMs).toEqual([150, 900]);
    expect(cfg.tools.defaultProfile).toBe("xml-json");
  });

  it("fills every default from an empty object and validates bad values", () => {
    const cfg = parseConfig({});
    expect(cfg.reasoning.output).toBe("reasoning_content");
    expect(cfg.orchestrator.enabled).toBe(false);
    expect(() => parseConfig({ server: { port: 99999 } })).toThrow(/port/);
  });
});
