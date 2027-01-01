import { describe, expect, it } from "vitest";
import { providers, resolveTarget, listModels, listProviders, getProvider, providerIds } from "../src/core/registry.js";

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
    expect(resolveTarget("QWEN3.8-MAX")?.provider.id).toBe("qwen");
    expect(resolveTarget("")).toBeNull();
    expect(resolveTarget("   ")).toBeNull();
    expect(resolveTarget("nope-unknown")).toBeNull();
  });

  it("returns null on ambiguous duplicate model names across providers", () => {
    providers["__dup_a"] = { ...providers["qwen"]!, id: "__dup_a", models: ["shared-model"] };
    providers["__dup_b"] = { ...providers["zai"]!, id: "__dup_b", models: ["Shared-Model"] };
    try {
      // Exact case-sensitive match wins when unique
      expect(resolveTarget("shared-model")?.provider.id).toBe("__dup_a");
      expect(resolveTarget("Shared-Model")?.provider.id).toBe("__dup_b");
      // Ambiguous case-insensitive match returns null instead of picking first
      expect(resolveTarget("SHARED-MODEL")).toBeNull();
    } finally {
      delete providers["__dup_a"];
      delete providers["__dup_b"];
    }
  });

  it("lists models with provider prefixes", () => {
    const models = listModels();
    for (const m of models) expect(m.id).toBe(`${m.provider}/${m.model}`);
    expect(models.find((m) => m.id === "deepseek/deepseek-chat")).toBeTruthy();
  });

  it("orders beta and experimental providers after live providers", () => {
    const ordered = listProviders();
    const firstBetaIdx = ordered.findIndex((p) => Boolean(p.beta));
    expect(firstBetaIdx).toBeGreaterThan(0);
    expect(ordered.slice(0, firstBetaIdx).every((p) => !p.beta)).toBe(true);
    expect(ordered.slice(firstBetaIdx).every((p) => Boolean(p.beta))).toBe(true);

    const ids = providerIds();
    expect(ids).toEqual(ordered.map((p) => p.id));

    const models = listModels();
    const firstBetaModelIdx = models.findIndex((m) => Boolean(m.beta));
    expect(firstBetaModelIdx).toBeGreaterThan(0);
    expect(models.slice(0, firstBetaModelIdx).every((m) => !m.beta)).toBe(true);
    expect(models.slice(firstBetaModelIdx).every((m) => Boolean(m.beta))).toBe(true);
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
