/**
 * aibridge — public API.
 *
 * ```ts
 * import { listModels, chatOnce, createGateway } from "aibridge";
 * // 1. capture a login once:
 * //    $ aibridge login qwen
 * // 2. use it:
 * const text = await chatOnce("zai/glm-5.4", [{ role: "user", content: "hi" }]);
 * ```
 */

export * from "./core/types.js";
export * from "./core/errors.js";
export * from "./core/registry.js";
export * from "./core/architecture-types.js";
export * from "./core/service-interfaces.js";
export * from "./core/normalizer.js";
export * from "./core/pipeline.js";
export * from "./core/stream-translator.js";
export * from "./observability/index.js";
export * from "./config/index.js";
export * from "./tools/index.js";
export * from "./sessions/index.js";
export * from "./media/index.js";
export * from "./auth/index.js";
export * from "./router/index.js";
export * from "./orchestrator/index.js";
export * from "./conformance/index.js";
export * from "./control/events.js";
export { createDaemon, type DaemonHandle, type DaemonOptions } from "./daemon/index.js";
export {
  loadSession,
  saveSession,
  removeSession,
  listSessions,
  sessionOverview,
} from "./core/session-store.js";
export { interactiveLogin, providerProfileDir, type LoginFlowOptions } from "./core/login.js";
export {
  findChromiumExecutable,
  describeInstalledBrowsers,
  type InstalledBrowser,
} from "./core/browser-http.js";
export {
  captureFromRunningBrowser,
  type BrowserCaptureResult,
} from "./core/browser-capture.js";
export { createGateway, type GatewayHandle, type GatewayOptions } from "./gateway/server.js";
export { parseCookieString, serializeCookies, mergeCookies } from "./core/cookies.js";
export { http, assertOk, DEFAULT_UA, type HttpOptions } from "./core/http.js";
export { sseEvents, lineEvents, readText } from "./core/sse.js";
export { sleep, sessionHome, sessionsFile } from "./core/config.js";

import { UnknownProviderError, NotLoggedInError } from "./core/errors.js";
import { resolveTarget } from "./core/registry.js";
import { loadSession, saveSession } from "./core/session-store.js";
import type { ChatMessage, ChatOptions, ChatChunk } from "./core/types.js";
import { interactiveLogin } from "./core/login.js";

/**
 * Stream a chat against any provider, launching the interactive browser login
 * when no session is stored yet (requires a display or headful environment).
 */
export async function* chatStream(
  model: string,
  messages: ChatMessage[],
  opts: ChatOptions & { autoLogin?: boolean } = {},
): AsyncGenerator<ChatChunk> {
  const target = resolveTarget(model);
  if (!target) throw new UnknownProviderError(model);
  const pid = target.provider.id;
  let auth = await loadSession(pid);
  if (!auth && target.provider.captureNoBrowser) auth = await target.provider.captureNoBrowser();
  if (!auth && opts.autoLogin === true) auth = await interactiveLogin(target.provider);
  if (!auth) throw new NotLoggedInError(pid);
  for await (const chunk of target.provider.chat(auth, messages, opts)) yield chunk;
}

/** Non-streaming helper. Returns accumulated text. */
export async function chatOnce(
  model: string,
  messages: ChatMessage[],
  opts: ChatOptions & { autoLogin?: boolean } = {},
): Promise<string> {
  let text = "";
  for await (const chunk of chatStream(model, messages, opts)) text += chunk.content ?? "";
  return text;
}

/** Ensure a session exists; returns updated AuthData (re-login when expired or missing). */
export async function ensureSession(model: string, opts: { headless?: boolean } = {}): Promise<NonNullable<ReturnType<typeof loadSession>>> {
  const target = resolveTarget(model);
  if (!target) throw new UnknownProviderError(model);
  let auth = await loadSession(target.provider.id);
  if (auth) {
    try {
      await target.provider.validate(auth);
      return auth;
    } catch {
      // fall through to re-login
    }
  }
  if (target.provider.captureNoBrowser) {
    auth = await target.provider.captureNoBrowser();
  } else {
    auth = await interactiveLogin(target.provider, { headless: opts.headless });
  }
  await saveSession(auth!);
  return auth!;
}

export type { AuthData, ProviderDefinition } from "./core/types.js";
