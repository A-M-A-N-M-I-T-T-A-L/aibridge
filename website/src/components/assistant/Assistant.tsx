import { useEffect, useRef, useState } from "react";
import { ArrowUp, Square } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { AssistantText } from "./renderer";
import {
  OFFLINE_NOTE,
  StreamAborted,
  streamChat,
  probeUpstream,
  type ChatMsg,
  type Upstream,
} from "./upstream";

const SUGGESTIONS = [
  "How do I log in to Qwen?",
  "Which providers work without login?",
  "Show me a curl example",
] as const;

const MAX_TURNS = 12; // user+assistant pairs sent upstream, keeps payloads small

interface Msg {
  id: number;
  role: "user" | "assistant";
  content: string;
  /** 'note' → offline note + retry · 'error' → partial + error line appended in content */
  note?: boolean;
}

const PANEL_CLASSES =
  "top-auto left-auto translate-x-0 translate-y-0 " +
  "bottom-[max(0.75rem,env(safe-area-inset-bottom))] right-[max(0.75rem,env(safe-area-inset-right))] " +
  "flex flex-col gap-0 p-0 rounded-none border-rule bg-paper-2 outline-none " +
  "text-left " +
  "w-[min(calc(100%_-_1.5rem),420px)] max-w-[min(calc(100%_-_1.5rem),420px)] " +
  "h-[min(calc(100svh_-_1.5rem_-_var(--abp-kb,0px)),600px)] " +
  "duration-150";

let nextId = 1;

export default function Assistant() {
  const [open, setOpen] = useState(false);
  const [upstream, setUpstream] = useState<Upstream | null>(null); // null = not probed yet
  const [messages, setMessages] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");

  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const upstreamRef = useRef<Upstream | null>(null);
  const messagesRef = useRef<Msg[]>([]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  upstreamRef.current = upstream;
  messagesRef.current = messages;

  /* focus the input once the panel animation has placed it (0.24s slide-up) */
  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 240);
    return () => window.clearTimeout(t);
  }, [open]);

  /* phones: lift the panel above the on-screen keyboard. The keyboard does
     not resize 100svh, so the visible gap (window minus visual viewport)
     becomes --abp-kb, which the panel geometry subtracts. */
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      document.documentElement.style.setProperty("--abp-kb", `${kb}px`);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      document.documentElement.style.removeProperty("--abp-kb");
    };
  }, []);

  /* probe the local gateway when the panel first opens */
  useEffect(() => {
    if (!open) return;
    if (upstreamRef.current !== null) return;
    let alive = true;
    (async () => {
      setUpstream(null); // keeps header in "scanning" state until resolved
      const found = await probeUpstream();
      if (!alive) return;
      setUpstream(found);
      upstreamRef.current = found;
    })();
    return () => {
      alive = false;
    };
  }, [open]);

  /* abort a running stream when the panel closes or the page unmounts */
  useEffect(() => {
    if (open) return;
    abortRef.current?.abort();
  }, [open]);
  useEffect(() => () => abortRef.current?.abort(), []);

  /* keep the transcript pinned to the newest content while streaming */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (busy || open) {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
      if (nearBottom || busy) el.scrollTop = el.scrollHeight;
    }
  }, [messages, busy]);

  const patchLast = (patch: Partial<Msg>) => {
    setMessages((prev) => {
      if (prev.length === 0) return prev;
      const copy = prev.slice();
      const last = copy[copy.length - 1]!;
      copy[copy.length - 1] = { ...last, ...patch };
      return copy;
    });
  };

  async function respond() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const ctl = new AbortController();
    abortRef.current = ctl;
    let acc = "";

    try {
      let up = upstreamRef.current;
      if (up === null) {
        up = await probeUpstream();
        setUpstream(up);
        upstreamRef.current = up;
      }

      if (up.state === "none") {
        patchLast({ content: OFFLINE_NOTE, note: true });
        return;
      }

      /* last user turn + completed assistant turns, oldest last */
      const history: ChatMsg[] = messagesRef.current
        .filter((m) => m.role === "user" || !m.note)
        .slice(-MAX_TURNS)
        .filter((m) => m.content !== "" || m.role === "user")
        .map((m) => ({ role: m.role, content: m.content }));

      for await (const delta of streamChat(up, history, ctl.signal)) {
        acc += delta;
        patchLast({ content: acc });
      }
      if (acc === "") patchLast({ content: "the upstream returned no text, try again" });
    } catch (err) {
      if (err instanceof StreamAborted) {
        patchLast({ content: acc, note: false });
      } else if (acc === "") {
        /* nothing streamed at all, neither upstream helped, degrade honestly */
        upstreamRef.current = { state: "none" };
        setUpstream({ state: "none" });
        patchLast({ content: OFFLINE_NOTE, note: true });
      } else {
        patchLast({
          content: `${acc}\nstream broke mid-answer (${String(err).slice(0, 140)}); what's above is partial.`,
        });
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      abortRef.current = null;
    }
  }

  /* messagesRef is mirrored in the render body above for stale-free reads */

  function send(text: string) {
    const trimmed = text.trim();
    if (trimmed === "" || busyRef.current) return;
    setDraft("");
    /* keep messagesRef in sync immediately: respond() reads the history
       synchronously, before React re-renders with the new turn. */
    const next: Msg[] = [
      ...messagesRef.current,
      { id: nextId++, role: "user", content: trimmed },
      { id: nextId++, role: "assistant", content: "" },
    ];
    messagesRef.current = next;
    setMessages(next);
    void respond();
  }

  async function onRetry() {
    if (busyRef.current) return;
    /* drop the offline note and force a fresh probe before answering again */
    const next: Msg[] = [
      ...messagesRef.current.filter((m) => !(m.note && m.role === "assistant")),
      { id: nextId++, role: "assistant", content: "" },
    ];
    messagesRef.current = next;
    setUpstream(null);
    upstreamRef.current = null;
    setMessages(next);
    void respond();
  }

  function onSubmit(e: { preventDefault(): void }) {
    e.preventDefault();
    send(draft);
  }

  function stop() {
    abortRef.current?.abort();
  }

  const status =
    upstream === null
      ? { label: "scanning…", dot: "bg-dim", aria: "scanning for an upstream" }
      : upstream.state === "local"
        ? {
            label: `local gateway · ${upstream.model}`,
            dot: "bg-signal",
            aria: "local aibridge gateway is answering",
          }
        : upstream.state === "fallback"
          ? {
              label: "public fallback",
              dot: "bg-ink-2",
              aria: "using the public fallback model",
            }
          : { label: "no model in reach", dot: "bg-dim", aria: "no upstream available" };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
      }}
    >
      {/* the entry point: a square signal block, no glow */}
      <div data-abr-fab>
        <DialogTrigger asChild>
          <Button
            aria-label="Open the aibridge assistant"
            title="aibridge assistant"
            className={cn(
              "fixed bottom-[max(1.25rem,env(safe-area-inset-bottom))] right-[max(1.25rem,env(safe-area-inset-right))] z-40 size-12 rounded-none border border-rule-2 bg-signal p-0 text-base text-signal-ink",
              "transition-colors duration-150 active:translate-y-px",
              "hover:bg-signal hover:text-signal-ink",
              "focus-visible:outline-signal focus-visible:outline-2 focus-visible:outline-offset-2",
            )}
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-none border border-signal/30"
            />
            <span aria-hidden="true" className="relative">
              ◆
            </span>
          </Button>
        </DialogTrigger>
      </div>

      <DialogContent
        data-abr-assistant
        showCloseButton={false}
        aria-describedby={undefined}
        className={PANEL_CLASSES}
      >
        {/* header */}
        <div className="flex items-center gap-2 border-b border-rule px-4 py-3">
          <DialogTitle className="font-mono text-sm font-medium text-ink">
            aibridge assistant
          </DialogTitle>
          <span
            aria-hidden="true"
            className={cn("ml-1 inline-block size-2 rounded-none", status.dot)}
          />
          <span aria-live="polite" className="sr-only">
            {status.aria}
          </span>
          <span className="ml-auto min-w-0 truncate pl-3 font-mono text-sm text-dim">
            {status.label}
          </span>
          <DialogClose asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Close assistant"
              className="size-10 text-dim hover:text-ink focus-visible:text-ink rounded-none"
            >
              <span aria-hidden="true" className="font-mono text-base leading-none">
                ×
              </span>
            </Button>
          </DialogClose>
        </div>

        {/* transcript */}
        <div ref={scrollRef} className="abp-scrollpane min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">
          <div role="log" aria-label="Assistant transcript">
            {messages.length === 0 ? (
              <div className="mt-2 mb-4 flex flex-col items-start gap-2">
                <p className="mb-1 font-mono text-sm text-dim">
                  ask me anything about aibridge.
                </p>
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => send(s)}
                    disabled={busy}
                    className="w-fit rounded-none border border-rule bg-transparent px-3 py-1.5 text-left font-mono text-sm text-dim transition-colors hover:border-rule-2 hover:text-ink disabled:opacity-50"
                  >
                    {s}
                  </button>
                ))}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {messages.map((m) =>
                  m.role === "user" ? (
                    <div
                      key={m.id}
                      className="max-w-[88%] self-end rounded-none border border-rule bg-paper-3 px-3 py-2 text-sm leading-[1.6] text-ink animate-msg-in"
                    >
                      {m.content}
                    </div>
                  ) : (
                    <div
                      key={m.id}
                      className={cn(
                        "max-w-[94%] self-start border-l-2 border-l-signal py-1 pl-3 pr-1 animate-msg-in",
                        m.content === "" && busy && "text-dim",
                      )}
                    >
                      <AssistantText
                        text={m.content}
                        streaming={busy && m === messages[messages.length - 1]}
                      />
                      {m.content === "" && busy && !m.note ? (
                        <span className="font-mono text-[12px] text-dim">connecting…</span>
                      ) : null}
                      {m.note ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void onRetry()}
                          disabled={busy}
                          className="mt-2 h-8 rounded-none border-rule bg-transparent px-2.5 font-mono text-sm text-signal hover:bg-transparent hover:text-ink focus-visible:text-signal"
                        >
                          retry
                        </Button>
                      ) : null}
                    </div>
                  ),
                )}
              </div>
            )}
          </div>
        </div>

        {/* composer */}
        <form
          onSubmit={onSubmit}
          className="flex items-center gap-2 border-t border-rule px-3 py-3"
        >
          <Input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="ask the aibridge assistant…"
            aria-label="Message the aibridge assistant"
            autoComplete="off"
            spellCheck={false}
            className="h-10 flex-1 rounded-none border-rule bg-transparent font-mono text-base text-ink selection:bg-signal/20 sm:text-sm"
          />
          {busy ? (
            <Button
              type="button"
              onClick={stop}
              size="icon"
              aria-label="Stop the assistant"
              className="size-10 rounded-none border border-rule-2 bg-signal text-signal-ink hover:bg-signal hover:text-signal-ink"
            >
              <Square aria-hidden="true" className="size-3.5" />
            </Button>
          ) : (
            <Button
              type="submit"
              size="icon"
              aria-label="Send message"
              disabled={draft.trim() === ""}
              className="size-10 rounded-none bg-signal text-signal-ink hover:bg-signal disabled:border-rule disabled:bg-paper-2 disabled:text-dim focus-visible:outline-signal focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <ArrowUp aria-hidden="true" className="size-4" />
            </Button>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
