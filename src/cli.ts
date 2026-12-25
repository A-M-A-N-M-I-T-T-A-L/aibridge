#!/usr/bin/env node
/**
 * aibridge CLI
 *   aibridge                    interactive TUI (that's the default)
 *   aibridge login <provider>   capture a session via browser login (--chrome = reuse real Chrome profile)
 *   aibridge list               show available providers
 *   aibridge status             show saved sessions (+ probe each)
 *   aibridge models [provider]  list models for the gateway
 *   aibridge serve              run an OpenAI-compatible local gateway
 *   aibridge call <model>       one-shot chat against a provider
 *   aibridge logout [provider]  forget a session
 *   aibridge doctor             diagnose config / sessions
 */
import { Command } from "commander";
import * as p from "@clack/prompts";
import { providers, providerIds, getProvider, listModels } from "./core/registry.js";
import { loadSession, removeSession, listSessions, sessionOverview, saveSession } from "./core/session-store.js";
import { interactiveLogin } from "./core/login.js";
import { parseCookieString } from "./core/cookies.js";
import { sessionHome } from "./core/config.js";
import { captureFromRunningBrowser } from "./core/browser-capture.js";
import { createGateway } from "./gateway/server.js";
import { createDaemon } from "./daemon/index.js";
import { AuthExpiredError, NotLoggedInError, UnknownProviderError, AibridgeError } from "./core/errors.js";
import { setCopilotPromptSink } from "./providers/copilot.js";
import { VERSION } from "./version.js";

// ─── oversized-response-header boot shim ─────────────────────────────────────
// Some providers (google) return response headers larger than Node's built-in
// fetch quota (undici 16KB default ⇒ UND_ERR_HEADERS_OVERFLOW). The budget is
// only settable at process start, so re-exec once with NODE_OPTIONS carrying a
// raised `--max-http-header-size`. No-op when the flag is already present.
const HEADER_FLAG = "--max-http-header-size=65536";
const alreadyRaised =
  process.env.AIBRIDGE_HEADERS_RAISED === "1" ||
  (process.env.NODE_OPTIONS ?? "").includes("max-http-header-size") ||
  process.execArgv.some((a) => a.startsWith("--max-http-header-size"));
if (!alreadyRaised) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AIBRIDGE_HEADERS_RAISED: "1",
    NODE_OPTIONS:
      (process.env.NODE_OPTIONS ?? "").trim() ? `${process.env.NODE_OPTIONS} ${HEADER_FLAG}` : HEADER_FLAG,
  };
  // defer the import so tooling that imports cli.ts as a module never re-spawns
  const { spawnSync } = await import("node:child_process");
  const res = spawnSync(process.execPath, process.argv.slice(1), { stdio: "inherit", env });
  process.exit(res.status ?? res.error ? 1 : 0);
}

const program = new Command();
program
  .name("aibridge")
  .description("Use AI chat websites as an OpenAI-compatible local API — run with no args for the interactive TUI.")
  .version(VERSION, "-v, --version")
  .action(async () => {
    const { runTui } = await import("./tui/index.js");
    await runTui();
  });

async function openLogin(providerId: string, opts: { headless?: boolean; cookie?: string; timeout?: string; keepOpen?: boolean; chrome?: boolean; /** port number, or `true` when `--from-chrome` was passed with no value */ fromChrome?: string | true }) {
  const provider = getProvider(providerId);
  if (!provider) throw new UnknownProviderError(providerId);

  const s = p.spinner();
  s.start(`Launching browser for ${provider.name}…`);
  try {
    if (opts.fromChrome !== undefined) {
      // Drive a throwaway tab in the running browser over CDP and call the
      // provider's own capture(page) — captures localStorage tokens as well as
      // httpOnly cookies. Works with Chrome, Brave and Chromium; cookies are
      // decrypted in-process so app-bound (v20) Google cookies work too.
      // `--from-chrome` with no value arrives as boolean `true` → default port.
      const port =
        opts.fromChrome === true || opts.fromChrome === undefined ? undefined : Number(opts.fromChrome);
      s.message(`Reading session from your running browser (${provider.loginUrl})…`);
      let captured;
      try {
        captured = await captureFromRunningBrowser(provider, port);
      } catch (err) {
        // CdpUnavailableError already carries the relaunch instructions;
        // provider capture errors (e.g. "not signed in") do not need them.
        const hint = (err as Error).message;
        s.stop(`Could not capture from the running browser`);
        p.log.error(hint);
        process.exitCode = 1;
        return;
      }
      const auth = captured.auth;
      await saveSession(auth);
      s.stop(
        `Captured ${captured.cookieCount} cookies${auth.token ? " + token" : ""} from the browser. Validating…`,
      );
      try {
        await provider.validate(auth);
        s.stop(`✓ ${providerId}: live browser session works (${captured.cookieCount} cookies).`);
      } catch (err) {
        s.stop(`⚠ captured a session for ${providerId} but the probe failed: ${(err as Error).message}`);
      }
      p.outro(`Saved ~/.aibridge (${providerId}). Try: aibridge call ${providerId}`);
      return;
    }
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
      useChromeProfile: opts.chrome === true,
      timeoutMs: opts.timeout ? parseInt(opts.timeout, 10) * 1000 : undefined,
    });
    await saveSession(auth);
    s.message("Session captured. Validating…");
    try {
      await provider.validate(auth);
      s.stop(`✓ Logged in to ${provider.name}`);
    } catch (err) {
      s.stop(`⚠ Captured a session for ${providerId} but the first probe failed: ${(err as Error).message}`);
    }
    p.outro(`Saved ~/.aibridge (${providerId}). Try: aibridge call ${providerId}`);
  } catch (err) {
    s.stop(`Login failed: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

program
  .command("login")
  .argument("[provider]", "provider id (see: aibridge list)")
  .option("-a, --all", "login to every implemented provider in sequence")
  .option("--headless", "login headless (only if session exists in browser profile)")
  .option("--chrome", "reuse your real Chrome profile (existing Google SSO = one click; close Chrome first)")
  .option("--cookie <string>", "skip the browser; pass a raw Cookie header string")
  .option("--from-chrome [port]", "capture from a running Chrome/Brave/Chromium over CDP (needs --remote-debugging-port)")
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
      // flows with terminal instructions (copilot device code) print through here:
      // each step renders as a finished spinner line, then the wait continues
      setCopilotPromptSink((line) => {
        s.stop(line);
        s.start("waiting for authorization… (code above; expires in ~15 min)");
      });
      let auth;
      try {
        auth = await provider.captureNoBrowser();
      } finally {
        setCopilotPromptSink(null);
      }
      await saveSession(auth);
      try {
        await provider.validate(auth);
        s.stop(`✓ ${id}: session captured (no login required)`);
      } catch (err) {
        s.stop(`✓ ${id}: session captured, but probe failed: ${(err as Error).message}`);
      }
      p.outro(`Try: aibridge call ${id}`);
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
        for (const pr of Object.values(providers)) {
          if (pr.beta || pr.anonymous || typeof pr.captureNoBrowser === "function") continue;
          await openLogin(pr.id, {});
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
      rows.push([pr.id, pr.name, saved.has(pr.id) ? "session saved" : pr.beta ? "beta — not logged in" : "not logged in", String(pr.models.length)]);
    }
    const groups = Object.values(providers).reduce<Record<string, (string | number)[][]>>((acc, pr) => {
      acc[pr.id] = [["", pr.name, saved.has(pr.id) ? "✓ session saved" : pr.beta ? "(beta — not logged in)" : "— not logged in", pr.models.join(", ")]];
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
      p.log.info("No sessions yet. Try: aibridge login qwen");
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
  .description("run the daemon: OpenAI API + control plane + web dashboard")
  .option("-p, --port <n>", "port", "8787")
  .option("-H, --host <addr>", "host", "127.0.0.1")
  .option("--auto-reauth", "reopen the browser automatically when a session expires")
  .option("--log-requests", "log one metadata line per request (no message content)")
  .option("--generate-key", "generate an API key on first run and require it on /v1")
  .action(async (opts) => startDaemon(opts));

program
  .command("start")
  .description("start the daemon (alias of serve, with --no-ui for headless)")
  .option("-p, --port <n>", "port", "4141")
  .option("-H, --host <addr>", "host", "127.0.0.1")
  .option("--no-ui", "headless mode (API only, no dashboard)")
  .option("--generate-key", "generate an API key on first run")
  // Commander's `--no-ui` surfaces as `ui: false`.
  .action(async (opts) => startDaemon({ ...opts, port: opts.port, noUi: opts.ui === false }));

program
  .command("open")
  .description("print / open the web dashboard URL")
  .option("-p, --port <n>", "port", "8787")
  .action(async (opts) => {
    const url = `http://127.0.0.1:${opts.port}/ui`;
    p.log.info(`web dashboard: ${url}`);
    p.log.info("Start it with `aibridge serve` if it isn't running.");
    try {
      const { spawn } = await import("node:child_process");
      const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
      const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
      spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
    } catch { /* printing the URL is enough */ }
  });

async function startDaemon(opts: { port: string; host?: string; logRequests?: boolean; generateKey?: boolean; noUi?: boolean }) {
  const daemon = await createDaemon({
    port: parseInt(opts.port, 10),
    host: opts.host ?? "127.0.0.1",
    logLevel: "info",
    logRequests: Boolean(opts.logRequests),
    generateKey: Boolean(opts.generateKey),
    noUi: Boolean(opts.noUi),
    onLog: (line) => p.log.info(line),
  });
  const s = p.spinner();
  s.start("starting webbridge daemon…");
  await daemon.start();
  s.stop(`webbridge at ${daemon.url}  (OPENAI_BASE_URL=${daemon.url}/v1)`);
  p.log.info(
    opts.noUi
      ? `headless mode: dashboard disabled (API + control REST/WS only)`
      : `dashboard: ${daemon.url}/ui   control token: ${daemon.context.sessionToken.slice(0, 12)}…`,
  );
  p.log.info(`examples:
  curl ${daemon.url}/v1/chat/completions -H 'content-type: application/json' \\
       -d '{"model":"longcat/longcat-chat","stream":true,"messages":[{"role":"user","content":"hi"}]}'
  OPENAI_BASE_URL=${daemon.url}/v1 python -c "..."`);
  const shutdown = async () => {
    p.log.info("shutting down…");
    await daemon.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

program
  .command("call")
  .description("one-shot chat: aibridge call <provider|model> -p '…'")
  .argument("<model>", "provider id or model (see aibridge models)")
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
      p.log.error(`no session for '${pid}' — run: aibridge login ${pid}`);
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
      } else if (err instanceof AibridgeError) {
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
    p.log.info(`aibridge doctor
  - node: ${process.version}
  - home: ${sessionHome()}${process.env.AIBRIDGE_HOME ? ` (AIBRIDGE_HOME=${process.env.AIBRIDGE_HOME})` : process.env.WEBSESSION_HOME ? ` (WEBSESSION_HOME=${process.env.WEBSESSION_HOME})` : " (default ~/.aibridge)"}
  - providers: ${providerIds().join(", ")}`);
    const overview = await sessionOverview();
    if (!overview.length) p.log.warn("no sessions saved yet");
    for (const rec of overview) p.log.info(`  ${rec.provider}: captured ${rec.capturedAt}`);
    p.log.info("implementations marked beta are still landing");
    void NotLoggedInError;
  });

program
  .command("tui")
  .description("open the interactive TUI (same as running aibridge with no args)")
  .action(async () => {
    const { runTui } = await import("./tui/index.js");
    await runTui();
  });

program.parseAsync(process.argv).catch((err: Error) => {
  p.log.error(err.message || String(err));
  process.exit(1);
});
