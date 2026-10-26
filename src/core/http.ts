import type { AuthData } from "./types.js";
import { serializeCookies } from "./cookies.js";
import { AuthExpiredError, ProviderRequestError } from "./errors.js";

export interface HttpOptions {
  auth?: AuthData | null;
  method?: string;
  /** JSON-serializable body; sets content-type: application/json */
  json?: unknown;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Default: true */
  cookies?: boolean;
  /** Override constructed user-agent */
  userAgent?: string;
}

/** Default UA — providers accept current Chrome; adapters may override. */
export const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Auth-aware fetch used by every provider adapter. */
export async function http(url: string, opts: HttpOptions = {}): Promise<Response> {
  const { auth } = opts;
  const headers: Record<string, string> = {
    accept: "*/*",
    "user-agent": opts.userAgent ?? auth?.headers?.["user-agent"] ?? DEFAULT_UA,
    ...(opts.headers ?? {}),
  };

  const authHeaders = auth?.headers ?? {};
  for (const [k, v] of Object.entries(authHeaders)) headers[k.toLowerCase()] ??= v;

  if (auth && opts.cookies !== false && Object.keys(auth.cookies).length) {
    headers["cookie"] = headers["cookie"] ?? serializeCookies(auth.cookies);
  }
  if (auth?.token && !headers["authorization"]) headers["authorization"] = `Bearer ${auth.token}`;

  let payload: string | Uint8Array | undefined;
  if (opts.json !== undefined) {
    payload = JSON.stringify(opts.json);
    headers["content-type"] ??= "application/json";
  } else if (opts.body !== undefined) {
    payload = opts.body;
    headers["content-type"] ??= "application/x-www-form-urlencoded";
  }

  const signal =
    opts.signal ??
    (opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : AbortSignal.timeout(180_000));

  return fetch(url, {
    method: opts.method ?? (payload !== undefined ? "POST" : "GET"),
    headers,
    body: payload as never,
    signal,
    // Node 20+ fetch: keep taps so Set-Cookie flows don't surprise us
    redirect: "follow",
  });
}

/** Throw typed errors for non-OK provider responses. */
export async function assertOk(resp: Response, providerId: string): Promise<void> {
  if (resp.ok) return;
  const body = await resp.text().catch(() => "");
  if (resp.status === 401 || resp.status === 403) {
    throw new AuthExpiredError(providerId, `${resp.status} ${body.slice(0, 300)}`);
  }
  throw new ProviderRequestError(providerId, `HTTP ${resp.status}: ${body.slice(0, 500)}`, resp.status, body);
}

/** Escape a JSON string for embedding in generated JSON strings. */
export function jsonSafe(value: unknown): string {
  return JSON.stringify(value)
    .replace(/[\\"]/g, "\\$&");
}
