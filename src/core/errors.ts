export class AibridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Thrown when a stored session is no longer accepted by the provider. */
export class AuthExpiredError extends AibridgeError {
  provider: string;
  /** Original HTTP status / provider error text */
  detail?: string;

  constructor(provider: string, detail?: string) {
    super(`Session for '${provider}' is no longer valid${detail ? ` (${detail})` : ""}. Re-run: aibridge login ${provider}`);
    this.name = "AuthExpiredError";
    this.provider = provider;
    this.detail = detail;
  }
}

/** Thrown when no login has been captured yet. */
export class NotLoggedInError extends AibridgeError {
  provider: string;

  constructor(provider: string) {
    super(`No saved session for '${provider}'. Run: aibridge login ${provider}`);
    this.name = "NotLoggedInError";
    this.provider = provider;
  }
}

/** Non-auth provider request error (rate limit, bad request, upstream 5xx...). */
export class ProviderRequestError extends AibridgeError {
  provider: string;
  status?: number;
  body?: string;

  constructor(provider: string, message: string, status?: number, body?: string) {
    super(`[${provider}] ${message}`);
    this.name = "ProviderRequestError";
    this.provider = provider;
    this.status = status;
    this.body = body;
  }
}

export class UnknownProviderError extends AibridgeError {
  provider: string;
  constructor(provider: string) {
    super(`Unknown provider '${provider}'. Available: see "aibridge list"`);
    this.name = "UnknownProviderError";
    this.provider = provider;
  }
}
