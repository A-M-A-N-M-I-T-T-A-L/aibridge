import { describe, expect, it } from "vitest";
import { providers, resolveTarget, listModels, getProvider, providerIds } from "../src/core/registry.js";

describe("registry", () => {
  it("exposes the provider set", () => {
    const ids = providerIds();
    expect(ids).toContain("qwen");
    expect(ids).toContain("zai");
    expect(ids).toContain("deepseek");
    expect(getProvider("qwen")!.id).toBe("qwen");
  });

  it("resolves provider/model strings", () => {
    expect(resolveTarget("zai/glm-5.3")?.model).toBe("glm-5.3");
    expect(resolveTarget("zai")?.model).toBe("glm-5.4");
    expect(resolveTarget("qwen3.8-max")?.provider.id).toBe("qwen");
    expect(resolveTarget("nope-unknown")).toBeNull();
  });

  it("lists models with provider prefixes", () => {
    const models = listModels();
    for (const m of models) expect(m.id).toBe(`${m.provider}/${m.model}`);
    expect(models.find((m) => m.id === "deepseek/deepseek-chat")).toBeTruthy();
  });

  it("every registered provider has models + capture/validate/chat", () => {
    for (const p of Object.values(providers)) {
      expect(p.models.length).toBeGreaterThan(0);
      expect(p.models).toContain(p.defaultModel);
      expect(typeof p.isLoggedIn).toBe("function");
      expect(typeof p.capture).toBe("function");
      expect(typeof p.validate).toBe("function");
      expect(typeof p.chat).toBe("function");
    }
  });
});
