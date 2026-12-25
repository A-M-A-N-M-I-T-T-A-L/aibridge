import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import CopyButton from "./CopyButton";
import { cn } from "@/lib/utils";

/* Code samples live in module constants because they contain literal { } and
   prebuilt highlight spans (t-signal / t-dim come from the site stylesheet). */
const curlCode = `$ <span class="t-signal">aibridge serve --port 8787</span>

$ curl -s <span class="t-signal">http://127.0.0.1:8787/v1/chat/completions</span> \\
    -H "authorization: bearer aibridge" \\
    -H "content-type: application/json" \\
    -d '{"model": "zai/glm-5.4",
         "messages": [{"role": "user", "content": "ping"}],
         "stream": true}'

<span class="t-dim">data: </span>{"id":"chatcmpl-zai-8f31","object":"chat.completion.chunk",
       "model":"zai/glm-5.4",
       "choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":null}]}
<span class="t-dim">data: </span>[DONE]`;

const pythonCode = `<span class="t-dim"># pip install openai, then point it at your own session</span>
<span class="t-signal">from</span> openai <span class="t-signal">import</span> OpenAI

client = OpenAI(
    base_url=<span class="t-signal">"http://127.0.0.1:8787/v1"</span>,
    api_key=<span class="t-signal">"aibridge"</span>,   <span class="t-dim"># any string; the gateway is local</span>
)

stream = client.chat.completions.create(
    model=<span class="t-signal">"deepseek/deepseek-chat"</span>,  <span class="t-dim"># provider/model, as listed</span>
    messages=[{"role": "user", "content": "ping"}],
    stream=True,
)
<span class="t-signal">for</span> chunk <span class="t-signal">in</span> stream:
    <span class="t-signal">print</span>(chunk.choices[0].delta.content <span class="t-signal">or</span> "", end=<span class="t-signal">""</span>)`;

const trigger =
  "h-auto cursor-pointer rounded-none flex-none px-0 pb-2 pt-1 mr-6 text-sm text-dim transition-colors hover:text-ink data-[state=active]:text-signal after:!bg-signal/40 data-[state=active]:after:!bg-signal focus-visible:outline-2 focus-visible:outline-signal focus-visible:outline-offset-2";

/** The "use it from anything" island: shadcn Tabs inside the site code window. */
export default function CodeTabs() {
  return (
    <div className="code" data-code-tabs>
      <Tabs defaultValue="curl" className="!gap-0">
        <div className="code-head">
          <TabsList
            variant="line"
            className="ml-0 h-8 flex-1 justify-start bg-transparent"
          >
            <TabsTrigger value="curl" className={cn(trigger)}>
              curl
            </TabsTrigger>
            <TabsTrigger value="python" className={cn(trigger)}>
              openai python
            </TabsTrigger>
          </TabsList>
          <CopyButton className="code-copy" />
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
      </Tabs>
    </div>
  );
}
