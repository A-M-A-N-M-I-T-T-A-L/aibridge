/**
 * Encrypted credential vault (§11.1, §16).
 * AES-256-GCM at rest. Key sources, in order: AIBRIDGE_KEY (hex/base64),
 * OS keychain via optional `keytar`, AIBRIDGE_PASSPHRASE (scrypt), then a
 * 0600 local key file with an explicit warning. Files are always 0600.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { sessionHome } from "../core/config.js";
import type { Credential } from "../core/architecture-types.js";

export function vaultFile(): string {
  return path.join(sessionHome(), "vault.json");
}

function keyFile(): string {
  return path.join(sessionHome(), "vault.key");
}

interface VaultFile {
  version: 1;
  algorithm: "aes-256-gcm";
  iv: string;
  tag: string;
  data: string;
  keySource?: string;
}

async function atomicWriteFile(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

async function resolveKey(): Promise<{ key: Buffer; source: string; warning?: string }> {
  const envKey = process.env["AIBRIDGE_KEY"] ?? process.env["WEBBRIDGE_KEY"];
  if (envKey) {
    const key = /^[0-9a-f]{64}$/i.test(envKey) ? Buffer.from(envKey, "hex") : Buffer.from(envKey, "base64");
    if (key.length === 32) {
      return {
        key,
        source: process.env["AIBRIDGE_KEY"] ? "env:AIBRIDGE_KEY" : "env:legacy",
      };
    }
  }
  try {
    // @ts-expect-error optional dependency — resolved at runtime only when installed
    const mod = await import("keytar");
    const keytar = (mod as unknown as { default?: { getPassword(s: string, a: string): Promise<string | null>; setPassword(s: string, a: string, p: string): Promise<void> } }).default ?? mod as never;
    let stored = await (keytar as { getPassword(s: string, a: string): Promise<string | null> }).getPassword("aibridge", "vault-key");
    if (!stored) {
      stored = randomBytes(32).toString("hex");
      await (keytar as { setPassword(s: string, a: string, p: string): Promise<void> }).setPassword("aibridge", "vault-key", stored);
    }
    return { key: Buffer.from(stored, "hex"), source: "os-keychain" };
  } catch { /* keytar not installed — try passphrase / key file */ }

  const passphrase = process.env["AIBRIDGE_PASSPHRASE"] ?? process.env["WEBBRIDGE_PASSPHRASE"];
  if (passphrase) {
    const salt = createHash("sha256").update(sessionHome()).digest();
    return {
      key: scryptSync(passphrase, salt, 32),
      source: "passphrase:scrypt",
      warning: "Vault is protected by a passphrase stored in the environment; keep AIBRIDGE_PASSPHRASE safe.",
    };
  }

  try {
    const raw = await fs.readFile(keyFile(), "utf8");
    const key = Buffer.from(raw.trim(), "hex");
    if (key.length === 32) {
      return {
        key, source: "local-key-file",
        warning: "Vault key is a local 0600 file next to the credentials — anyone with this machine's home can read them. Use AIBRIDGE_KEY or an OS keychain for stronger protection.",
      };
    }
  } catch { /* generate below */ }
  const key = randomBytes(32);
  await atomicWriteFile(keyFile(), key.toString("hex"));
  return {
    key, source: "local-key-file",
    warning: "Generated a local 0600 vault key. For stronger protection set AIBRIDGE_KEY or install keytar.",
  };
}

export class Vault {
  private key?: Buffer;
  private source = "unknown";
  readonly warning?: string;

  async init(): Promise<this> {
    const resolved = await resolveKey();
    this.key = resolved.key;
    this.source = resolved.source;
    (this as { warning?: string }).warning = resolved.warning;
    return this;
  }

  get keySource(): string { return this.source; }

  async load(): Promise<Record<string, Credential>> {
    if (!this.key) await this.init();
    try {
      const raw = JSON.parse(await fs.readFile(vaultFile(), "utf8")) as VaultFile;
      if (raw.version !== 1 || raw.algorithm !== "aes-256-gcm") return {};
      const decipher = createDecipheriv("aes-256-gcm", this.key!, Buffer.from(raw.iv, "base64"));
      decipher.setAuthTag(Buffer.from(raw.tag, "base64"));
      const plain = Buffer.concat([decipher.update(Buffer.from(raw.data, "base64")), decipher.final()]);
      return JSON.parse(plain.toString("utf8")) as Record<string, Credential>;
    } catch {
      return {};
    }
  }

  async save(credentials: Record<string, Credential>): Promise<void> {
    if (!this.key) await this.init();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key!, iv);
    const plain = Buffer.from(JSON.stringify(credentials, null, 2), "utf8");
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const file: VaultFile = {
      version: 1,
      algorithm: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: encrypted.toString("base64"),
      keySource: this.source,
    };
    await atomicWriteFile(vaultFile(), JSON.stringify(file, null, 2));
  }

  async get(accountId: string): Promise<Credential | null> {
    return (await this.load())[accountId] ?? null;
  }

  async set(accountId: string, credential: Credential): Promise<void> {
    const all = await this.load();
    all[accountId] = credential;
    await this.save(all);
  }

  async delete(accountId: string): Promise<void> {
    const all = await this.load();
    delete all[accountId];
    await this.save(all);
  }

  async ids(): Promise<string[]> {
    return Object.keys(await this.load());
  }
}

export async function createVault(): Promise<Vault> {
  return new Vault().init();
}
