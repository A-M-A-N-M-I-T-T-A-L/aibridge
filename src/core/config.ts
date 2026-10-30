import os from "node:os";
import path from "node:path";

/**
 * Root directory for stored sessions: `~/.aibridge`.
 * Override with the `AIBRIDGE_HOME` environment variable
 * (legacy `WEBSESSION_HOME` still honored).
 */
export function sessionHome(): string {
  const env = process.env["AIBRIDGE_HOME"] ?? process.env["WEBSESSION_HOME"];
  if (env && env.trim()) return path.resolve(env.trim());
  return path.join(os.homedir(), ".aibridge");
}

/** Path of the sessions store file. */
export function sessionsFile(): string {
  return path.join(sessionHome(), "sessions.json");
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}
