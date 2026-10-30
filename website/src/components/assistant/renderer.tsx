import { Fragment, type ReactNode } from "react";

/**
 * Hand-rolled inline renderer for assistant replies — `code` ticks and
 * **bold** only; single newlines are preserved because the container is
 * whitespace-pre-wrap. No markdown dependency on purpose.
 */

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)/g;

function renderInline(text: string): ReactNode[] {
  if (text === "") return [];
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  INLINE.lastIndex = 0;
  while ((m = INLINE.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[1] !== undefined) {
      nodes.push(
        <code key={`c${key++}`} className="text-amber">
          {m[1].slice(1, -1)}
        </code>,
      );
    } else if (m[2] !== undefined) {
      nodes.push(
        <strong key={`b${key++}`} className="font-medium">
          {m[2].slice(2, -2)}
        </strong>,
      );
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function AssistantText({ text, streaming }: { text: string; streaming?: boolean }) {
  // split on newline for the paragraph pass, then let whitespace-pre-wrap
  // keep the single newlines honest
  const lines = text.split("\n");
  return (
    <div className="whitespace-pre-wrap break-words text-[13px] leading-[1.65] text-ink">
      {lines.map((line, i) => (
        <Fragment key={i}>
          {i > 0 ? "\n" : null}
          {renderInline(line)}
        </Fragment>
      ))}
      {streaming ? <span className="cursor" aria-hidden="true" /> : null}
    </div>
  );
}
