import { useCallback, useState } from "react";
import { Box, Text, useInput } from "ink";
import { loadConfig } from "../config/index.js";
import { createDaemon, type DaemonHandle } from "../daemon/index.js";
import { TUI } from "./theme.js";
import { Spinner } from "./spinner.js";

export async function openUrlInBrowser(url: string): Promise<void> {
  const { spawn } = await import("node:child_process");
  const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
}

export async function startDefaultDaemon(onLog?: (line: string) => void): Promise<DaemonHandle> {
  const config = await loadConfig();
  const g = await createDaemon({
    port: config.server.port || 8787,
    host: config.server.host || "127.0.0.1",
    config,
    logLevel: "info",
    logRequests: true,
    onLog,
  });
  await g.start();
  return g;
}

interface Props {
  areaRows: number;
  gateway: DaemonHandle | null;
  onBack: () => void;
  onGateway: (g: DaemonHandle | null) => void;
}

export function ServeScreen({ gateway, onBack, onGateway }: Props) {
  const [gw, setGw] = useState<DaemonHandle | null>(gateway);
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);

  const startAndLog = useCallback(async (): Promise<DaemonHandle> => {
    const g = await startDefaultDaemon((l) => setLines((prev) => [...prev.slice(-60), l]));
    setGw(g);
    onGateway(g);
    setLines((prev) => [
      ...prev.slice(-60),
      `${g.url}/v1 — OPENAI_BASE_URL ready`,
      `${g.url}/ui — aibridge dashboard (token: ${g.context.sessionToken.slice(0, 8)}…)`,
    ]);
    return g;
  }, [onGateway]);

  const toggle = useCallback(async () => {
    if (busy) return;
    setError(undefined);
    setNotice(undefined);
    if (gw) {
      setBusy(true);
      try {
        await gw.close();
      } catch {
        /* already gone */
      }
      setGw(null);
      onGateway(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    try {
      await startAndLog();
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  }, [busy, gw, onGateway, startAndLog]);

  const openUi = useCallback(async () => {
    if (busy) return;
    setError(undefined);
    setBusy(true);
    try {
      const target = gw ?? (await startAndLog());
      const uiUrl = `${target.url}/ui`;
      await openUrlInBrowser(uiUrl);
      setNotice(`opened ${uiUrl}`);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  }, [busy, gw, startAndLog]);

  useInput((ch, key) => {
    if (key.return) void toggle();
    else if (ch === "u") void openUi();
    else if (key.escape && !busy) onBack();
  });

  return (
    <Box flexDirection="column">
      <Box gap={1}>
        <Text> </Text>
        <Text bold>aibridge gateway</Text>
        {busy ? <Spinner label={gw ? "working…" : "starting…"} /> : null}
        {gw ? <Text color={TUI.ok}>● live</Text> : error ? <Text color={TUI.bad}>✗ {error}</Text> : <Text dimColor>○ off</Text>}
        <Text dimColor>{gw ? " — ⏎ stops · u opens /ui" : " — ⏎ starts · u starts & opens /ui"}</Text>
      </Box>
      {notice ? (
        <Box>
          <Text> </Text>
          <Text color={TUI.violet}>{notice}</Text>
        </Box>
      ) : null}
      {gw ? (
        <Box flexDirection="column" marginTop={0}>
          <Text> </Text>
          <Text dimColor> OPENAI_BASE_URL=</Text>
          <Text color={TUI.amber}> {gw.url}/v1</Text>
          <Text dimColor>
            {" "}
            curl {gw.url}/v1/chat/completions -d {'{"model":"longcat/longcat-chat","messages":[…]}'}
          </Text>
        </Box>
      ) : null}
      {lines.length ? (
        <Box flexDirection="column" marginTop={1}>
          <Text> </Text>
          <Text dimColor> requests (metadata only — content never logged):</Text>
          {lines.slice(-10).map((l, i, arr) => (
            <Text key={lines.length - 10 + i} color={i === arr.length - 1 ? TUI.amber : TUI.dim}>
              {"  · "}
              {l}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}
