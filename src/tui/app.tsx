import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import { getProvider, providerIds, providers } from "../core/registry.js";
import { listSessions, loadSession, saveSession, sessionOverview } from "../core/session-store.js";
import { captureFromRunningBrowser } from "../core/browser-capture.js";
import { CdpUnavailableError, findCdpPort, relaunchCommand } from "../core/chrome-cookies.js";
import { interactiveLogin } from "../core/login.js";
import { setCopilotPromptSink } from "../providers/copilot.js";
import type { DaemonHandle } from "../daemon/index.js";
import { brandFor, TUI } from "./theme.js";
import { ChatScreen } from "./chat.js";
import { LoginScreen } from "./login.js";
import { openUrlInBrowser, ServeScreen, startDefaultDaemon } from "./serve.js";
import { VERSION } from "../version.js";

type View = "dashboard" | "chat" | "login" | "serve";
type Probe = "valid" | "expired" | "checking" | "error" | undefined;

const IDS = providerIds();

export function App(): ReactNode {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const rows = stdout.rows ?? 42;
  const [view, setView] = useState<View>("dashboard");
  const [sel, setSel] = useState(0);
  const [saved, setSaved] = useState<string[]>([]);
  const [probe, setProbe] = useState<Record<string, Probe>>({});
  const [gateway, setGateway] = useState<DaemonHandle | null>(null);
  const [selectedModels, setSelectedModels] = useState<Record<string, string>>({});
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelPickerSel, setModelPickerSel] = useState(0);
  const [dashNotice, setDashNotice] = useState<string | undefined>(undefined);
  const [openingUi, setOpeningUi] = useState(false);

  const [loginPid, setLoginPid] = useState("");
  const [loginRunning, setLoginRunning] = useState(false);
  const [loginLines, setLoginLines] = useState<string[]>([]);
  const [loginResult, setLoginResult] = useState<string | undefined>(undefined);
  const loginAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      loginAbortRef.current?.abort();
      loginAbortRef.current = null;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    const savedIds = await listSessions();
    setSaved(savedIds);
    const ov = await sessionOverview();
    setProbe(Object.fromEntries(ov.map((r) => [r.provider, "checking" as const])));
    for (const r of ov) {
      const p = getProvider(r.provider);
      const auth = await loadSession(r.provider);
      if (!p || !auth) continue;
      try {
        await p.validate(auth);
        setProbe((prev) => ({ ...prev, [r.provider]: "valid" }));
      } catch {
        setProbe((prev) => ({ ...prev, [r.provider]: "expired" }));
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openUi = useCallback(async (): Promise<void> => {
    if (openingUi) return;
    setOpeningUi(true);
    try {
      let target = gateway;
      if (!target) {
        setDashNotice("starting gateway…");
        target = await startDefaultDaemon();
        setGateway(target);
      }
      const uiUrl = `${target.url}/ui`;
      await openUrlInBrowser(uiUrl);
      setDashNotice(`opened ${uiUrl}`);
    } catch (e) {
      setDashNotice(`✗ ${(e as Error).message}`);
    } finally {
      setOpeningUi(false);
    }
  }, [gateway, openingUi]);

  const startLogin = useCallback(
    async (pid: string): Promise<void> => {
      const prov = getProvider(pid);
      if (!prov || loginRunning) return;
      setLoginPid(pid);
      setLoginRunning(true);
      setLoginLines([]);
      setLoginResult(undefined);
      const pushLine = (m: string) => setLoginLines((prev) => [...prev.slice(-30), m]);
      try {
        if (prov.anonymous && prov.captureNoBrowser) {
          pushLine(`${prov.id}: anonymous provider — capturing session without a browser…`);
          // terminal-instruction flows (copilot device code) route their
          // lines into the login feed; reset so stray calls stay on stderr
          setCopilotPromptSink(pushLine);
          try {
            const auth = await prov.captureNoBrowser();
            await saveSession(auth);
            let msg = `✓ ${prov.id}: anonymous session captured`;
            try {
              await prov.validate(auth);
            } catch (e) {
              msg += ` (probe failed: ${(e as Error).message})`;
            }
            setLoginResult(msg);
          } finally {
            setCopilotPromptSink(null);
          }
          void refresh();
          return;
        }
        const cdpPort = await findCdpPort();
        if (cdpPort !== undefined) {
          const ctrl = new AbortController();
          loginAbortRef.current = ctrl;
          pushLine(`found running browser on CDP port ${cdpPort} — checking ${prov.name} in a new tab…`);
          try {
            const captured = await captureFromRunningBrowser(prov, cdpPort, {
              waitForSignIn: true,
              onStep: pushLine,
              signal: ctrl.signal,
            });
            await saveSession(captured.auth);
            let msg = `✓ captured ${prov.id} from running browser (port ${cdpPort})`;
            try {
              await prov.validate(captured.auth);
            } catch (e) {
              msg = `⚠ captured ${prov.id} (port ${cdpPort}), probe failed: ${(e as Error).message}`;
            }
            setLoginResult(msg);
            void refresh();
            return;
          } catch (e) {
            if (e instanceof CdpUnavailableError) {
              pushLine(`CDP port ${cdpPort} became unavailable — opening a browser window instead.`);
            } else if (ctrl.signal.aborted) {
              setLoginResult(`✗ ${prov.id} login cancelled`);
              return;
            } else {
              setLoginResult(`✗ ${prov.id} login failed: ${(e as Error).message}`);
              return;
            }
          } finally {
            if (loginAbortRef.current === ctrl) loginAbortRef.current = null;
          }
        } else {
          pushLine(`no CDP browser on port 9222 — to reuse your browser run: ${relaunchCommand(9222)}`);
        }
        const auth = await interactiveLogin(prov, {
          onStep: pushLine,
        });
        await saveSession(auth);
        let msg = `✓ logged in to ${prov.name}`;
        try {
          await prov.validate(auth);
        } catch (e) {
          msg = `⚠ captured ${prov.id}, but the validation probe failed: ${(e as Error).message}`;
        }
        setLoginResult(msg);
        void refresh();
      } catch (e) {
        setLoginResult(`✗ ${pid} login failed: ${(e as Error).message}`);
      } finally {
        setLoginRunning(false);
      }
    },
    [loginRunning, refresh],
  );

  useInput((input, key) => {
    if (key.ctrl && (input === "c" || input === "C")) {
      loginAbortRef.current?.abort();
      loginAbortRef.current = null;
      void (async () => {
        try {
          if (gateway) await gateway.close();
        } catch {
          /* ignore */
        }
        exit();
      })();
      return;
    }
    // chat & serve own their input entirely
    if (view === "chat" || view === "serve") return;
    if (view === "dashboard" && modelPickerOpen) {
      const pid = IDS[sel] ?? IDS[0]!;
      const models = providers[pid]!.models;
      if (key.upArrow) setModelPickerSel((s) => (s - 1 + models.length) % models.length);
      else if (key.downArrow) setModelPickerSel((s) => (s + 1) % models.length);
      else if (key.return) {
        const chosen = models[modelPickerSel] ?? providers[pid]!.defaultModel;
        setSelectedModels((prev) => ({ ...prev, [pid]: chosen }));
        setDashNotice(`model ${pid} → ${chosen}`);
        setModelPickerOpen(false);
      } else if (key.escape || input === "m") {
        setModelPickerOpen(false);
      }
      return;
    }
    if (key.upArrow) setSel((s) => (s - 1 + IDS.length) % IDS.length);
    else if (key.downArrow) setSel((s) => (s + 1) % IDS.length);
    else if (view === "dashboard") {
      if (key.return || input === "c") setView("chat");
      else if (input === "m") {
        const pid = IDS[sel] ?? IDS[0]!;
        const prov = providers[pid]!;
        const cur = selectedModels[pid] ?? prov.defaultModel;
        setModelPickerSel(Math.max(0, prov.models.indexOf(cur)));
        setModelPickerOpen(true);
      } else if (input === "l") setView("login");
      else if (input === "s") setView("serve");
      else if (input === "u") void openUi();
      else if (input === "r") void refresh();
      else if (input === "R") {
        setView("login");
        void startLogin(IDS[sel] ?? IDS[0]!); // one-key re-auth
      } else if (input === "q") exit();
    } else if (view === "login") {
      if (key.return && !loginRunning) void startLogin(IDS[sel] ?? IDS[0]!);
      else if (key.escape) {
        if (loginAbortRef.current) {
          loginAbortRef.current.abort();
          loginAbortRef.current = null;
        }
        setView("dashboard");
      } else if (input === "q") {
        loginAbortRef.current?.abort();
        loginAbortRef.current = null;
        exit();
      }
    }
  });

  const selectedPid = IDS[sel] ?? IDS[0]!;
  const selected = providers[selectedPid]!;
  const activeModel = selectedModels[selectedPid] ?? selected.defaultModel;
  const areaRows = Math.max(10, rows - 6);

  return (
    <Box flexDirection="column">
      <Header saved={saved.length} gateway={gateway} view={view} />
      <Box flexDirection="column" height={areaRows} overflow="hidden" paddingX={1}>
        {view === "dashboard" ? (
          <Dashboard
            sel={sel}
            saved={saved}
            probe={probe}
            selectedModels={selectedModels}
            modelPickerOpen={modelPickerOpen}
            modelPickerSel={modelPickerSel}
            notice={dashNotice}
          />
        ) : null}
        {view === "chat" ? (
          <ChatScreen
            provider={selected}
            initialModel={activeModel}
            onModelChange={(m) => setSelectedModels((prev) => ({ ...prev, [selectedPid]: m }))}
            areaRows={areaRows}
            onBack={() => {
              setView("dashboard");
              void refresh();
            }}
          />
        ) : null}
        {view === "login" ? (
          <LoginScreen
            pid={selectedPid}
            name={selected.name}
            loginUrl={selected.loginUrl}
            anonymous={selected.anonymous}
            running={loginRunning && loginPid === selectedPid}
            lines={loginPid === selectedPid ? loginLines : []}
            result={loginPid === selectedPid ? loginResult : undefined}
            areaRows={areaRows}
          />
        ) : null}
        {view === "serve" ? (
          <ServeScreen
            areaRows={areaRows}
            gateway={gateway}
            onBack={() => setView("dashboard")}
            onGateway={setGateway}
          />
        ) : null}
      </Box>
      <Footer view={view} selected={selectedPid} modelPickerOpen={modelPickerOpen} loginRunning={loginRunning} />
    </Box>
  );
}

function Header({ saved, gateway, view }: { saved: number; gateway: DaemonHandle | null; view: View }) {
  return (
    <Box paddingX={1} justifyContent="space-between">
      <Box gap={1}>
        <Text color={TUI.amber} bold>
          ◆ aibridge
        </Text>
        <Text dimColor>v{VERSION}</Text>
        <Text dimColor>·</Text>
        <Text dimColor>
          {saved} session{saved === 1 ? "" : "s"}
        </Text>
      </Box>
      <Box gap={1}>
        {gateway ? (
          <>
            <Text color={TUI.ok}>{gateway.url}/v1</Text>
            <Text dimColor>·</Text>
            <Text color={TUI.dim}>dashboard {gateway.url}/ui</Text>
          </>
        ) : (
          <Text dimColor>{view === "serve" ? "" : "gateway off"}</Text>
        )}
      </Box>
    </Box>
  );
}

function statusFor(id: string, saved: string[], probe: Record<string, Probe>): { s: string; c: string } {
  const p = providers[id]!;
  if (saved.includes(id)) {
    const pr = probe[id];
    if (pr === "valid") return { s: "✓ ready", c: TUI.ok };
    if (pr === "expired") return { s: "✗ expired — re-login", c: TUI.bad };
    if (pr === "checking") return { s: "… probing", c: TUI.dim };
    if (pr === "error") return { s: "? probe failed", c: TUI.dim };
    return { s: "◈ saved", c: TUI.amber };
  }
  if (p.anonymous) return { s: "◇ no browser login", c: TUI.violet };
  if (p.beta) return { s: "◌ beta", c: TUI.dim };
  return { s: "◌ login required", c: TUI.dim };
}

function Dashboard({
  sel,
  saved,
  probe,
  selectedModels,
  modelPickerOpen,
  modelPickerSel,
  notice,
}: {
  sel: number;
  saved: string[];
  probe: Record<string, Probe>;
  selectedModels: Record<string, string>;
  modelPickerOpen: boolean;
  modelPickerSel: number;
  notice?: string;
}) {
  const selectedPid = IDS[sel] ?? IDS[0]!;
  const selectedProv = providers[selectedPid]!;
  const activeForSelected = selectedModels[selectedPid] ?? selectedProv.defaultModel;
  return (
    <Box flexDirection="column" paddingX={0}>
      <Box marginBottom={0}>
        <Text> </Text>
        <Text dimColor>select a provider and press ⏎ to chat — models resolve like </Text>
        <Text color={TUI.amber}>qwen3.8-max</Text>
        <Text dimColor> or </Text>
        <Text color={TUI.amber}>zai/glm-5.4</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        {IDS.map((id, i) => {
          const p = providers[id]!;
          const st = statusFor(id, saved, probe);
          const brand = brandFor(id);
          const active = selectedModels[id] ?? p.defaultModel;
          return (
            <Box key={id} gap={1}>
              <Text color={sel === i ? TUI.amber : TUI.hairline}>{sel === i ? "❯" : "·"}</Text>
              <Box width={5}>
                <Text color="#FFFFFF" backgroundColor={brand.color} bold>
                  {" " + brand.glyph}
                </Text>
              </Box>
              <Box width={11}>
                <Text color={sel === i ? TUI.ink : TUI.dim}>{id}</Text>
              </Box>
              <Box width={24}>
                <Text color={st.c}>{st.s}</Text>
              </Box>
              <Text dimColor>
                <Text color={sel === i ? TUI.amber : TUI.dim}>{active}</Text>
                {` · ${String(p.models.length).padStart(2)} models`}
              </Text>
            </Box>
          );
        })}
      </Box>
      {modelPickerOpen ? (
        <Box flexDirection="column" marginTop={1} borderStyle="single" borderColor={TUI.amber} paddingX={1}>
          <Text color={TUI.amber} bold>
            {`select model · ${selectedPid} (↑↓ · ⏎ · esc)`}
          </Text>
          {selectedProv.models.map((m, i) => (
            <Box key={m} gap={1}>
              <Text color={modelPickerSel === i ? TUI.amber : TUI.hairline}>{modelPickerSel === i ? "❯" : "·"}</Text>
              <Text color={modelPickerSel === i ? TUI.ink : TUI.dim} bold={modelPickerSel === i}>
                {m}
              </Text>
              {m === activeForSelected ? <Text color={TUI.ok}>✓</Text> : null}
            </Box>
          ))}
        </Box>
      ) : notice ? (
        <Box marginTop={1}>
          <Text> </Text>
          <Text color={notice.startsWith("✗") ? TUI.bad : TUI.violet}>{notice}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

function Footer({
  view,
  selected,
  modelPickerOpen,
  loginRunning,
}: {
  view: View;
  selected: string;
  modelPickerOpen: boolean;
  loginRunning: boolean;
}): ReactNode {
  const pairs: [string, string][] =
    view === "dashboard"
      ? modelPickerOpen
        ? [["↑↓", "model"], ["⏎", "select"], ["esc", "cancel"]]
        : [["↑↓", "select"], ["⏎", `chat ${selected}`], ["m", "model"], ["l", "login"], ["R", "re-auth"], ["s", "serve"], ["u", "open /ui"], ["r", "re-probe"], ["q", "quit"]]
      : view === "login"
        ? [["↑↓", "provider"], ["⏎", "start login"], ["esc", loginRunning ? "cancel" : "back"], ["q", "quit"]]
        : view === "serve"
          ? [["⏎", "start/stop"], ["u", "open /ui"], ["esc", "back"]]
          : [["enter", "send"], ["ctrl+m", "model"], ["/model", "switch"], ["/back", "exit chat"], ["ctrl+c", "stop stream"]];
  return (
    <Box borderTop borderStyle="single" borderColor={TUI.hairline} paddingX={1} gap={1}>
      {pairs.map(([k, label], i) => (
        <Box key={i} gap={1}>
          <Text color={TUI.amber}>{k}</Text>
          <Text dimColor>{label}</Text>
        </Box>
      ))}
    </Box>
  );
}
