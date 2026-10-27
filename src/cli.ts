#!/usr/bin/env node
/**
 * websession CLI
 *   websession login <provider>   capture a session via browser login
 *   websession list               show available providers
 *   websession status             show saved sessions (+ probe each)
 *   websession models [provider]  list models for the gateway
 *   websession serve              run an OpenAI-compatible local gateway
 *   websession call <model>       one-shot chat against a provider
 *   websession logout [provider]  forget a session
 *   websession doctor             diagnose config / sessions
 */
import { Command } from "commander";
import * as p from "@clack/prompts";
import { providers, providerIds, getProvider, listModels } from "./core/registry.js";
import { loadSession, removeSession, listSessions, sessionOverview, saveSession } from "./core/session-store.js";
import { interactiveLogin } from "./core/login.js";
import { parseCookieString } from "./core/cookies.js";
import { createGateway } from "./gateway/server.js";
import { AuthExpiredError, NotLoggedInError, UnknownProviderError, WebsessionError } from "./core/errors.js";

const pkg = { version: "0.1.0" };

const program = new Command();
program
  .name("websession")
  .description("Use AI chat websites as an OpenAI-compatible local API.")
  .version(pkg.version, "-v, --version");

async function openLogin(providerId: string, opts: { headless?: boolean; cookie?: string; timeout?: string; keepOpen?: boolean }) {
  const provider = getProvider(providerId);
  if (!provider) throw new UnknownProviderError(providerId);

  const s = p.spinner();
  s.start(`Launching browser for ${provider.name}…`);
  try {
    if (opts.cookie) {
      const cookies = parseCookieString(opts.cookie);
      const auth = { provider: providerId, origin: new URL(provider.loginUrl).origin, cookies, capturedAt: new Date().toISOString() };
      await saveSession(auth);
      s.stop(`Saved cookie session for ${providerId}. Validating…`);
      await provider.validate(auth);
      p.outro(`✓ ${providerId} session works.`);
      return;
    }
    const auth = await interactiveLogin(provider, {
      headless: opts.headless,
      onStep: (m) => s.message(m),
      keepOpen: opts.keepOpen,
    });
    await saveSession(auth);
    s.message("Session captured. Validating…");
    try {
      await provider.validate(auth);
      s.stop(`✓ Logged in to ${provider.name}`);
    } catch (err) {
      s.stop(`⚠ Captured a session for ${providerId} but the first probe failed: ${(err as Error).message}`);
    }
    p.outro(`Saved ~/.websession (${providerId}). Try: websession call ${providerId}`);
  } catch (err) {
    s.stop(`Login failed: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

program
  .command("login")
  .argument("[provider]", "provider id (see: websession list)")
  .option("-a, --all", "login to every implemented provider in sequence")
  .option("--headless", "login headless (only if session exists in browser profile)")
  .option("--cookie <string>", "skip the browser; pass a raw Cookie header string")
  .option("--timeout <seconds>", "max wait for login detection (default 900s)")
  .option("--keep-open", "don't close the browser after capture (debug)")
  .action(async (providerId: string | undefined, opts) => {
    const toc = () => {
      const rows = Object.values(providers).map((pr) => ({ value: pr.id, label: `${pr.id} — ${pr.name}${pr.beta ? "  (beta)" : ""}` }));
      return rows;
    };
    const anonymousLogin = async (id: string) => {
      const provider = getProvider(id);
      if (!provider?.captureNoBrowser) throw new Error(`provider ${id} has no anonymous capture`);
      const s = p.spinner();
      s.start(`capturing anonymous session for ${id}…`);
      const auth = await provider.captureNoBrowser();
      await saveSession(auth);
      try {
        await provider.validate(auth);
        s.stop(`✓ ${id}: session captured (no login required)`);
      } catch (err) {
        s.stop(`✓ ${id}: session captured, but probe failed: ${(err as Error).message}`);
      }
      p.outro(`Try: websession call ${id}`);
    };
    try {
      if (providerId) {
        const provider = getProvider(providerId);
        if (provider?.anonymous && provider.captureNoBrowser) {
          await anonymousLogin(providerId);
          return;
        }
      }
      if (opts.all) {
        for (const id of ["qwen", "zai", "deepseek"]) {
          if (getProvider(id)?.beta) continue;
          await openLogin(id, {});
        }
        return;
      }
      const target = providerId ?? (await p.select({ message: "Which provider?", options: toc() })) as string;
      await openLogin(target, opts);
    } catch (err) {
      if ((err as never as symbol)?.toString().includes("cancel")) return;
      p.log.error((err as Error).message || String(err));
      process.exitCode = 1;
    }
  });

program
  .command("list")
  .description("list providers and their status")
  .action(async () => {
    const saved = new Set(await listSessions());
    const rows: string[][] = [
      ["id", "name", "status", "models"],
    ];
    for (const pr of Object.values(providers)) {
      rows.push([pr.id, pr.name, saved.has(pr.id) ? "session saved" : pr.beta ? "not implemented" : "not logged in", String(pr.models.length)]);
    }
    const groups = Object.values(providers).reduce<Record<string, (string | number)[][]>>((acc, pr) => {
      acc[pr.id] = [["", pr.name, saved.has(pr.id) ? "✓ session saved" : pr.beta ? "(beta — coming)" : "— not logged in", pr.models.join(", ")]];
      return acc;
    }, {});
    for (const [id, [row]] of Object.entries(groups)) {
      p.log.info(`${id.padEnd(16)} ${String(row[1]).padEnd(34)} ${String(row[2])}`);
      p.log.step(`    models: ${row[3]}`);
    }
    void rows;
  });

program
  .command("status")
  .description("show saved sessions and probe validity")
  .action(async () => {
    const overview = await sessionOverview();
    if (!overview.length) {
      p.log.info("No sessions yet. Try: websession login qwen");
      return;
    }
    const s = p.spinner();
    for (const rec of overview) {
      const provider = getProvider(rec.provider);
      if (!provider) continue;
      s.start(`${rec.provider}: probing…`);
      try {
        const auth = await loadSession(rec.provider);
        if (auth) {
          await provider.validate(auth);
          s.stop(`✓ ${rec.provider} — session valid (captured ${rec.capturedAt})`);
        }
      } catch (err) {
        if (err instanceof AuthExpiredError) s.stop(`✗ ${rec.provider} — EXPIRED (${(err as Error).message})`);
        else s.stop(`? ${rec.provider} — probe error: ${(err as Error).message}`);
      }
    }
  });

program
  .command("models")
  .argument("[provider]", "filter to one provider")
  .action(async (filter?: string) => {
    for (const m of listModels()) {
      if (filter && m.provider !== filter) continue;
      console.log(m.id);
    }
  });

program
  .command("serve")
  .description("run OpenAI-compatible gateway (POST /v1/chat/completions)")
  .option("-p, --port <n>", "port", "8787")
  .option("-H, --host <addr>", "host", "127.0.0.1")
  .option("--auto-reauth", "reopen the browser automatically when a session expires")
  .option("--log-requests", "log one metadata line per request (no message content)")
  .action(async (opts) => {
    const gw = createGateway({
      port: parseInt(opts.port, 10),
      host: opts.host,
      autoReauth: Boolean(opts.autoReauth),
      logRequests: Boolean(opts.logRequests),
      onLog: (line) => p.log.info(line),
    });
    const s = p.spinner();
    s.start("starting gateway…");
    await gw.start();
    s.stop(`websession gateway at ${gw.url}  (OPENAI_BASE_URL=${gw.url}/v1)`);
    p.log.info(`examples:
  curl ${gw.url}/v1/chat/completions -H 'content-type: application/json' \\
       -d '{"model":"zai/glm-4.7","stream":true,"messages":[{"role":"user","content":"hi"}]}'
  OPENAI_BASE_URL=${gw.url}/v1 python -c "..."`);
    process.on("SIGINT", async () => {
      p.log.info("shutting down…");
      await gw.close().catch(() => {});
      process.exit(0);
    });
  });

program
  .command("call")
  .description("one-shot chat: websession call <provider|model> -p '…'")
  .argument("<model>", "provider id or model (see websession models)")
  .requiredOption("-p, --prompt <text>", "user prompt")
  .option("-s, --system <text>", "system message")
  .option("--no-stream", "print final text only")
  .action(async (model: string, opts) => {
    const target = getProvider(model);
    const provider = target ?? providers[model.split("/")[0] as never];
    const pid = provider?.id ?? model.split("/")[0];
    const modelId = provider?.defaultModel ?? model.split("/")[1] ?? "";
    const auth = await loadSession(pid);
    if (!auth) {
      p.log.error(`no session for '${pid}' — run: websession login ${pid}`);
      process.exitCode = 1;
      return;
    }
    const messages = [
      ...(opts.system ? [{ role: "system", content: opts.system }] : []),
      { role: "user", content: opts.prompt },
    ];
    try {
      for await (const chunk of provider.chat(
        auth,
        messages as never,
        { model: modelId, signal: new AbortController().signal } as never,
      )) {
        if (opts.stream !== false) process.stdout.write(chunk.content ?? "");
        else if (chunk.content) process.stdout.write(chunk.content);
      }
      process.stdout.write("\n");
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        p.log.error(err.message);
        process.exitCode = 1;
      } else if (err instanceof WebsessionError) {
        p.log.error(err.message);
        process.exitCode = 1;
      } else throw err;
    }
  });

program
  .command("logout")
  .argument("[provider]", "provider id — omit for all")
  .action(async (providerId?: string) => {
    const targets = providerId ? [providerId] : await listSessions();
    for (const t of targets) {
      await removeSession(t);
      p.log.info(`removed session: ${t}`);
    }
    void providerIds;
  });

program
  .command("doctor")
  .action(async () => {
    p.log.info(`websession doctor
  - node: ${process.version}
  - home: WEBSESSION_HOME=${process.env.WEBSESSION_HOME ?? "(default)"}
  - providers: ${providerIds().join(", ")}`);
    const overview = await sessionOverview();
    if (!overview.length) p.log.warn("no sessions saved yet");
    for (const rec of overview) p.log.info(`  ${rec.provider}: captured ${rec.capturedAt}`);
    p.log.info("implementations marked beta are still landing");
    void NotLoggedInError;
  });

program.parseAsync(process.argv).catch((err: Error) => {
  p.log.error(err.message || String(err));
  process.exit(1);
});
