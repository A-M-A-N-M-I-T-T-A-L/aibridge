import { Fragment, type ReactNode } from "react";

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
        <code
          key={`c${key++}`}
          className="rounded bg-paper-2 px-1 py-0.5 font-mono text-[0.9em] text-ink"
        >
          {m[1].slice(1, -1)}
        </code>,
      );
    } else if (m[2] !== undefined) {
      nodes.push(
        <strong key={`b${key++}`} className="font-medium text-ink">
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
  const lines = text.split("\n");
  return (
    <div className="whitespace-pre-wrap break-words font-sans text-sm leading-[1.65] text-ink">
      {lines.map((line, i) => (
        <Fragment key={i}>
          {i > 0 ? "\n" : null}
          {renderInline(line)}
        </Fragment>
      ))}
      {streaming ? (
        <span aria-hidden="true" className="ml-0.5 inline-block h-3.5 w-1.5 bg-signal align-middle" />
      ) : null}
    </div>
  );
}
