import { describe, it, expect } from "vitest";
import {
  BridgeError,
  mapToBridgeError,
  classifyProviderError,
  HTTP_STATUS,
} from "../src/observability/errors.js";
import { AuthExpiredError, ProviderRequestError, UnknownProviderError } from "../src/core/errors.js";

describe("typed error model", () => {
  it("maps legacy auth errors to AUTH_EXPIRED with a reauth recovery action", () => {
    const e = mapToBridgeError(new AuthExpiredError("qwen", "401"));
    expect(e.code).toBe("AUTH_EXPIRED");
    expect(e.status).toBe(401);
    expect(e.recovery.kind).toBe("reauth");
    expect(e.providerId).toBe("qwen");
    expect(e.toOpenAI().error.code).toBe("auth_expired");
  });

  it("classifies rate limits, quotas, content filters and context overflow", () => {
    expect(classifyProviderError(new ProviderRequestError("x", "429", 429))).toBe("RATE_LIMITED");
    expect(classifyProviderError(new ProviderRequestError("x", "quota reached", 429))).toBe("QUOTA_EXHAUSTED");
    expect(classifyProviderError(new ProviderRequestError("x", "finishType=sensitive", 451))).toBe("CONTENT_FILTERED");
    expect(classifyProviderError(new ProviderRequestError("x", "context too long", 400))).toBe("CONTEXT_TOO_LONG");
  });

  it("keeps unknown models at 404 and generic errors at 500", () => {
    expect(mapToBridgeError(new UnknownProviderError("x")).status).toBe(404);
    expect(mapToBridgeError(new Error("boom")).code).toBe("INTERNAL");
    expect(HTTP_STATUS.TIMEOUT).toBe(504);
    const explicit = new BridgeError("RATE_LIMITED", "slow down", { retryAfterMs: 5000 });
    expect(explicit.recovery.retryAfterMs).toBe(5000);
    expect(mapToBridgeError(explicit)).toBe(explicit);
  });
});
