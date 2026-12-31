import React, { useEffect, useState } from "react";
import {
  CheckCircle2,
  Eye,
  EyeOff,
  FlaskConical,
  KeyRound,
  MessageSquare,
  XCircle,
} from "lucide-react";
import { api } from "@/lib/api";
import { formatDateShort } from "@/lib/format";
import type { ProviderInfo, TokenImportResult } from "@/lib/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export function TokenImportDialog({
  provider,
  onClose,
  onSaved,
}: {
  provider: ProviderInfo | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [token, setToken] = useState("");
  const [cookie, setCookie] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [showCookie, setShowCookie] = useState(false);
  const [busy, setBusy] = useState<"test" | "chat" | "save" | null>(null);
  const [result, setResult] = useState<TokenImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (provider) {
      setToken("");
      setCookie("");
      setShowToken(false);
      setShowCookie(false);
      setResult(null);
      setError(null);
      setBusy(null);
    }
  }, [provider]);

  const isQwen = provider?.id === "qwen";

  const run = async (mode: "test" | "chat" | "save") => {
    if (!provider) return;
    if (!token.trim() && !cookie.trim()) {
      setError("Paste a Bearer token (or Cookie header).");
      return;
    }
    setBusy(mode);
    setError(null);
    setResult(null);
    try {
      const res = await api.importProviderToken(provider.id, {
        ...(token.trim() ? { token: token.trim() } : {}),
        ...(cookie.trim() ? { cookie: cookie.trim() } : {}),
        save: mode === "save",
        testChat: mode === "chat",
      });
      setResult(res);
      if (mode === "save") onSaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={Boolean(provider)} onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="size-4 text-muted-foreground" />
            <span>Import Bearer token — {provider?.name ?? ""}</span>
          </DialogTitle>
          <DialogDescription>
            {isQwen ? (
              <>
                Paste <code className="font-mono text-[11.5px] text-foreground">Authorization: Bearer eyJ…</code> from
                DevTools Network headers, a raw{" "}
                <code className="font-mono text-[11.5px] text-foreground">access_token|refresh_token</code> pair, or
                the base64 key from encryptarun/qwen-api. The{" "}
                <code className="font-mono text-[11.5px] text-foreground">Bearer</code> prefix is stripped automatically.
              </>
            ) : (
              <>
                Paste a <code className="font-mono text-[11.5px] text-foreground">Bearer …</code> token from DevTools
                Network headers (and optional Cookie header) to test or save the session directly.
              </>
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="import-bearer-token">Bearer token / key</Label>
              <button
                type="button"
                onClick={() => setShowToken((v) => !v)}
                className="inline-flex items-center gap-1 text-[11.5px] text-muted-foreground hover:text-foreground"
              >
                {showToken ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                <span>{showToken ? "Hide" : "Show"}</span>
              </button>
            </div>
            <Input
              id="import-bearer-token"
              type={showToken ? "text" : "password"}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={isQwen ? "Bearer eyJhbGciOi... or base64(access|refresh)" : "Bearer ..."}
              className="font-mono text-[12px]"
              autoComplete="off"
              spellCheck={false}
            />
          </div>

          <div className="space-y-1.5">
            <button
              type="button"
              onClick={() => setShowCookie((v) => !v)}
              className="text-[12px] font-medium text-muted-foreground hover:text-foreground"
            >
              {showCookie ? "Hide optional Cookie header" : "+ Add optional Cookie header"}
            </button>
            {showCookie && (
              <Textarea
                value={cookie}
                onChange={(e) => setCookie(e.target.value)}
                rows={3}
                spellCheck={false}
                placeholder={isQwen ? "refresh_token=...; ..." : "session=...; ..."}
                className="font-mono text-[11.5px]"
              />
            )}
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-[8px] bg-[var(--bad-bg)] px-3 py-2 text-[12.5px] text-[var(--bad-text)]">
              <XCircle className="mt-0.5 size-4 shrink-0" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {result && (
            <div
              className={`space-y-1.5 rounded-[8px] px-3 py-2.5 text-[12.5px] ${
                result.validated
                  ? "bg-[var(--ok-bg)] text-[var(--ok-text)]"
                  : "bg-[var(--bad-bg)] text-[var(--bad-text)]"
              }`}
            >
              <div className="flex items-center gap-2 font-medium">
                {result.validated ? (
                  <CheckCircle2 className="size-4 shrink-0" />
                ) : (
                  <XCircle className="size-4 shrink-0" />
                )}
                <span>
                  {result.validated
                    ? result.saved
                      ? "Token verified & saved"
                      : "Token verified"
                    : result.saved
                      ? "Token saved (validation failed)"
                      : "Validation failed"}
                </span>
              </div>
              {result.expiresAt && (
                <div className="text-[11.5px] opacity-90 tabular-nums">
                  Token expires: {formatDateShort(result.expiresAt)} (
                  {new Date(result.expiresAt).toLocaleTimeString()})
                </div>
              )}
              {result.reason && <div className="font-mono text-[11.5px] break-words">{result.reason}</div>}
              {result.chatOk !== undefined && (
                <div
                  className={`mt-1 rounded-[6px] px-2.5 py-1.5 font-mono text-[11.5px] break-words ${
                    result.chatOk
                      ? "bg-card/60 text-foreground"
                      : "bg-[var(--wait-bg)] text-[var(--wait-text)]"
                  }`}
                >
                  Chat probe: {result.chatOk ? `OK — "${result.chatDetail}"` : result.chatDetail}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => run("test")}>
            <FlaskConical />
            <span>{busy === "test" ? "Testing…" : "Test token"}</span>
          </Button>
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => run("chat")}>
            <MessageSquare />
            <span>{busy === "chat" ? "Probing…" : "Test chat"}</span>
          </Button>
          <Button size="sm" disabled={busy !== null} onClick={() => run("save")}>
            <KeyRound />
            <span>{busy === "save" ? "Saving…" : "Save & test"}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
