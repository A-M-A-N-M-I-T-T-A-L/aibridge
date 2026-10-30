import { Box, Text } from "ink";
import { brandFor, TUI } from "./theme.js";
import { Spinner } from "./spinner.js";

interface Props {
  pid: string;
  name: string;
  loginUrl: string;
  running: boolean;
  lines: string[];
  result?: string;
  areaRows: number;
}

export function LoginScreen({ pid, name, loginUrl, running, lines, result, areaRows }: Props) {
  const brand = brandFor(pid);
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
        {" "}
        a browser window opens; complete the login there — we detect it and capture the session automatically.
      </Text>
      <Box marginTop={1} flexDirection="column">
        <Text> </Text>
        <Text dimColor> flow:</Text>
        {lines.slice(Math.max(0, lines.length - (areaRows - 12))).map((l, i) => (
          <Text key={i} dimColor>
            {"  › "}
            {l}
          </Text>
        ))}
      </Box>
      <Box marginTop={1} gap={1}>
        <Text> </Text>
        {running ? <Spinner label="waiting for the login to complete…" /> : null}
        {result ? <Text color={result.startsWith("✓") ? TUI.ok : result.startsWith("⚠") ? TUI.amber : TUI.bad}>{result}</Text> : null}
      </Box>
    </Box>
  );
}
