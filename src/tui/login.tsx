import { Box, Text } from "ink";
import { relaunchCommand } from "../core/chrome-cookies.js";
import { brandFor, TUI } from "./theme.js";
import { Spinner } from "./spinner.js";

interface Props {
  pid: string;
  name: string;
  loginUrl: string;
  anonymous?: boolean;
  running: boolean;
  lines: string[];
  result?: string;
  areaRows: number;
}

export function LoginScreen({ pid, name, loginUrl, anonymous, running, lines, result, areaRows }: Props) {
  const brand = brandFor(pid);
  const maxLines = Math.max(3, areaRows - 12);
  return (
    <Box flexDirection="column">
      <Box gap={1}>
        <Text> </Text>
        <Text color={brand.color} bold>{brand.glyph}</Text>
        <Text bold>login · {pid}</Text>
        <Text dimColor>— {name}</Text>
      </Box>
      <Text dimColor> login url: {loginUrl}</Text>
      <Text dimColor>
        {anonymous
          ? " anonymous provider — press ⏎ to capture a session with no browser required."
          : " reuses a tab in your running CDP browser when detected (otherwise opens a Chrome/Brave/Edge window)."}
      </Text>
      {anonymous ? null : (
        <Text dimColor>
          {` reuse your signed-in browser (--from-chrome): ${relaunchCommand(9222)}`}
        </Text>
      )}
      <Box marginTop={1} flexDirection="column">
        <Text> </Text>
        <Text dimColor> flow:</Text>
        {lines.slice(Math.max(0, lines.length - maxLines)).map((l, i) => (
          <Text key={i} dimColor>
            {"  › "}
            {l}
          </Text>
        ))}
      </Box>
      <Box marginTop={1} gap={1}>
        <Text> </Text>
        {running ? <Spinner label={anonymous ? "capturing anonymous session…" : "waiting for the login to complete…"} /> : null}
        {result ? <Text color={result.startsWith("✓") ? TUI.ok : result.startsWith("⚠") ? TUI.amber : TUI.bad}>{result}</Text> : null}
      </Box>
    </Box>
  );
}
