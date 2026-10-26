/** Parse a raw Cookie header string ("a=b; c=d") into a map. */
export function parseCookieString(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0) {
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      if (k) out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

/** Serialize a cookie map into a Cookie header value. */
export function serializeCookies(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${typeof v === "string" && /[",;\s]/.test(v) ? encodeURIComponent(v) : v}`)
    .join("; ");
}

/**
 * Merge two cookie maps; entries with empty-string values delete the key.
 * Used when users pass extra cookies at login (`--cookie "datr=..."`).
 */
export function mergeCookies(base: Record<string, string>, extra: Record<string, string>): Record<string, string> {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (v === "") delete out[k];
    else out[k] = v;
  }
  return out;
}
