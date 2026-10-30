import { render } from "ink";
import { App } from "./app.js";

/** Launch the interactive TUI (default `aibridge`, or `aibridge tui`). */
export async function runTui(): Promise<void> {
  if (!process.stdout.isTTY) {
    console.error("aibridge TUI needs an interactive terminal — try: aibridge login <provider> | aibridge list | aibridge serve | aibridge call");
    process.exitCode = 1;
    return;
  }
  const instance = render(<App />, { exitOnCtrlC: false });
  await instance.waitUntilExit();
  // fastify servers / undici keep-alive sockets can outlive ink's clean exit;
  // force-close so the shell prompt returns immediately.
  process.exit(process.exitCode ?? 0);
}
