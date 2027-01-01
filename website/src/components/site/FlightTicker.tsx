/* Gateway log stream shapes (src/gateway/server.ts): one metadata line per
   request with zero invented latencies or message content. Pauses off-screen,
   on hover/focus, under reduced motion, and via the visible Pause keycap. */

interface Line {
  model: string;
  summary: string;
  status: string;
  detail: string;
  warn?: boolean;
}

const LINES: Line[] = [
  { model: "longcat/longcat-chat", summary: "stream=true msgs=1", status: "200", detail: "stream ok provider=longcat" },
  { model: "deepseek/deepseek-reasoner", summary: "stream=true msgs=2", status: "200", detail: "reasoning_content + content" },
  { model: "gemini/gemini-neon", summary: "stream=true msgs=2", status: "401", detail: "login_required provider=gemini", warn: true },
  { model: "claude/claude-sonnet-5", summary: "stream=true msgs=1", status: "200", detail: "stream ok provider=claude" },
  { model: "mimo/mimo-v2.6-pro", summary: "stream=true msgs=1", status: "200", detail: "stream ok provider=mimo" },
  { model: "grok/grok-chat-fast", summary: "stream=true msgs=1", status: "200", detail: "wss mgw stream ok" },
  { model: "mistral/mistral-large-latest", summary: "stream=true msgs=1", status: "200", detail: "json-patch stream ok" },
  { model: "meta/llama-4-maverick", summary: "stream=true msgs=1", status: "200", detail: "browser driver stream ok" },
];

function Row({ line, index }: { line: Line; index: number }) {
  return (
    <div className="flight-row" style={{ ["--i" as string]: index }}>
      <span className="f-method">POST</span>
      <span className="f-model">{line.model}</span>
      <span className="f-detail">{line.summary}</span>
      <span className={line.warn ? "f-status is-warn" : "f-status"}>{line.status}</span>
      <span className="f-detail">{line.detail}</span>
    </div>
  );
}

export default function FlightTicker() {
  return (
    <div className="wire" data-loop>
      <div className="wire-inner">
        <div className="ticker-window" aria-label="Sample gateway request log shapes">
          {LINES.map((line, i) => (
            <Row key={line.model} line={line} index={i} />
          ))}
        </div>
        <button className="loop-toggle" type="button" data-loop-toggle aria-pressed="false">
          Pause
        </button>
      </div>
    </div>
  );
}
