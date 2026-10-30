import { useEffect, useState } from "react";
import { Text } from "ink";
import { spinnerFrame, TUI } from "./theme.js";

export function Spinner({ label, tick = 0 }: { label?: string; tick?: number }) {
  const [f, setF] = useState(tick);
  useEffect(() => {
    const t = setInterval(() => setF((x) => x + 1), 90);
    return () => clearInterval(t);
  }, []);
  return (
    <Text color={TUI.amber}>
      {spinnerFrame(f)}
      {label ? ` ${label}` : ""}
    </Text>
  );
}
