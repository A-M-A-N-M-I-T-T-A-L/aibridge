/**
 * Core types for `aibridge`.
 *
 * A **provider** = one AI chat website turned into an OpenAI-compatible API.
 * Providers are added by implementing {@link ProviderDefinition} and registering
 * the definition in `src/core/registry.ts`.
 */

export type Role = "system" | "user" | "assistant";

export interface ChatMessage {
  role: Role;
  content: string;
}

export interface ChatOptions {
  /** Model name as known by the provider website (falls back to `defaultModel`) */
  model?: string;
  temperature?: number;
  /** Provider's built-in web search, when supported */
  webSearch?: boolean;
  /** Provider's reasoning/thinking mode, when supported */
  thinking?: boolean;
  /** Existing remote server-side conversation ID to continue, when supported */
  conversationId?: string;
  /** Existing remote parent message ID to branch/continue from, when supported */
  parentMessageId?: string | number | null;
  /** Preserve the remote conversation instead of deleting it when the turn ends */
  keepConversation?: boolean;
  signal?: AbortSignal;
  /** Provider-specific extras, passed through to the adapter */
  [extra: string]: unknown;
}

export interface ChatChunk {
  /** Generated text delta */
  content?: string;
  /** Reasoning/thinking delta, when the provider streams it */
  reasoning?: string;
  citations?: { title: string; url: string }[];
  /** Native remote conversation/message identifiers returned by the provider */
  session?: { conversationId: string; parentMessageId?: string | number | null };
  /** Present on the final chunk of some providers */
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export interface Citation {
  title: string;
  url: string;
}

/**
 * Minimal structural subset of a Playwright `Page`. Defines it here so the
 * SDK core does not need `playwright` as a typed dependency (it is imported
 * dynamically at runtime only when a GUI login is actually performed).
 */
export interface BrowserPage {
  url(): string;
  goto(url: string, opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle" }): Promise<unknown>;
  evaluate<T>(fn: (arg?: unknown) => T, arg?: unknown): Promise<T>;
  waitForTimeout(ms: number): Promise<void>;
  /** The owning context (Playwright Page) — used to read the FULL cookie jar; fakes may omit it. */
  context?(): {
    cookies?(url?: string): Promise<Array<{ name: string; expires: number }>>;
  };
}

/**
 * Captured login session for a provider. Everything needed to make
 * authenticated HTTP calls to the provider's own endpoints without a browser.
 */
export interface AuthData {
  /** Provider id this auth belongs to */
  provider: string;
  /** Origin the cookies/tokens apply to, e.g. "https://chat.qwen.ai" */
  origin: string;
  /** Cookie name -> value (only what was captured from the logged-in context) */
  cookies: Record<string, string>;
  /** Bearer token, when the provider uses header auth */
  token?: string;
  /** Extra stable headers required by the provider (user-agent, x-app-version, ...) */
  headers?: Record<string, string>;
  /** Provider-specific extras (device ids, csrf tokens, workspace ids, ...) */
  meta?: Record<string, unknown>;
  /** ISO timestamp of capture */
  capturedAt: string;
}

export interface ProviderDefinition<A extends AuthData = AuthData> {
  id: string;
  /** Human name, e.g. "Qwen (chat.qwen.ai)" */
  name: string;
  /** URL opened by `aibridge login` for the user to log in */
  loginUrl: string;
  /** Models exposed by the web UI (strings usable in `opts.model`) */
  models: readonly string[];
  defaultModel: string;
  notes?: string;
  /** Providers still under development in `aibridge` */
  beta?: boolean;
  /**
   * True when a usable session can be captured WITHOUT a browser
   * (device-token / anonymous endpoints). `aibridge login` will skip the
   * browser and call {@link captureNoBrowser} directly.
   */
  anonymous?: boolean;

  /**
   * Poll-based check performed while the user logs in through the browser.
   * Signals the CLI that we can capture now.
   */
  isLoggedIn(page: BrowserPage, auth: A | null): Promise<boolean>;
  /** Extract {@link AuthData} from a logged-in browser context. */
  capture(page: BrowserPage, auth: A | null): Promise<A>;
  /** Capture without a browser (anonymous providers only). */
  captureNoBrowser?(): Promise<A>;
  /** Cheap authenticated request; throws {@link AuthExpiredError} when the session is dead. */
  validate(auth: A): Promise<void>;
  /** Stream a chat completion as chunks (content and/or reasoning deltas). */
  chat(auth: A, messages: ChatMessage[], opts: ChatOptions): AsyncGenerator<ChatChunk>;
}

export interface ModelDescriptor {
  id: string;
  /** "qwen" */
  provider: string;
  /** "qwen3-max" */
  model: string;
  name: string;
  beta?: boolean;
}

export type { ChatMessage as Message };
