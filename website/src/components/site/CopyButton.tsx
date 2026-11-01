import { useEffect, useRef, useState, type MouseEvent } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { cn } from "@/lib/utils";

interface Props {
  /** Visible label + aria-label fragment. */
  label?: string;
  /** Exact clipboard payload. When omitted, copies the nearest visible <pre>. */
  text?: string;
  className?: string;
}

/**
 * Copy-to-clipboard island. Swaps to an amber check state for 1.4s;
 * styling comes from the site `.copy-btn` class (copied state included).
 */
export default function CopyButton({ label = "copy", text, className }: Props) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  function onClick(e: MouseEvent<HTMLButtonElement>) {
    if (copied) return;
    const host = e.currentTarget.closest<HTMLElement>(".install, .code");
    const pre =
      host?.querySelector<HTMLElement>(".code-panel:not([hidden]) pre") ??
      host?.querySelector<HTMLElement>("pre");
    const payload = text ?? pre?.textContent ?? null;
    if (payload == null) return;

    navigator.clipboard
      .writeText(payload)
      .then(() => {
        setCopied(true);
        timer.current = window.setTimeout(() => setCopied(false), 1400);
      })
      .catch(() => {
        /* clipboard denied, stay silent, the button simply does nothing */
      });
  }

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Copy ${label} to clipboard`}
      className={cn("copy-btn", copied && "is-copied", className)}
    >
      {copied ? (
        <CheckIcon aria-hidden="true" className="size-3" />
      ) : (
        <CopyIcon aria-hidden="true" className="size-3 opacity-70" />
      )}
      <span aria-hidden="true">{copied ? "copied" : label}</span>
      <span className="sr-only" role="status">
        {copied ? "copied to clipboard" : ""}
      </span>
    </button>
  );
}
