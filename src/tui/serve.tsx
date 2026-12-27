import { useCallback, useState } from "react";
import { Box, Text, useInput } from "ink";
import { createDaemon, type DaemonHandle } from "../daemon/index.js";
import { TUI } from "./theme.js";
import { Spinner } from "./spinner.js";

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

  const toggle = useCallback(async () => {
    if (busy) return;
    setError(undefined);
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
      const g = await createDaemon({
        host: "127.0.0.1",
        logLevel: "info",
        logRequests: true,
        onLog: (l) => setLines((prev) => [...prev.slice(-60), l]),
      });
      await g.start();
      setGw(g);
      onGateway(g);
      setLines((prev) => [
        ...prev.slice(-60),
        `${g.url}/v1 — OPENAI_BASE_URL ready`,
        `${g.url}/ui — aibridge dashboard (token: ${g.context.sessionToken.slice(0, 8)}…)`,
      ]);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  }, [busy, gw, onGateway]);

  useInput((_ch, key) => {
    if (key.return) void toggle();
    else if (key.escape && !busy) onBack();
  });

  return (
    <Box flexDirection="column">
      <Box gap={1}>
        <Text> </Text>
        <Text bold>aibridge gateway</Text>
        {busy ? <Spinner label={gw ? "stopping…" : "starting…"} /> : null}
        {gw ? <Text color={TUI.ok}>● live</Text> : error ? <Text color={TUI.bad}>✗ {error}</Text> : <Text dimColor>○ off</Text>}
        <Text dimColor>{gw ? " — ⏎ stops it" : " — ⏎ starts it"}</Text>
      </Box>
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
