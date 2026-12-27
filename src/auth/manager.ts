/**
 * Auth manager + state machine (§11.3–11.4).
 * Tracks per-account state, silent refresh, keepalive, cookie-rotation capture,
 * drift/degradation and re-auth events consumed by both UIs.
 */
import type {
  Credential,
  AuthStatus,
  AuthState,
  ProviderAdapter,
  ControlEvent,
  Cookie,
} from "../core/architecture-types.js";
import { getProvider } from "../core/registry.js";
import { legacyToAdapter } from "../providers/adapter-bridge.js";
import { Vault } from "./vault.js";
import { mapToBridgeError } from "../observability/errors.js";

export interface AccountState {
  accountId: string;
  providerId: string;
  state: AuthState;
  reason?: string;
  lastChecked: number;
  credential?: Credential;
}

export interface AuthManagerOptions {
  vault?: Vault;
  getAdapter?: (providerId: string) => ProviderAdapter | undefined;
  onEvent?: (event: ControlEvent) => void;
  keepaliveMs?: number;
}

const defaultAdapter = (providerId: string): ProviderAdapter | undefined => {
  const p = getProvider(providerId);
  return p ? legacyToAdapter(p) : undefined;
};

/** Parse Set-Cookie headers into a cookie map and merge into a credential. */
export function applySetCookies(cred: Credential, headers: Headers | Record<string, string | string[]>): Credential {
  let lines: string[] = [];
  if (headers instanceof Headers) {
    lines = headers.getSetCookie?.() ?? (headers.get("set-cookie") ? [headers.get("set-cookie")!] : []);
  } else {
    const raw = headers["set-cookie"] ?? headers["Set-Cookie"];
    lines = Array.isArray(raw) ? raw : raw ? [raw] : [];
  }
  if (!lines.length) return cred;
  const cookies = new Map((cred.cookies ?? []).map((c) => [c.name, { ...c }]));
  for (const line of lines) {
    const [pair, ...attrs] = line.split(";").map((s) => s.trim());
    const eq = pair!.indexOf("=");
    if (eq < 1) continue;
    const name = pair!.slice(0, eq);
    const value = pair!.slice(eq + 1);
    const attrText = attrs.join(";");
    if (!value || /expires=Thu, 01 Jan 1970|\bmax-age=0\b/i.test(attrText)) { cookies.delete(name); continue; }
    const prior = cookies.get(name) ?? { name, value };
    const expiresAttr = attrs.find((a) => /^expires=/i.test(a));
    const cookie: Cookie = {
      ...prior,
      value,
      httpOnly: attrs.some((a) => /^httponly$/i.test(a)),
      secure: attrs.some((a) => /^secure$/i.test(a)),
      ...(expiresAttr ? { expires: Date.parse(expiresAttr.slice(8)) } : {}),
    };
    cookies.set(name, cookie);
  }
  return { ...cred, cookies: [...cookies.values()] };
}

export class AuthManager {
  private readonly vault: Vault;
  private readonly getAdapter: (providerId: string) => ProviderAdapter | undefined;
  private readonly onEvent?: (event: ControlEvent) => void;
  private readonly states = new Map<string, AccountState>();
  private keepaliveTimer?: NodeJS.Timeout;

  constructor(private readonly opts: AuthManagerOptions = {}) {
    this.vault = opts.vault ?? new Vault();
    this.getAdapter = opts.getAdapter ?? defaultAdapter;
    this.onEvent = opts.onEvent;
  }

  async init(): Promise<this> {
    await this.vault.init();
    const creds = await this.vault.load();
    for (const [id, cred] of Object.entries(creds)) {
      this.states.set(id, { accountId: id, providerId: cred.providerId, state: "ACTIVE", lastChecked: Date.now(), credential: cred });
    }
    if (this.opts.keepaliveMs) this.startKeepalive(this.opts.keepaliveMs);
    return this;
  }

  private emit(type: ControlEvent["type"], accountId: string, data: Record<string, unknown> = {}): void {
    const state = this.states.get(accountId);
    this.onEvent?.({
      type, at: Date.now(), accountId, providerId: state?.providerId,
      data: { state: state?.state, ...data },
    });
  }

  async register(credential: Credential, validateNow = true): Promise<AccountState> {
    const state: AccountState = {
      accountId: credential.accountId, providerId: credential.providerId,
      state: validateNow ? "CAPTURING" : "ACTIVE", lastChecked: Date.now(), credential,
    };
    this.states.set(state.accountId, state);
    await this.vault.set(state.accountId, credential);
    if (validateNow) await this.validate(state.accountId);
    return state;
  }

  get(accountId: string): AccountState | undefined {
    return this.states.get(accountId);
  }

  list(): AccountState[] {
    return [...this.states.values()];
  }

  /** Best-effort credential by provider (first ACTIVE account wins). */
  async credentialForProvider(providerId: string): Promise<Credential | null> {
    const candidates = this.list().filter((s) => s.providerId === providerId && s.state === "ACTIVE" && s.credential);
    return candidates[0]?.credential ?? null;
  }

  async validate(accountId: string): Promise<AuthStatus> {
    const state = this.states.get(accountId);
    if (!state?.credential) {
      return { state: "UNCONFIGURED", valid: false, reason: "no credential" };
    }
    const adapter = this.getAdapter(state.providerId);
    if (!adapter) {
      return { state: "DEGRADED", valid: false, reason: "no adapter" };
    }
    try {
      const result = await adapter.auth.validate(state.credential);
      state.state = result.state;
      state.reason = result.reason;
      state.lastChecked = Date.now();
      if (!result.valid) {
        this.emit("auth.expired", accountId, { reason: result.reason ?? "auth invalid", challenge: result.challenge });
      } else {
        this.emit("log", accountId, { level: "info", message: "auth validated", valid: true });
      }
      return result;
    } catch (err) {
      const mapped = mapToBridgeError(err, { providerId: state.providerId, accountId });
      state.state = mapped.code === "AUTH_CHALLENGE_REQUIRED" ? "CHALLENGED" : "EXPIRED";
      state.reason = mapped.message;
      state.lastChecked = Date.now();
      this.emit("auth.expired", accountId, { reason: mapped.message });
      return { state: state.state, valid: false, reason: mapped.message };
    }
  }

  /** A live request saw an expired session: try silent refresh, else flag re-auth. */
  async markExpired(accountId: string, reason?: string): Promise<boolean> {
    const state = this.states.get(accountId);
    if (!state?.credential) return false;
    state.state = "REFRESHING";
    state.reason = reason;
    const adapter = this.getAdapter(state.providerId);
    if (adapter?.auth.refresh) {
      try {
        const fresh = await adapter.auth.refresh(state.credential);
        state.credential = fresh;
        state.state = "ACTIVE";
        state.reason = undefined;
        await this.vault.set(accountId, fresh);
        this.emit("log", accountId, { level: "info", message: "silent refresh succeeded" });
        return true;
      } catch {
        /* fall through to EXPIRED */
      }
    }
    state.state = "EXPIRED";
    this.emit("auth.expired", accountId, { reason: reason ?? "session expired" });
    return false;
  }

  markDegraded(accountId: string, reason: string): void {
    const state = this.states.get(accountId);
    if (!state) return;
    state.state = "DEGRADED";
    state.reason = reason;
    this.emit("provider.degraded", accountId, { reason });
  }

  markChallenged(accountId: string, challenge: { kind: string; url?: string }): void {
    const state = this.states.get(accountId);
    if (!state) return;
    state.state = "CHALLENGED";
    state.reason = `challenge: ${challenge.kind}`;
    this.emit("auth.expired", accountId, { challenge });
  }

  disable(accountId: string): void {
    const s = this.states.get(accountId);
    if (s) { s.state = "DISABLED"; this.emit("log", accountId, { level: "info", message: "account disabled" }); }
  }

  enable(accountId: string): void {
    const s = this.states.get(accountId);
    if (s) { s.state = "ACTIVE"; this.emit("log", accountId, { level: "info", message: "account enabled" }); }
  }

  /** Persist rotated cookies from a provider response (§11.4). */
  async captureSetCookies(accountId: string, headers: Headers | Record<string, string | string[]>): Promise<void> {
    const state = this.states.get(accountId);
    if (!state?.credential) return;
    const updated = applySetCookies(state.credential, headers);
    if (JSON.stringify(updated.cookies) !== JSON.stringify(state.credential.cookies)) {
      state.credential = updated;
      await this.vault.set(accountId, updated);
    }
  }

  async remove(accountId: string): Promise<void> {
    this.states.delete(accountId);
    await this.vault.delete(accountId);
  }

  startKeepalive(intervalMs: number): () => void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = setInterval(() => {
      for (const s of this.list()) {
        if (s.state === "ACTIVE" || s.state === "DEGRADED") void this.validate(s.accountId);
      }
    }, Math.max(30_000, intervalMs));
    this.keepaliveTimer.unref?.();
    return () => { if (this.keepaliveTimer) clearInterval(this.keepaliveTimer); };
  }

  stop(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
  }
}
