import { useEffect, useRef, useState, type MouseEvent } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { cn } from "@/lib/utils";

interface Props {
  label?: string;
  text?: string;
  onDark?: boolean;
  className?: string;
}

/** Tactile Cobalt copy keycap button. Copies `text` or the nearest visible <pre>. */
export default function CopyButton({ label = "Copy", text, onDark = false, className }: Props) {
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
    const host = e.currentTarget.closest<HTMLElement>(".install, [data-code-tabs], .code");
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
        /* clipboard denied */
      });
  }

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Copy ${label} to clipboard`}
      className={cn("copy-btn", onDark && "is-on-dark", copied && "is-copied", className)}
    >
      {copied ? (
        <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
      ) : (
        <CopyIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
      )}
      <span aria-hidden="true">{copied ? "Copied" : label}</span>
      <span className="sr-only" role="status">
        {copied ? "copied to clipboard" : ""}
      </span>
    </button>
  );
}
