import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const base = (import.meta.env.BASE_URL ?? "/").replace(/\/+$/, "");

interface ScreenView {
  id: string;
  label: string;
  src: string;
  alt: string;
  caption: string;
}

const VIEWS: ScreenView[] = [
  {
    id: "overview",
    label: "Overview",
    src: `${base}/screens/dashboard-overview.png`,
    alt: "aibridge local dashboard overview in light mode showing provider counts, logged-in sessions, live activity charts, and the providers table with beta adapters listed last",
    caption: "Offline control dashboard at 127.0.0.1:8787/ui with live session health, token import, and beta providers sorted last.",
  },
  {
    id: "dark",
    label: "Dark mode",
    src: `${base}/screens/dashboard-overview-dark.png`,
    alt: "aibridge local dashboard overview in dark mode showing KPI cards, traffic charts, and session status",
    caption: "Full light, dark, and system theme parity bundled locally with zero CDN calls.",
  },
  {
    id: "chat",
    label: "AI Chat & tools",
    src: `${base}/screens/dashboard-chat.png`,
    alt: "aibridge multi-project chat workspace with auto routing, reasoning effort control, project threads, attachments, voice, and 24 built-in workspace tools",
    caption: "Multi-project assistant-ui chat with attachments, voice, auto routing, memory, skills, MCP, and 24 workspace tools including run_command.",
  },
];

const tabCls =
  "h-11 flex-none cursor-pointer rounded-md border border-transparent px-4 font-display text-sm font-medium text-dim transition-colors hover:text-ink data-[state=active]:border-rule-2 data-[state=active]:bg-paper-pure data-[state=active]:text-ink data-[state=active]:shadow-sm after:hidden focus-visible:outline-2 focus-visible:outline-signal focus-visible:outline-offset-2";

/** Interactive real-product showcase framed in Cobalt cut-corner chrome (no fake OS window dots). */
export default function ProductShowcase() {
  return (
    <div className="showcase">
      <Tabs defaultValue="overview" className="!gap-0">
        <div className="showcase-head">
          <div className="code-tray mb-0">
            <TabsList className="h-auto gap-1 bg-transparent p-0">
              {VIEWS.map((v) => (
                <TabsTrigger key={v.id} value={v.id} className={tabCls}>
                  {v.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <span className="showcase-url">127.0.0.1:8787/ui</span>
        </div>

        {VIEWS.map((v) => (
          <TabsContent key={v.id} value={v.id} className="outline-none">
            <figure className="cut showcase-frame">
              <div className="showcase-media">
                <img
                  src={v.src}
                  alt={v.alt}
                  width={1440}
                  height={900}
                  loading={v.id === "overview" ? "eager" : "lazy"}
                />
              </div>
              <figcaption className="showcase-caption">{v.caption}</figcaption>
            </figure>
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
