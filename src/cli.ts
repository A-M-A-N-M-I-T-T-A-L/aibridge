#!/usr/bin/env node
/**
 * aibridge CLI
 *   aibridge                    interactive TUI (that's the default)
 *   aibridge login <provider>   capture a session via your installed browser or running CDP browser
 *   aibridge list               show available providers
 *   aibridge status             show saved sessions (+ probe each)
 *   aibridge models [provider]  list models for the gateway
 *   aibridge serve              run the daemon: OpenAI API + control plane + dashboard
 *   aibridge start              alias of serve (with --no-ui for headless)
 *   aibridge open               print / open the web dashboard URL
 *   aibridge call <model>       one-shot chat against a provider or provider/model
 *   aibridge logout [provider]  forget a session
 *   aibridge doctor             diagnose config, browsers, assets, and sessions
 */
import { Command } from "commander";
import * as p from "@clack/prompts";
import { providers, providerIds, getProvider, listModels, resolveTarget } from "./core/registry.js";
import { loadSession, removeSession, listSessions, sessionOverview, saveSession } from "./core/session-store.js";
import { interactiveLogin } from "./core/login.js";
import { parseCookieString } from "./core/cookies.js";
import { sessionHome } from "./core/config.js";
import { captureFromRunningBrowser } from "./core/browser-capture.js";
import { describeInstalledBrowsers } from "./core/browser-http.js";
import { CdpUnavailableError, findCdpPort } from "./core/chrome-cookies.js";
import { findLocalPowWasm } from "./providers/deepseek/pow.js";
import { createDaemon } from "./daemon/index.js";
import { AuthExpiredError, UnknownProviderError, AibridgeError } from "./core/errors.js";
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
  process.exit(res.error ? 1 : (res.status ?? 0));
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

async function validateSavedSession(
  providerId: string,
  provider: NonNullable<ReturnType<typeof getProvider>>,
  auth: Parameters<typeof saveSession>[0],
  summaryPrefix: string,
): Promise<void> {
  const s = p.spinner();
  s.start(`${summaryPrefix} Validating…`);
  try {
    await provider.validate(auth);
    s.stop(`✓ ${providerId}: session validated and ready.`);
  } catch (err) {
    s.stop(`⚠ Saved session for ${providerId}, but validation failed: ${(err as Error).message}`);
  }
}

async function openLogin(
  providerId: string,
  opts: {
    headless?: boolean;
    cookie?: string;
    timeout?: string;
    keepOpen?: boolean;
    chrome?: boolean;
    /** port number, or `true` when `--from-chrome` was passed with no value */
    fromChrome?: string | true;
  },
) {
  const provider = getProvider(providerId);
  if (!provider) throw new UnknownProviderError(providerId);

  const s = p.spinner();
  let spinning = false;
  const startSpin = (msg: string) => {
    s.start(msg);
    spinning = true;
  };
  const stopSpin = (msg: string) => {
    if (spinning) {
      s.stop(msg);
      spinning = false;
    } else {
      p.log.info(msg);
    }
  };

  try {
    // 1. Explicit CDP capture from a running Chrome/Brave/Edge/Chromium
    if (opts.fromChrome !== undefined) {
      const port =
        opts.fromChrome === true ? undefined : Number(opts.fromChrome);
      if (port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
        throw new AibridgeError(`Invalid CDP port: ${opts.fromChrome}`);
      }
      startSpin(`Connecting to your running browser (${provider.loginUrl})…`);
      let captured;
      try {
        captured = await captureFromRunningBrowser(provider, port);
      } catch (err) {
        stopSpin("Could not capture from the running browser");
        p.log.error((err as Error).message);
        process.exitCode = 1;
        return;
      }
      await saveSession(captured.auth);
      stopSpin(`Captured ${captured.cookieCount} cookies${captured.auth.token ? " + token" : ""} from the browser.`);
      await validateSavedSession(providerId, provider, captured.auth, "Checking session…");
      p.outro(`Saved session in ${sessionHome()} (${providerId}). Try: aibridge call ${providerId}`);
      return;
    }

    // 2. Explicit raw Cookie header import
    if (opts.cookie) {
      const cookies = parseCookieString(opts.cookie);
      if (!Object.keys(cookies).length) {
        throw new AibridgeError("No valid cookies found in --cookie string.");
      }
      const auth = {
        provider: providerId,
        origin: new URL(provider.loginUrl).origin,
        cookies,
        capturedAt: new Date().toISOString(),
      };
      await saveSession(auth);
      p.log.info(`Saved ${Object.keys(cookies).length} cookies for ${providerId}.`);
      await validateSavedSession(providerId, provider, auth, "Checking cookie session…");
      p.outro(`Saved session in ${sessionHome()} (${providerId}). Try: aibridge call ${providerId}`);
      return;
    }

    // 3. Smart auto-detect: if a debug-enabled browser is already open, reuse a tab in it
    if (!opts.chrome) {
      const cdpPort = await findCdpPort();
      if (cdpPort !== undefined) {
        const waitForSignIn = Boolean(process.stdout.isTTY);
        const ctrl = new AbortController();
        const onSigint = () => ctrl.abort();
        process.once("SIGINT", onSigint);
        startSpin(`Found a running browser on CDP port ${cdpPort} — checking ${provider.name}…`);
        let captured;
        let fallBackToWindow = false;
        try {
          captured = await captureFromRunningBrowser(provider, cdpPort, {
            waitForSignIn,
            loginTimeoutMs: waitForSignIn
              ? opts.timeout
                ? parseInt(opts.timeout, 10) * 1000
                : undefined
              : 5_000,
            onStep: (m) => {
              if (spinning) s.message(m);
              else p.log.info(m);
            },
            signal: ctrl.signal,
          });
        } catch (err) {
          if (err instanceof CdpUnavailableError) {
            stopSpin(`CDP port ${cdpPort} is unavailable — opening a browser window instead.`);
            fallBackToWindow = true;
          } else if (ctrl.signal.aborted) {
            stopSpin(`Cancelled ${provider.name} login.`);
            process.exitCode = 130;
            return;
          } else {
            stopSpin(`Could not capture ${provider.name} from browser on port ${cdpPort}`);
            p.log.error((err as Error).message);
            process.exitCode = 1;
            return;
          }
        } finally {
          process.off("SIGINT", onSigint);
        }
        if (!fallBackToWindow && captured) {
          await saveSession(captured.auth);
          stopSpin(`Captured ${captured.cookieCount} cookies${captured.auth.token ? " + token" : ""} from browser on port ${cdpPort}.`);
          await validateSavedSession(providerId, provider, captured.auth, "Checking session…");
          p.outro(`Saved session in ${sessionHome()} (${providerId}). Try: aibridge call ${providerId}`);
          return;
        }
      }
    }

    // 4. Interactive login using an installed Chromium browser (no Playwright download required)
    startSpin(`Launching browser for ${provider.name}…`);
    const auth = await interactiveLogin(provider, {
      headless: opts.headless,
      onStep: (m) => s.message(m),
      keepOpen: opts.keepOpen,
      useChromeProfile: opts.chrome === true,
      timeoutMs: opts.timeout ? parseInt(opts.timeout, 10) * 1000 : undefined,
    });
    await saveSession(auth);
    stopSpin(`Captured session for ${provider.name}.`);
    await validateSavedSession(providerId, provider, auth, "Checking session…");
    p.outro(`Saved session in ${sessionHome()} (${providerId}). Try: aibridge call ${providerId}`);
  } catch (err) {
    if (spinning) stopSpin(`Login failed: ${(err as Error).message}`);
    else p.log.error((err as Error).message);
    process.exitCode = 1;
  }
}

program
  .command("login")
  .argument("[provider]", "provider id (see: aibridge list)")
  .option("-a, --all", "login to every implemented provider in sequence")
  .option("--headless", "login headless (only if session exists in browser profile)")
  .option("--chrome", "reuse a snapshot of your Chrome profile (existing SSO may already be ready; close Chrome first)")
  .option("--cookie <string>", "skip the browser; pass a raw Cookie header string")
  .option("--from-chrome [port]", "capture from a running Chrome/Brave/Edge/Chromium over CDP (needs --remote-debugging-port)")
  .option("--timeout <seconds>", "max wait for login detection (default 900s)")
  .option("--keep-open", "don't close the browser after capture (debug)")
  .action(async (providerId: string | undefined, opts) => {
    const toc = () =>
      Object.values(providers).map((pr) => ({
        value: pr.id,
        label: `${pr.id} — ${pr.name}${pr.beta ? "  (beta)" : ""}`,
      }));

    const anonymousLogin = async (id: string) => {
      const provider = getProvider(id);
      if (!provider?.captureNoBrowser) throw new Error(`provider ${id} has no anonymous capture`);
      const s = p.spinner();
      let spinning = true;
      s.start(`capturing anonymous session for ${id}…`);
      // Flows with terminal instructions (Copilot device code) print through here:
      // each step renders as a finished spinner line, then the wait continues.
      setCopilotPromptSink((line) => {
        if (spinning) s.stop(line);
        else p.log.info(line);
        s.start("waiting for authorization… (code above; expires in ~15 min)");
        spinning = true;
      });
      let auth;
      try {
        auth = await provider.captureNoBrowser();
      } catch (err) {
        if (spinning) s.stop(`capture failed for ${id}: ${(err as Error).message}`);
        else p.log.error((err as Error).message);
        process.exitCode = 1;
        return;
      } finally {
        setCopilotPromptSink(null);
      }
      await saveSession(auth);
      try {
        await provider.validate(auth);
        s.stop(`✓ ${id}: session captured (no login required)`);
      } catch (err) {
        s.stop(`⚠ ${id}: session captured, but probe failed: ${(err as Error).message}`);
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
      const target = providerId ?? ((await p.select({ message: "Which provider?", options: toc() })) as string);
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
    for (const pr of Object.values(providers)) {
      const status = saved.has(pr.id)
        ? "✓ session saved"
        : pr.beta
          ? "(beta — not logged in)"
          : "— not logged in";
      p.log.info(`${pr.id.padEnd(16)} ${pr.name.padEnd(34)} ${status}`);
      p.log.step(`    models: ${pr.models.join(", ")}`);
    }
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
        } else {
          s.stop(`? ${rec.provider} — session file disappeared`);
        }
      } catch (err) {
        if (err instanceof AuthExpiredError) s.stop(`✗ ${rec.provider} — EXPIRED (${err.message})`);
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
  .option("--auto-reauth", "accepted for compatibility (daemon re-auth requires running 'aibridge login <provider>')")
  .option("--log-requests", "log one metadata line per request (no message content)")
  .option("--generate-key", "generate an API key on first run and require it on /v1")
  .action(async (opts) => startDaemon(opts));

program
  .command("start")
  .description("start the daemon (alias of serve, with --no-ui for headless)")
  .option("-p, --port <n>", "port", "8787")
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

async function startDaemon(opts: {
  port: string;
  host?: string;
  logRequests?: boolean;
  generateKey?: boolean;
  noUi?: boolean;
  autoReauth?: boolean;
}) {
  if (opts.autoReauth) {
    p.log.warn("Note: --auto-reauth is not yet active in daemon mode; re-run `aibridge login <provider>` when a session expires.");
  }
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
  s.start("starting aibridge daemon…");
  await daemon.start();
  s.stop(`aibridge at ${daemon.url}  (OPENAI_BASE_URL=${daemon.url}/v1)`);
  p.log.info(
    opts.noUi
      ? "headless mode: dashboard disabled (API + control REST/WS only)"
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
  .description("one-shot chat: aibridge call <provider|provider/model> -p '…'")
  .argument("<model>", "provider id or provider/model (see aibridge models)")
  .requiredOption("-p, --prompt <text>", "user prompt")
  .option("-s, --system <text>", "system message")
  .option("--thinking", "enable reasoning/thinking mode when supported")
  .option("--no-reasoning", "hide reasoning tokens (default prints dim to stderr)")
  .option("--no-stream", "buffer and print final text only")
  .action(async (model: string, opts) => {
    const target = resolveTarget(model);
    if (!target) {
      p.log.error(`unknown model or provider '${model}' — run: aibridge models`);
      process.exitCode = 1;
      return;
    }
    const { provider, model: modelId } = target;
    let auth = await loadSession(provider.id);
    if (!auth && provider.anonymous && provider.captureNoBrowser) {
      auth = await provider.captureNoBrowser();
      await saveSession(auth);
    }
    if (!auth) {
      p.log.error(`no session for '${provider.id}' — run: aibridge login ${provider.id}`);
      process.exitCode = 1;
      return;
    }
    const messages = [
      ...(opts.system ? [{ role: "system" as const, content: String(opts.system) }] : []),
      { role: "user" as const, content: String(opts.prompt) },
    ];
    const abort = new AbortController();
    const onSigint = () => abort.abort();
    process.once("SIGINT", onSigint);
    const dim = process.stderr.isTTY ? (t: string) => `\x1b[2m${t}\x1b[0m` : (t: string) => t;
    const showReasoning = opts.reasoning !== false;
    let wroteReasoning = false;
    let wroteContent = false;
    let bufferedContent = "";
    let bufferedReasoning = "";

    try {
      for await (const chunk of provider.chat(auth, messages, {
        model: modelId,
        ...(opts.thinking === true ? { thinking: true } : {}),
        signal: abort.signal,
      })) {
        if (chunk.reasoning && showReasoning) {
          if (opts.stream !== false) {
            process.stderr.write(dim(chunk.reasoning));
            wroteReasoning = true;
          } else {
            bufferedReasoning += chunk.reasoning;
          }
        }
        if (chunk.content) {
          if (opts.stream !== false) {
            if (wroteReasoning && !wroteContent) process.stderr.write("\n");
            process.stdout.write(chunk.content);
            wroteContent = true;
          } else {
            bufferedContent += chunk.content;
          }
        }
      }
      if (opts.stream === false) {
        if (bufferedReasoning && showReasoning) process.stderr.write(`${dim(bufferedReasoning)}\n`);
        process.stdout.write(bufferedContent);
      } else if (wroteReasoning && !wroteContent) {
        process.stderr.write("\n");
      }
      process.stdout.write("\n");
    } catch (err) {
      if (abort.signal.aborted) {
        process.exitCode = 130;
        return;
      }
      if (err instanceof AuthExpiredError || err instanceof AibridgeError) {
        p.log.error(err.message);
        process.exitCode = 1;
        return;
      }
      throw err;
    } finally {
      process.off("SIGINT", onSigint);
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
  });

program
  .command("doctor")
  .action(async () => {
    const browsers = describeInstalledBrowsers();
    const cdpPort = await findCdpPort();
    const wasmPath = findLocalPowWasm();
    const homeSource = process.env.AIBRIDGE_HOME
      ? ` (AIBRIDGE_HOME=${process.env.AIBRIDGE_HOME})`
      : process.env.WEBSESSION_HOME
        ? ` (WEBSESSION_HOME=${process.env.WEBSESSION_HOME})`
        : " (default ~/.aibridge)";
    const browserLine = browsers.length
      ? browsers.map((b) => `${b.name} (${b.path})`).join("; ")
      : "none found — install Chrome/Brave/Edge, set AIBRIDGE_BROWSER_EXECUTABLE, or use --cookie";
    const cdpLine = cdpPort !== undefined ? `detected on port ${cdpPort}` : "none detected on ports 9222-9224";
    const wasmLine = wasmPath ? `found (${wasmPath})` : "not found locally (will download on demand or set DEEPSEEK_WASM_PATH)";

    p.log.info(`aibridge doctor
  - node: ${process.version}
  - home: ${sessionHome()}${homeSource}
  - browsers: ${browserLine}
  - cdp: ${cdpLine}
  - deepseek wasm: ${wasmLine}
  - providers (${providerIds().length}): ${providerIds().join(", ")}`);
    const overview = await sessionOverview();
    if (!overview.length) p.log.warn("no sessions saved yet");
    for (const rec of overview) p.log.info(`  ${rec.provider}: captured ${rec.capturedAt}`);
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
