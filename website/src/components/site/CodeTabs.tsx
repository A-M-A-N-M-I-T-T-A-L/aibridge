import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import CopyButton from "./CopyButton";
import { cn } from "@/lib/utils";

const curlCode = `$ <span class="t-signal">aibridge serve --port 8787</span>

$ curl -s <span class="t-signal">http://127.0.0.1:8787/v1/chat/completions</span> \\
    -H "authorization: bearer aibridge" \\
    -H "content-type: application/json" \\
    -d '{"model": "deepseek/deepseek-chat",
         "messages": [{"role": "user", "content": "ping"}],
         "stream": true}'

<span class="t-dim">data: </span>{"id":"chatcmpl-ds-8f31","object":"chat.completion.chunk",
       "model":"deepseek/deepseek-chat",
       "choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":null}]}
<span class="t-dim">data: </span>[DONE]`;

const pythonCode = `<span class="t-dim"># pip install openai, then point it at your local gateway</span>
<span class="t-signal">from</span> openai <span class="t-signal">import</span> OpenAI

client = OpenAI(
    base_url=<span class="t-signal">"http://127.0.0.1:8787/v1"</span>,
    api_key=<span class="t-signal">"aibridge"</span>,  <span class="t-dim"># any string; binds to 127.0.0.1</span>
)

stream = client.chat.completions.create(
    model=<span class="t-signal">"deepseek/deepseek-chat"</span>,
    messages=[{"role": "user", "content": "ping"}],
    stream=True,
)
<span class="t-signal">for</span> chunk <span class="t-signal">in</span> stream:
    <span class="t-signal">print</span>(chunk.choices[0].delta.content <span class="t-signal">or</span> "", end=<span class="t-signal">""</span>)`;

const keyTab =
  "h-11 flex-none cursor-pointer rounded-md border border-transparent px-4 font-display text-sm font-medium text-dim transition-colors hover:text-ink data-[state=active]:border-rule-2 data-[state=active]:bg-paper-pure data-[state=active]:text-ink data-[state=active]:shadow-sm after:hidden focus-visible:outline-2 focus-visible:outline-signal focus-visible:outline-offset-2";

/** Cobalt sunken keycap tray over a dark graphite code window. */
export default function CodeTabs() {
  return (
    <div data-code-tabs>
      <Tabs defaultValue="curl" className="!gap-0">
        <div className="code-tray">
          <TabsList className="h-auto gap-1 bg-transparent p-0">
            <TabsTrigger value="curl" className={cn(keyTab)}>
              curl
            </TabsTrigger>
            <TabsTrigger value="python" className={cn(keyTab)}>
              OpenAI Python
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="graphite code">
          <div className="code-head">
            <span className="code-label">
              <span className="sign">$</span>POST http://127.0.0.1:8787/v1/chat/completions
            </span>
            <CopyButton className="code-copy" onDark label="snippet" />
          </div>

          <TabsContent value="curl" className="code-panel outline-none">
            <pre>
              <code dangerouslySetInnerHTML={{ __html: curlCode }} />
            </pre>
          </TabsContent>

          <TabsContent value="python" className="code-panel outline-none">
            <pre>
              <code dangerouslySetInnerHTML={{ __html: pythonCode }} />
            </pre>
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
