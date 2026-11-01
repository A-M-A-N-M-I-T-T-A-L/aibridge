/* The live wire: the gateway's own request log (src/gateway/server.ts logReq,
   one metadata line per request, no message content) running as a readout.
   Ten lines cycle one at a time, absolutely stacked in the window so nothing
   outside the window has a box of its own; it holds still until seen, pauses
   on hover and focus, and carries a visible pause control. */

interface Line {
  model: string;
  summary: string;
  status: string;
  detail: string;
  warn?: boolean;
}

const LINES: Line[] = [
  { model: 'zai/glm-4.7', summary: 'stream=true msgs=1 chars=4', status: '200', detail: 'stream ok provider=zai out=64c in 148ms' },
  { model: 'deepseek/deepseek-reasoner', summary: 'stream=false msgs=1 chars=4', status: '200', detail: 'ok provider=deepseek out=412c in 2.4s' },
  { model: 'qwen/qwen3.8-max', summary: 'stream=true msgs=1 chars=9', status: '200', detail: 'stream ok provider=qwen out=118c in 211ms' },
  { model: 'mimo/mimo-v2.5-pro', summary: 'stream=true msgs=1 chars=4', status: '200', detail: 'stream ok provider=mimo out=96c in 176ms' },
  { model: 'longcat/longcat-thinking', summary: 'stream=true msgs=2 chars=34', status: '200', detail: 'stream ok provider=longcat out=233c in 368ms' },
  { model: 'gemini/gemini-flash', summary: 'stream=true msgs=2 chars=41', status: '401', detail: 'login_required provider=gemini', warn: true },
  { model: 'kimi/kimi-research', summary: 'stream=false msgs=1 chars=4', status: '200', detail: 'ok provider=kimi out=74c in 240ms' },
  { model: 'grok/grok-chat-fast', summary: 'stream=true msgs=1 chars=4', status: '200', detail: 'stream ok provider=grok out=58c in 157ms' },
  { model: 'copilot/gpt-5', summary: 'stream=false msgs=1 chars=12', status: '200', detail: 'ok provider=copilot out=901c in 1.1s' },
  { model: 'chatgpt/gpt-5-6-thinking', summary: 'stream=true msgs=3 chars=88', status: '502', detail: 'retry_after_reauth_failed provider=chatgpt', warn: true },
];

function Row({ line, index }: { line: Line; index: number }) {
  return (
    <div className="flight-row" style={{ ['--i' as string]: index }}>
      <span className="f-method">POST</span>
      <span className="f-model">model={line.model}</span>
      <span className="f-detail">{line.summary}</span>
      <span className={line.warn ? 'f-status is-warn' : 'f-status'}>-&gt; {line.status}</span>
      <span className="f-detail">{line.detail}</span>
    </div>
  );
}

/** The live wire: one metadata line per request, as the gateway prints it. */
export default function FlightTicker() {
  return (
    <div className="wire" data-loop>
      <div className="wrap wire-inner">
        <div className="ticker-window">
          {LINES.map((line, i) => (
            <Row key={line.model} line={line} index={i} />
          ))}
        </div>
        <button className="loop-toggle" type="button" data-loop-toggle aria-pressed="true">
          pause
        </button>
      </div>
    </div>
  );
}
