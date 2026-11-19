/**
 * Typed error model (ARCHITECTURE.md §17.1).
 *
 * Every failure in the bridge is normalized to a {@link BridgeError}, which
 * carries an HTTP status, a machine code, and a **recovery action** the TUI /
 * dashboard can turn into a button (Re-auth, Wait, Switch provider, Compact).
 * The legacy error classes remain the ones adapters throw; `mapToBridgeError`
 * translates them at the boundary so existing providers need no changes.
 */
import {
  AibridgeError,
  AuthExpiredError,
  NotLoggedInError,
  ProviderRequestError,
  UnknownProviderError,
} from "../core/errors.js";

export type BridgeErrorCode =
  | "AUTH_EXPIRED"
  | "AUTH_CHALLENGE_REQUIRED"
  | "RATE_LIMITED"
  | "QUOTA_EXHAUSTED"
  | "PROVIDER_DEGRADED"
  | "PROVIDER_UPSTREAM_ERROR"
  | "CONTEXT_TOO_LONG"
  | "UNSUPPORTED_MODALITY"
  | "TOOL_PROTOCOL_VIOLATION"
  | "CONTENT_FILTERED"
  | "CANCELLED"
  | "TIMEOUT"
  | "BAD_REQUEST"
  | "UNKNOWN_MODEL"
  | "INTERNAL";

export type RecoveryKind = "reauth" | "wait" | "switch-provider" | "compact" | "none";

export interface RecoveryAction {
  kind: RecoveryKind;
  label: string;
  providerId?: string;
  retryAfterMs?: number;
}

const DEFAULT_RECOVERY: Record<BridgeErrorCode, RecoveryAction> = {
  AUTH_EXPIRED: { kind: "reauth", label: "Re-authenticate" },
  AUTH_CHALLENGE_REQUIRED: { kind: "reauth", label: "Complete challenge in browser" },
  RATE_LIMITED: { kind: "wait", label: "Wait and retry" },
  QUOTA_EXHAUSTED: { kind: "wait", label: "Quota resets later" },
  PROVIDER_DEGRADED: { kind: "switch-provider", label: "Try another provider" },
  PROVIDER_UPSTREAM_ERROR: { kind: "switch-provider", label: "Retry / switch provider" },
  CONTEXT_TOO_LONG: { kind: "compact", label: "Compact conversation" },
  UNSUPPORTED_MODALITY: { kind: "switch-provider", label: "Route to a capable provider" },
  TOOL_PROTOCOL_VIOLATION: { kind: "none", label: "Tool protocol violation" },
  CONTENT_FILTERED: { kind: "none", label: "Content filtered" },
  CANCELLED: { kind: "none", label: "Cancelled" },
  TIMEOUT: { kind: "wait", label: "Timed out — retry" },
  BAD_REQUEST: { kind: "none", label: "Bad request" },
  UNKNOWN_MODEL: { kind: "none", label: "Unknown model" },
  INTERNAL: { kind: "none", label: "Internal error" },
};

export const HTTP_STATUS: Record<BridgeErrorCode, number> = {
  AUTH_EXPIRED: 401,
  AUTH_CHALLENGE_REQUIRED: 401,
  RATE_LIMITED: 429,
  QUOTA_EXHAUSTED: 429,
  PROVIDER_DEGRADED: 503,
  PROVIDER_UPSTREAM_ERROR: 502,
  CONTEXT_TOO_LONG: 400,
  UNSUPPORTED_MODALITY: 400,
  TOOL_PROTOCOL_VIOLATION: 422,
  CONTENT_FILTERED: 400,
  CANCELLED: 499,
  TIMEOUT: 504,
  BAD_REQUEST: 400,
  UNKNOWN_MODEL: 404,
  INTERNAL: 500,
};

export interface BridgeErrorOptions {
  providerId?: string;
  accountId?: string;
  requestId?: string;
  status?: number;
  retryAfterMs?: number;
  recovery?: Partial<RecoveryAction>;
  cause?: unknown;
  detail?: unknown;
}

/** The single error type surfaced by the control + OpenAI layers. */
export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  readonly status: number;
  readonly recovery: RecoveryAction;
  readonly providerId?: string;
  readonly accountId?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly detail?: unknown;

  constructor(code: BridgeErrorCode, message: string, opts: BridgeErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "BridgeError";
    this.code = code;
    this.status = opts.status ?? HTTP_STATUS[code];
    this.providerId = opts.providerId;
    this.accountId = opts.accountId;
    this.requestId = opts.requestId;
    this.retryAfterMs = opts.retryAfterMs;
    this.detail = opts.detail;
    this.recovery = {
      ...DEFAULT_RECOVERY[code],
      ...(opts.providerId ? { providerId: opts.providerId } : {}),
      ...(opts.retryAfterMs !== undefined ? { retryAfterMs: opts.retryAfterMs } : {}),
      ...(opts.recovery ?? {}),
    };
  }

  /** OpenAI-style error body, including the recovery hint as a non-standard field. */
  toOpenAI(): {
    error: { message: string; type: string; code: string; recovery: RecoveryAction };
  } {
    return {
      error: {
        message: this.message,
        type: "bridge_error",
        code: this.code.toLowerCase(),
        recovery: this.recovery,
      },
    };
  }

  /** Compact, log-safe representation. */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      status: this.status,
      message: this.message,
      providerId: this.providerId,
      accountId: this.accountId,
      requestId: this.requestId,
      recovery: this.recovery,
    };
  }
}

/** Normalize any thrown value into a BridgeError. */
export function mapToBridgeError(err: unknown, opts: BridgeErrorOptions = {}): BridgeError {
  if (err instanceof BridgeError) return err;
  if (err instanceof AuthExpiredError || err instanceof NotLoggedInError) {
    return new BridgeError("AUTH_EXPIRED", err.message, { ...opts, providerId: err.provider, cause: err });
  }
  if (err instanceof UnknownProviderError) {
    return new BridgeError("UNKNOWN_MODEL", err.message, { ...opts, providerId: err.provider, cause: err });
  }
  if (err instanceof ProviderRequestError) {
    const code = classifyProviderError(err);
    return new BridgeError(code, err.message, {
      ...opts,
      providerId: err.provider,
      status: err.status,
      detail: err.body,
      cause: err,
      ...(code === "RATE_LIMITED" || code === "QUOTA_EXHAUSTED"
        ? { recovery: { kind: "wait", label: "Wait and retry" } }
        : {}),
    });
  }
  if (err instanceof AibridgeError) {
    return new BridgeError("PROVIDER_UPSTREAM_ERROR", err.message, { ...opts, cause: err });
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/abort/i.test(message)) {
    return new BridgeError("CANCELLED", message, { ...opts, cause: err });
  }
  if (/timeout|timed out|ETIMEDOUT/i.test(message)) {
    return new BridgeError("TIMEOUT", message, { ...opts, cause: err });
  }
  return new BridgeError("INTERNAL", message, { ...opts, cause: err });
}

/** Map provider HTTP/body signals onto the typed code space (§12.3, §17). */
export function classifyProviderError(err: ProviderRequestError): BridgeErrorCode {
  const status = err.status ?? 0;
  const text = `${err.message} ${err.body ?? ""}`.toLowerCase();
  if (status === 401 || status === 403) return "AUTH_EXPIRED";
  if (status === 429 || /\b429\b/.test(text)) return /quota|daily|limit reached/.test(text) ? "QUOTA_EXHAUSTED" : "RATE_LIMITED";
  if (status === 451 || /sensitive|content filter|blocked by/.test(text)) return "CONTENT_FILTERED";
  if (/context.*(too long|length)|maximum.*context|token limit/.test(text)) return "CONTEXT_TOO_LONG";
  if (/captcha|challenge|cf_clearance|bot check|proof.of.work/.test(text)) return "AUTH_CHALLENGE_REQUIRED";
  if (/degraded|provider may have changed|unexpected shape/.test(text)) return "PROVIDER_DEGRADED";
  if (status >= 500) return "PROVIDER_UPSTREAM_ERROR";
  return "PROVIDER_UPSTREAM_ERROR";
}

export function retryAfterFrom(err: BridgeError): number | undefined {
  return err.retryAfterMs ?? err.recovery.retryAfterMs;
}
