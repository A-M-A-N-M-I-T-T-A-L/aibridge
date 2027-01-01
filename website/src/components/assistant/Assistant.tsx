import { useEffect, useRef, useState } from "react";
import { ArrowUp, MessageSquareText, Square, X } from "lucide-react";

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
  FALLBACK_UPSTREAM,
  OFFLINE_NOTE,
  StreamAborted,
  streamChat,
  probeUpstream,
  type ChatMsg,
  type Upstream,
} from "./upstream";

const SUGGESTIONS = [
  "How do I log in to DeepSeek?",
  "Which providers work without login?",
  "Show me a curl example",
] as const;

const MAX_TURNS = 12;

interface Msg {
  id: number;
  role: "user" | "assistant";
  content: string;
  note?: boolean;
}

const PANEL_CLASSES =
  "top-auto left-auto translate-x-0 translate-y-0 " +
  "bottom-[max(1rem,env(safe-area-inset-bottom))] right-[max(1rem,env(safe-area-inset-right))] " +
  "flex flex-col gap-0 p-0 rounded-lg border border-rule-2 bg-paper-pure shadow-xl outline-none " +
  "text-left " +
  "w-[min(calc(100%_-_2rem),420px)] max-w-[min(calc(100%_-_2rem),420px)] " +
  "h-[min(calc(100svh_-_2rem_-_var(--abp-kb,0px)),580px)] " +
  "duration-150";

let nextId = 1;

export default function Assistant() {
  const [open, setOpen] = useState(false);
  const [upstream, setUpstream] = useState<Upstream>(FALLBACK_UPSTREAM);
  const [connectingLocal, setConnectingLocal] = useState(false);
  const [localResult, setLocalResult] = useState<"connected" | "unavailable" | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");

  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const upstreamRef = useRef<Upstream>(FALLBACK_UPSTREAM);
  const messagesRef = useRef<Msg[]>([]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  upstreamRef.current = upstream;
  messagesRef.current = messages;

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 240);
    return () => window.clearTimeout(t);
  }, [open]);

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

  async function connectLocalGateway() {
    if (connectingLocal || busyRef.current) return;
    setConnectingLocal(true);
    setLocalResult(null);
    try {
      const found = await probeUpstream();
      if (found.state === "local") {
        setUpstream(found);
        upstreamRef.current = found;
        setLocalResult("connected");
      } else {
        setUpstream(FALLBACK_UPSTREAM);
        upstreamRef.current = FALLBACK_UPSTREAM;
        setLocalResult("unavailable");
      }
    } finally {
      setConnectingLocal(false);
    }
  }

  function usePublicFallback() {
    setUpstream(FALLBACK_UPSTREAM);
    upstreamRef.current = FALLBACK_UPSTREAM;
    setLocalResult(null);
  }

  useEffect(() => {
    if (open) return;
    abortRef.current?.abort();
  }, [open]);
  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (busy || open) {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
      if (nearBottom || busy) el.scrollTop = el.scrollHeight;
    }
  }, [messages, busy, open]);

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
      const up = upstreamRef.current;

      if (up.state === "none") {
        patchLast({ content: OFFLINE_NOTE, note: true });
        return;
      }

      const history: ChatMsg[] = messagesRef.current
        .filter((m) => m.role === "user" || !m.note)
        .slice(-MAX_TURNS)
        .filter((m) => m.content !== "" || m.role === "user")
        .map((m) => ({ role: m.role, content: m.content }));

      for await (const delta of streamChat(up, history, ctl.signal)) {
        acc += delta;
        patchLast({ content: acc });
      }
      if (acc === "") patchLast({ content: "The upstream returned no text. Try again." });
    } catch (err) {
      if (err instanceof StreamAborted) {
        patchLast({ content: acc, note: false });
      } else if (acc === "") {
        upstreamRef.current = { state: "none" };
        setUpstream({ state: "none" });
        patchLast({ content: OFFLINE_NOTE, note: true });
      } else {
        patchLast({
          content: `${acc}\nStream interrupted (${String(err).slice(0, 140)}). Text above is partial.`,
        });
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      abortRef.current = null;
    }
  }

  function send(text: string) {
    const trimmed = text.trim();
    if (trimmed === "" || busyRef.current) return;
    setDraft("");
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
    const next: Msg[] = [
      ...messagesRef.current.filter((m) => !(m.note && m.role === "assistant")),
      { id: nextId++, role: "assistant", content: "" },
    ];
    messagesRef.current = next;
    if (upstreamRef.current.state === "none") {
      setUpstream(FALLBACK_UPSTREAM);
      upstreamRef.current = FALLBACK_UPSTREAM;
    }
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

  const status = connectingLocal
    ? { label: "Checking gateway...", aria: "Checking for a local aibridge gateway" }
    : upstream.state === "local"
      ? {
          label: `Local gateway (${upstream.model})`,
          aria: "Local aibridge gateway is answering",
        }
      : upstream.state === "fallback"
        ? {
            label: "Public fallback",
            aria: "Using the public fallback model",
          }
        : { label: "Offline", aria: "No upstream available" };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <div data-abr-fab>
        <DialogTrigger asChild>
          <button
            type="button"
            aria-label="Open the aibridge assistant"
            title="Ask docs"
            className="key key--sm fixed bottom-[max(1.25rem,env(safe-area-inset-bottom))] right-[max(1.25rem,env(safe-area-inset-right))] z-40"
          >
            <MessageSquareText aria-hidden="true" className="size-4 text-signal" />
            <span>Ask docs</span>
          </button>
        </DialogTrigger>
      </div>

      <DialogContent
        data-abr-assistant
        showCloseButton={false}
        aria-describedby={undefined}
        className={PANEL_CLASSES}
      >
        <div className="flex items-center gap-2 border-b border-rule bg-paper-2 px-4 py-3">
          <DialogTitle className="font-display text-base font-semibold leading-none tracking-[-0.02em] text-ink">
            aibridge assistant
          </DialogTitle>
          <span aria-live="polite" className="sr-only">
            {status.aria}
          </span>
          <span className="ml-auto min-w-0 truncate pl-3 font-sans text-xs text-dim">
            {status.label}
          </span>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close assistant"
              className="size-9 rounded-md text-dim hover:bg-paper-3 hover:text-ink"
            >
              <X aria-hidden="true" className="size-4" />
            </Button>
          </DialogClose>
        </div>

        <div
          ref={scrollRef}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4"
        >
          <div className="mb-3 rounded-md border border-rule bg-paper-2 px-3 py-2.5 text-xs leading-[1.55] text-dim transition-colors duration-200">
            {upstream.state === "local" ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <strong className="font-medium text-ink">Connected locally:</strong>{" "}
                  answering via <code className="font-mono text-[11px] text-ink">127.0.0.1:8787</code> ({upstream.model}).
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={usePublicFallback}
                  disabled={busy}
                  className="h-7 rounded-md border-rule-2 bg-paper-pure px-2.5 font-display text-[11px] font-medium text-ink hover:border-signal hover:text-signal"
                >
                  Use public fallback
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <p className="m-0">
                  <strong className="font-medium text-ink">Optional local gateway:</strong>{" "}
                  Ask docs uses the public fallback by default, so opening it never asks for local-device access. Click below to use your own <code className="font-mono text-[11px] text-ink">aibridge serve</code> session on <code className="font-mono text-[11px] text-ink">127.0.0.1:8787</code> (your browser will ask permission; denying only skips local lookup).
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void connectLocalGateway()}
                    disabled={connectingLocal || busy}
                    className="h-7 rounded-md border-rule-2 bg-paper-pure px-2.5 font-display text-[11px] font-medium text-ink transition-colors hover:border-signal hover:text-signal"
                  >
                    {connectingLocal ? "Checking 127.0.0.1:8787…" : "Connect local gateway"}
                  </Button>
                  {localResult === "unavailable" ? (
                    <span className="text-[11px] text-dim">
                      No local gateway reached (or access denied). Staying on public fallback.
                    </span>
                  ) : null}
                </div>
              </div>
            )}
          </div>

          <div role="log" aria-label="Assistant transcript">
            {messages.length === 0 ? (
              <div className="mt-1 mb-4 flex flex-col items-start gap-2">
                <p className="mb-1 font-sans text-sm text-dim">
                  Ask anything about aibridge setup, providers, or the gateway API.
                </p>
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => send(s)}
                    disabled={busy}
                    className="w-fit cursor-pointer rounded-md border border-rule bg-paper px-3 py-2 text-left font-sans text-sm text-ink-2 transition-colors hover:border-signal hover:text-ink disabled:opacity-50"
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
                      className="max-w-[88%] self-end rounded-md border border-rule bg-wash px-3.5 py-2 text-sm leading-[1.6] text-ink animate-msg-in"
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
                        <span className="font-sans text-xs text-dim">Connecting...</span>
                      ) : null}
                      {m.note ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void onRetry()}
                          disabled={busy}
                          className="mt-2 h-8 rounded-md border-rule-2 bg-paper-pure px-3 font-display text-xs font-medium text-ink hover:border-signal hover:text-signal"
                        >
                          Retry
                        </Button>
                      ) : null}
                    </div>
                  ),
                )}
              </div>
            )}
          </div>
        </div>

        <form
          onSubmit={onSubmit}
          className="flex items-center gap-2 border-t border-rule bg-paper-2 px-3 py-3"
        >
          <Input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Ask the aibridge assistant…"
            aria-label="Message the aibridge assistant"
            autoComplete="off"
            spellCheck={false}
            className="h-11 flex-1 rounded-md border-rule-2 bg-paper-pure font-sans text-base text-ink sm:text-sm"
          />
          {busy ? (
            <Button
              type="button"
              onClick={stop}
              size="icon"
              aria-label="Stop the assistant"
              className="size-11 rounded-md bg-signal text-signal-ink hover:bg-signal/90"
            >
              <Square aria-hidden="true" className="size-3.5" />
            </Button>
          ) : (
            <Button
              type="submit"
              size="icon"
              aria-label="Send message"
              disabled={draft.trim() === ""}
              className="size-11 rounded-md bg-signal text-signal-ink hover:bg-signal/90 disabled:border disabled:border-rule disabled:bg-paper-3 disabled:text-dim"
            >
              <ArrowUp aria-hidden="true" className="size-4" />
            </Button>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
