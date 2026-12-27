import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Box, Text, useInput, useStdout } from "ink";
import type { ChatChunk, ChatMessage, ProviderDefinition } from "../core/types.js";
import { loadSession } from "../core/session-store.js";
import { NotLoggedInError } from "../core/errors.js";
import { brandFor, TUI, wrapText } from "./theme.js";
import { Spinner } from "./spinner.js";

interface Msg {
  role: "user" | "assistant";
  text: string;
  reasoning?: string;
  usage?: ChatChunk["usage"];
  error?: string;
  streaming?: boolean;
}

interface Props {
  provider: ProviderDefinition;
  initialModel?: string;
  onModelChange?: (model: string) => void;
  areaRows: number;
  onBack: () => void;
}

export function ChatScreen({ provider, initialModel, onModelChange, areaRows, onBack }: Props) {
  const { stdout } = useStdout();
  const columns = stdout.columns ?? 100;

  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [model, setModel] = useState<string>(initialModel ?? provider.defaultModel);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSel, setPickerSel] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);

  const openPicker = useCallback(() => {
    setPickerSel(Math.max(0, provider.models.indexOf(model)));
    setPickerOpen(true);
  }, [model, provider.models]);

  const bufRef = useRef({ content: "", reasoning: "" });
  const abortRef = useRef<AbortController | null>(null);
  const convoRef = useRef<Msg[]>([]);

  useEffect(() => {
    convoRef.current = msgs;
  }, [msgs]);

  // flush buffered deltas into the streaming message ~20×/s
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => {
      const b = bufRef.current;
      if (!b.content && !b.reasoning) return;
      bufRef.current = { content: "", reasoning: "" };
      setMsgs((prev) => {
        const last = prev[prev.length - 1];
        if (!last || last.role !== "assistant" || !last.streaming) return prev;
        return [
          ...prev.slice(0, -1),
          {
            ...last,
            text: last.text + b.content,
            reasoning: b.reasoning ? (last.reasoning ?? "") + b.reasoning : last.reasoning,
          },
        ];
      });
    }, 50);
    return () => clearInterval(t);
  }, [busy]);

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || busy) return;
      setInput("");
      if (text.startsWith("/")) {
        const [cmd, ...rest] = text.slice(1).split(/\s+/);
        const arg = rest.join(" ").trim();
        if (cmd === "back") onBack();
        else if (cmd === "clear") {
          setMsgs([]);
        } else if (cmd === "model") {
          if (arg) {
            setModel(arg);
            onModelChange?.(arg);
            setNotice(
              provider.models.includes(arg)
                ? `model → ${arg}`
                : `model → ${arg} (custom; known: ${provider.models.join(", ")})`,
            );
          } else {
            openPicker();
          }
        } else setNotice("commands: /model [id] · /clear · /back");
        return;
      }

      setNotice(undefined);
      const userMsg: Msg = { role: "user", text };
      setMsgs((prev) => [...prev, userMsg, { role: "assistant", text: "", streaming: true }]);
      setBusy(true);
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      let usage: ChatChunk["usage"];
      try {
        let auth = await loadSession(provider.id);
        if (!auth && provider.captureNoBrowser) auth = await provider.captureNoBrowser();
        if (!auth) throw new NotLoggedInError(provider.id);
        const history: ChatMessage[] = [...convoRef.current, userMsg].map((m) => ({
          role: m.role,
          content: m.text,
        }));
        for await (const chunk of provider.chat(auth, history, {
          model,
          signal: ctrl.signal,
        })) {
          if (chunk.content) bufRef.current.content += chunk.content;
          if (chunk.reasoning) bufRef.current.reasoning += chunk.reasoning;
          if (chunk.usage) usage = chunk.usage;
        }
      } catch (err) {
        const e = err as Error;
        const b = bufRef.current;
        bufRef.current = { content: "", reasoning: "" };
        setMsgs((prev) => {
          const last = prev[prev.length - 1];
          const base: Msg = last && last.role === "assistant" ? last : { role: "assistant", text: "" };
          return [
            ...prev.slice(0, -1),
            {
              ...base,
              role: "assistant",
              text: base.text + b.content,
              reasoning: b.reasoning ? (base.reasoning ?? "") + b.reasoning : base.reasoning,
              error: `${e.name}: ${e.message}`,
              usage,
              streaming: false,
            },
          ];
        });
        setBusy(false);
        abortRef.current = null;
        return;
      }
      // final flush (whatever arrived after the last 50 ms tick)
      const b = bufRef.current;
      bufRef.current = { content: "", reasoning: "" };
      setMsgs((prev) => {
        const last = prev[prev.length - 1];
        if (!last || last.role !== "assistant") return prev;
        return [
          ...prev.slice(0, -1),
          {
            ...last,
            text: last.text + b.content,
            reasoning: b.reasoning ? (last.reasoning ?? "") + b.reasoning : last.reasoning,
            usage: usage ?? last.usage,
            streaming: false,
          },
        ];
      });
      setBusy(false);
      abortRef.current = null;
    },
    [busy, model, provider, onBack, onModelChange, openPicker],
  );

  useInput((ch, key) => {
    if (pickerOpen) {
      if (key.upArrow) setPickerSel((s) => (s - 1 + provider.models.length) % provider.models.length);
      else if (key.downArrow) setPickerSel((s) => (s + 1) % provider.models.length);
      else if (key.return) {
        const chosen = provider.models[pickerSel] ?? model;
        setModel(chosen);
        onModelChange?.(chosen);
        setNotice(`model → ${chosen}`);
        setPickerOpen(false);
      } else if (key.escape || (key.ctrl && (ch === "c" || ch === "C"))) {
        setPickerOpen(false);
      }
      return;
    }
    if (key.ctrl && (ch === "c" || ch === "C")) {
      if (busy && abortRef.current) {
        abortRef.current.abort();
        return;
      }
      onBack();
      return;
    }
    if (key.ctrl && (ch === "m" || ch === "M")) {
      if (!busy) openPicker();
      return;
    }
    if (key.return) {
      void send(input);
      return;
    }
    if (key.backspace || key.delete) {
      setInput((s) => s.slice(0, -1));
      return;
    }
    if (key.escape) {
      if (!busy) onBack();
      return;
    }
    if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || key.tab || key.pageUp || key.pageDown) return;
    if (ch && !key.ctrl && !key.meta) setInput((s) => s + ch);
  });

  const width = Math.max(24, columns - 4);
  const pickerRows = pickerOpen ? Math.min(provider.models.length + 2, 10) : 0;
  return (
    <Box flexDirection="column" height={areaRows}>
      <Transcript msgs={msgs} provider={provider} model={model} width={width} budget={Math.max(4, areaRows - 4 - pickerRows)} busy={busy} />
      {pickerOpen ? (
        <Box flexDirection="column" borderStyle="single" borderColor={TUI.amber} paddingX={1}>
          <Text color={TUI.amber} bold>
            {`select model · ${provider.id} (↑↓ · ⏎ · esc)`}
          </Text>
          {provider.models.map((m, i) => (
            <Box key={m} gap={1}>
              <Text color={pickerSel === i ? TUI.amber : TUI.hairline}>{pickerSel === i ? "❯" : "·"}</Text>
              <Text color={pickerSel === i ? TUI.ink : TUI.dim} bold={pickerSel === i}>
                {m}
              </Text>
              {m === model ? <Text color={TUI.ok}>✓</Text> : null}
            </Box>
          ))}
        </Box>
      ) : null}
      <Box marginTop={1}>
        {notice ? <Text color={TUI.violet}>{notice} </Text> : null}
        <Text color={TUI.amber} bold>
          ❯{" "}
        </Text>
        <Text>{input}</Text>
        <Text color={TUI.amber}>▌</Text>
      </Box>
    </Box>
  );
}

function Transcript({
  msgs,
  provider,
  model,
  width,
  budget,
  busy,
}: {
  msgs: Msg[];
  provider: ProviderDefinition;
  model: string;
  width: number;
  budget: number;
  busy: boolean;
}) {
  const brand = brandFor(provider.id);
  const nodes: ReactNode[] = [];

  if (!msgs.length) {
    nodes.push(
      <Box key="hello" flexDirection="column" gap={0}>
        <Text dimColor>
          chat · <Text color={TUI.ink}>{provider.name}</Text> · model <Text color={TUI.amber}>{model}</Text>
        </Text>
        <Text dimColor>
          anonymous providers stream without a session; others need <Text color={TUI.ink}>{`aibridge login ${provider.id}`}</Text> first
        </Text>
        <Text dimColor>{""}</Text>
      </Box>,
    );
  } else {
    // walk from the newest message backwards, stop when the line budget is spent
    let used = 0;
    const picked: ReactNode[] = [];
    for (let i = msgs.length - 1; i >= 0 && used < budget; i--) {
      const m = msgs[i]!;
      const block: ReactNode[] = [];

      // reasoning strip (assistant only)
      if (m.role === "assistant" && m.reasoning) {
        const rLines = wrapText(m.reasoning, width - 4);
        const cut = rLines.slice(-4);
        if (rLines.length > 4) cut.unshift(`… +${rLines.length - 4} lines of reasoning`);
        block.push(
          <Box key={i + "r"} paddingLeft={2}>
            <Text dimColor>{cut.map((l, j) => (j === 0 ? `‣ ${l}` : `  ${l}`)).join("\n")}</Text>
          </Box>,
        );
      }
      const lines = wrapText(m.text || (m.streaming ? "" : "…"), width - 4);
      for (let ln = 0; ln < lines.length; ln++) {
        const lastLine = ln === lines.length - 1;
        block.push(
          <Text key={i + "-" + (m.role === "user" ? "u" : "a") + ln} color={m.role === "user" ? TUI.ink : TUI.ink}>
            {ln === 0 ? (m.role === "user" ? "❯ " : "◆ ") : "  "}
            {lines[ln]}
            {m.streaming && lastLine ? <Text color={TUI.amber}>▌</Text> : null}
          </Text>,
        );
      }
      if (m.error) block.push(<Text key={i + "e"} color={TUI.bad}>{"  ✗ " + m.error}</Text>);
      if (m.usage?.total_tokens) {
        const u = m.usage;
        block.push(
          <Text key={i + "u"} dimColor>
            {"   tokens " + (u.prompt_tokens ?? "?") + " in · " + (u.completion_tokens ?? "?") + " out"}
          </Text>,
        );
      }
      const blockLines = block.length + 1; // + spacer
      const clipped = block.slice(0, Math.max(1, budget - used));
      picked.push(<Box key={"m" + i} flexDirection="column">{clipped}</Box>);
      picked.push(<Text key={"s" + i} dimColor> </Text>);
      used += blockLines;
    }
    nodes.push(...picked.reverse());
  }

  return (
    <>
      {nodes}
      {busy && !msgs[msgs.length - 1]?.text ? (
        <Box>
          <Text> </Text>
          <Spinner label={`streaming ${model}`} />
        </Box>
      ) : null}
      {msgs.length === 0 ? (
        <Box>
          <Text color={TUI.ok} bold>{" " + brand.glyph + " "}
          </Text>
          <Text dimColor>ready — ask anything</Text>
        </Box>
      ) : null}
    </>
  );
}
