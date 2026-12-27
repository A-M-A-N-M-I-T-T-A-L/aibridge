import { describe, expect, it, afterEach, vi } from "vitest";
import type { AuthData, BrowserPage, ChatChunk, ChatMessage } from "../src/core/types.js";
import { AuthExpiredError } from "../src/core/errors.js";
import {
  META_COOKIE_DATR,
  META_COOKIE_SESSION,
  META_DEFAULT_MODEL,
  META_HOME_URL,
  META_ORIGIN,
  appendMetaDelta,
  buildMetaPrompt,
  metaBrowserTransport,
  metaCookieParams,
  metaHasSession,
  metaModels,
  metaProvider,
  metaSnapshotChunks,
  metaSnapshotInPage,
  missingMetaCookies,
  setMetaBrowserTransport,
  type MetaBrowserChatOptions,
  type MetaBrowserSessionOptions,
  type MetaBrowserTransport,
  type MetaSnapshot,
  type MetaStreamState,
} from "../src/providers/meta.js";

const fakeAuth: AuthData = {
  provider: "meta",
  origin: META_ORIGIN,
  cookies: {
    [META_COOKIE_SESSION]: "sess-test",
    [META_COOKIE_DATR]: "datr-test",
    wd: "1280x860",
    rd_challenge: "challenge-test",
  },
  headers: {},
  capturedAt: "2026-12-27T00:00:00.000Z",
};

async function collect(gen: AsyncGenerator<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

afterEach(() => setMetaBrowserTransport(null));

/* ------------------------------------------------------------------ *
 * Minimal fake DOM for metaSnapshotInPage (node environment, no jsdom)
 * ------------------------------------------------------------------ */

type FakeNode = Record<string, unknown>;

function installDom(opts: {
  href?: string;
  editor?: boolean;
  alert?: string;
  links?: string[];
  articles?: FakeNode[];
}) {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevLoc = (globalThis as { location?: unknown }).location;
  const doc = {
    querySelector(sel: string) {
      if (sel === '[contenteditable="true"][role="textbox"]') return opts.editor === false ? null : {};
      if (sel === '[role="alert"]') return opts.alert === undefined ? null : { textContent: opts.alert };
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel === "a, button") return (opts.links ?? []).map((textContent) => ({ textContent }));
      if (sel === '[data-message-item="true"][data-message-role="assistant"]') return opts.articles ?? [];
      return [];
    },
  };
  (globalThis as { document?: unknown }).document = doc;
  (globalThis as { location?: unknown }).location = { href: opts.href ?? META_HOME_URL };
  return () => {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
    if (prevLoc === undefined) delete (globalThis as { location?: unknown }).location;
    else (globalThis as { location?: unknown }).location = prevLoc;
  };
}

function fakeAssistantArticle(opts: {
  state: string;
  complete: boolean;
  answer?: string[];
  cot?: Array<{ text: string; inProse?: boolean }>;
}): FakeNode {
  const message = {
    getAttribute(name: string) {
      if (name === "data-streaming-state") return opts.state;
      if (name === "data-streaming-complete") return opts.complete ? "true" : "false";
      return null;
    },
  };
  const proseEls = (opts.answer ?? []).map((innerText) => ({ innerText }));
  const cotEls = (opts.cot ?? []).map((c) => ({
    innerText: c.text,
    closest: (sel: string) => (sel === ".prose" && c.inProse ? {} : null),
  }));
  return {
    querySelector(sel: string) {
      return sel === '[data-testid="assistant-message"]' ? message : null;
    },
    querySelectorAll(sel: string) {
      if (sel === ".prose") return proseEls;
      if (sel === "p.text-text-secondary.text-footnote") return cotEls;
      return [];
    },
  };
}

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

describe("meta prompt and cookie helpers", () => {
  it("flattens a single message verbatim and labels multi-turn histories", () => {
    expect(buildMetaPrompt([])).toBe("");
    expect(buildMetaPrompt([{ role: "user", content: "Say pong" }])).toBe("Say pong");
    const history: ChatMessage[] = [
      { role: "system", content: "Be terse." },
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: "Again" },
    ];
    expect(buildMetaPrompt(history)).toBe(
      "[System]\nBe terse.\n\n[User]\nHi\n\n[Assistant]\nHello\n\n[User]\nAgain",
    );
  });

  it("requires both ecto_1_sess and datr", () => {
    expect(metaHasSession(fakeAuth)).toBe(true);
    expect(missingMetaCookies(fakeAuth)).toEqual([]);
    expect(metaHasSession({ ...fakeAuth, cookies: { datr: "d" } })).toBe(false);
    expect(missingMetaCookies({ ...fakeAuth, cookies: { datr: "d" } })).toEqual([
      META_COOKIE_SESSION,
    ]);
    expect(missingMetaCookies({ ...fakeAuth, cookies: { [META_COOKIE_SESSION]: "s" } })).toEqual([
      META_COOKIE_DATR,
    ]);
  });

  it("rebuilds Playwright cookies scoped to .meta.ai with httpOnly flags", () => {
    const params = metaCookieParams({
      [META_COOKIE_SESSION]: "s",
      [META_COOKIE_DATR]: "d",
      rd_challenge: "r",
      wd: "1280x860",
      empty: "",
    });
    expect(params.map((p) => p.name)).toEqual([
      META_COOKIE_SESSION,
      META_COOKIE_DATR,
      "rd_challenge",
      "wd",
    ]);
    for (const p of params) {
      expect(p.domain).toBe(".meta.ai");
      expect(p.path).toBe("/");
      expect(p.secure).toBe(true);
      expect(p.sameSite).toBe("Lax");
    }
    expect(params.find((p) => p.name === META_COOKIE_SESSION)?.httpOnly).toBe(true);
    expect(params.find((p) => p.name === META_COOKIE_DATR)?.httpOnly).toBe(true);
    expect(params.find((p) => p.name === "rd_challenge")?.httpOnly).toBe(true);
    expect(params.find((p) => p.name === "wd")?.httpOnly).toBe(false);
  });
});

describe("meta streaming deltas", () => {
  it("computes append-only deltas across growth, repeats, lag and rewrites", () => {
    expect(appendMetaDelta("", "abc")).toBe("abc");
    expect(appendMetaDelta("abc", "abcdef")).toBe("def");
    expect(appendMetaDelta("abc", "abc")).toBe("");
    expect(appendMetaDelta("abcdef", "abc")).toBe("");
    expect(appendMetaDelta("abcdef", "def ghi")).toBe(" ghi");
    expect(appendMetaDelta("abc", "xyz")).toBe("xyz");
  });

  it("folds reasoning and answer snapshots without duplicating text", () => {
    const state: MetaStreamState = { answer: "", reasoning: "" };
    expect(
      metaSnapshotChunks(state, {
        reasoning: "Formatting list",
        answer: "",
      }),
    ).toEqual([{ reasoning: "Formatting list" }]);

    expect(
      metaSnapshotChunks(state, {
        reasoning: "Formatting list\n\nChecking numbers",
        answer: "1, 2",
      }),
    ).toEqual([{ reasoning: "\n\nChecking numbers" }, { content: "1, 2" }]);

    // Exact repeat yields nothing.
    expect(
      metaSnapshotChunks(state, { reasoning: state.reasoning, answer: state.answer }),
    ).toEqual([]);

    // Meta rewrites the live reasoning block (drops the earlier phase) and
    // extends the answer; only the new suffix is emitted.
    const rewritten = "Checking numbers\n\nDrafting reply";
    expect(metaSnapshotChunks(state, { reasoning: rewritten, answer: "1, 2, 3" })).toEqual([
      { reasoning: "\n\nDrafting reply" },
      { content: ", 3" },
    ]);
    expect(state).toEqual({
      reasoning: "Formatting list\n\nChecking numbers\n\nDrafting reply",
      answer: "1, 2, 3",
    });
  });
});

describe("metaSnapshotInPage", () => {
  it("reads the live assistant state, answer prose and reasoning paragraphs", () => {
    const restore = installDom({
      href: "https://www.meta.ai/prompt/abc",
      articles: [
        fakeAssistantArticle({
          state: "STREAMING",
          complete: false,
          answer: ["I'm providing"],
          cot: [
            { text: "Answering capital question", inProse: true },
            { text: "I'm providing", inProse: false },
          ],
        }),
      ],
    });
    try {
      const snap = metaSnapshotInPage() as MetaSnapshot;
      expect(snap).toEqual({
        url: "https://www.meta.ai/prompt/abc",
        assistantCount: 1,
        hasAssistant: true,
        state: "STREAMING",
        complete: false,
        answer: "I'm providing",
        reasoning: "I'm providing",
        signedOut: false,
        alert: "",
      });
    } finally {
      restore();
    }
  });

  it("reads completion markers and joins multiple prose blocks", () => {
    const restore = installDom({
      href: "https://www.meta.ai/prompt/done",
      articles: [
        fakeAssistantArticle({
          state: "DONE",
          complete: true,
          answer: ["Step one.", "Step two."],
        }),
      ],
    });
    try {
      const snap = metaSnapshotInPage();
      expect(snap.state).toBe("DONE");
      expect(snap.complete).toBe(true);
      expect(snap.answer).toBe("Step one.\n\nStep two.");
      expect(snap.reasoning).toBe("");
    } finally {
      restore();
    }
  });

  it("ignores an empty hidden prose placeholder (no stray separators)", () => {
    const restore = installDom({
      href: "https://www.meta.ai/prompt/stream",
      articles: [
        fakeAssistantArticle({
          state: "STREAMING",
          complete: false,
          answer: ["When water freezes,", "", "Ice is less dense."],
        }),
      ],
    });
    try {
      const snap = metaSnapshotInPage();
      expect(snap.answer).toBe("When water freezes,\n\nIce is less dense.");
      // Folding snapshots across the placeholder must not duplicate prefixes.
      const state: MetaStreamState = { answer: "", reasoning: "" };
      const first = metaSnapshotChunks(state, {
        answer: "When water freezes,",
        reasoning: "",
      });
      expect(first).toEqual([{ content: "When water freezes," }]);
      const second = metaSnapshotChunks(state, {
        answer: "When water freezes,\n\nIce is less dense.",
        reasoning: "",
      });
      expect(second).toEqual([{ content: "\n\nIce is less dense." }]);
    } finally {
      restore();
    }
  });

  it("flags a signed-out landing page, missing assistant and UI alerts", () => {
    let restore = installDom({ editor: false, links: ["Log in", "Sign up"] });
    try {
      const snap = metaSnapshotInPage();
      expect(snap.signedOut).toBe(true);
      expect(snap.hasAssistant).toBe(false);
      expect(snap.assistantCount).toBe(0);
    } finally {
      restore();
    }

    restore = installDom({
      href: "https://www.meta.ai/",
      alert: " Something went wrong. ",
      articles: [fakeAssistantArticle({ state: "INIT", complete: false })],
    });
    try {
      const snap = metaSnapshotInPage();
      expect(snap.signedOut).toBe(false);
      expect(snap.alert).toBe("Something went wrong.");
      expect(snap.state).toBe("INIT");
      expect(snap.complete).toBe(false);
    } finally {
      restore();
    }
  });
});

/* ------------------------------------------------------------------ *
 * Provider contract (fake BrowserPage + injected browser transport)
 * ------------------------------------------------------------------ */

describe("meta provider page hooks", () => {
  it("isLoggedIn requires a meta.ai host and the composer", async () => {
    const page = (url: string, found: boolean): BrowserPage => ({
      url: () => url,
      goto: async () => undefined,
      evaluate: async () => found,
      waitForTimeout: async () => undefined,
    });
    await expect(
      metaProvider.isLoggedIn(page("https://www.meta.ai/", true), null),
    ).resolves.toBe(true);
    await expect(
      metaProvider.isLoggedIn(page("https://www.meta.ai/prompt/x", true), null),
    ).resolves.toBe(true);
    await expect(metaProvider.isLoggedIn(page("https://www.meta.ai/", false), null)).resolves.toBe(
      false,
    );
    await expect(
      metaProvider.isLoggedIn(page("https://example.com/", true), null),
    ).resolves.toBe(false);
    await expect(
      metaProvider.isLoggedIn(page("https://notmeta.ai/", true), null),
    ).resolves.toBe(false);
    const throwing: BrowserPage = {
      ...page("https://www.meta.ai/", true),
      evaluate: async () => {
        throw new Error("detached");
      },
    };
    await expect(metaProvider.isLoggedIn(throwing, null)).resolves.toBe(false);
  });

  it("capture merges the context cookie jar with document.cookie", async () => {
    let seenUrl = "";
    const page: BrowserPage = {
      url: () => META_HOME_URL,
      goto: async () => undefined,
      evaluate: async () => "rd_challenge=from-doc; wd=1280x860",
      waitForTimeout: async () => undefined,
      context: () => ({
        cookies: async (url?: string) => {
          seenUrl = url ?? "";
          return [
            { name: META_COOKIE_SESSION, value: "sess", expires: -1 },
            { name: META_COOKIE_DATR, value: "datr", expires: 0 },
          ];
        },
      }),
    } as BrowserPage;

    const auth = await metaProvider.capture(page, null);
    expect(seenUrl).toBe(META_HOME_URL);
    expect(auth.provider).toBe("meta");
    expect(auth.origin).toBe(META_ORIGIN);
    expect(auth.cookies).toEqual({
      [META_COOKIE_SESSION]: "sess",
      [META_COOKIE_DATR]: "datr",
      rd_challenge: "from-doc",
      wd: "1280x860",
    });
    expect(typeof auth.capturedAt).toBe("string");
  });

  it("capture rejects when datr or ecto_1_sess is absent", async () => {
    const page: BrowserPage = {
      url: () => META_HOME_URL,
      goto: async () => undefined,
      evaluate: async () => `${META_COOKIE_SESSION}=sess`,
      waitForTimeout: async () => undefined,
    };
    await expect(metaProvider.capture(page, null)).rejects.toThrow(/missing required cookie\(s\) datr/);
  });
});

describe("meta provider validate/chat via injected transport", () => {
  function fakeTransport(overrides: Partial<MetaBrowserTransport> = {}) {
    const calls: {
      login: MetaBrowserSessionOptions[];
      chat: MetaBrowserChatOptions[];
    } = { login: [], chat: [] };
    const transport: MetaBrowserTransport = {
      async isLoggedIn(opts) {
        calls.login.push(opts);
        return true;
      },
      async *chat(opts) {
        calls.chat.push(opts);
        yield { reasoning: "Let me " };
        yield { reasoning: "think." };
        yield { content: "pong" };
      },
      ...overrides,
    };
    return { transport, calls };
  }

  it("validate fails fast without the required cookies and otherwise asks the browser transport", async () => {
    const { transport, calls } = fakeTransport();
    setMetaBrowserTransport(transport);

    await expect(metaProvider.validate(fakeAuth)).resolves.toBeUndefined();
    expect(calls.login).toHaveLength(1);
    expect(calls.login[0]).toMatchObject({ cookies: fakeAuth.cookies, timeoutMs: 25_000 });

    await expect(
      metaProvider.validate({ ...fakeAuth, cookies: { [META_COOKIE_DATR]: "d" } }),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });
    expect(calls.login).toHaveLength(1);
  });

  it("validate maps signed-out and transport failures", async () => {
    setMetaBrowserTransport(
      fakeTransport({ isLoggedIn: async () => false }).transport,
    );
    await expect(metaProvider.validate(fakeAuth)).rejects.toMatchObject({
      name: "AuthExpiredError",
      provider: "meta",
    });

    setMetaBrowserTransport(
      fakeTransport({
        isLoggedIn: async () => {
          throw new Error("chromium exploded");
        },
      }).transport,
    );
    await expect(metaProvider.validate(fakeAuth)).rejects.toMatchObject({
      name: "ProviderRequestError",
      message: expect.stringContaining("chromium exploded"),
    });

    const expired = fakeTransport({
      isLoggedIn: async () => {
        throw new AuthExpiredError("meta", "gone");
      },
    }).transport;
    setMetaBrowserTransport(expired);
    await expect(metaProvider.validate(fakeAuth)).rejects.toMatchObject({
      name: "AuthExpiredError",
    });
  });

  it("chat flattens history, forwards options, and streams reasoning then content", async () => {
    const { transport, calls } = fakeTransport();
    setMetaBrowserTransport(transport);
    const controller = new AbortController();
    const messages: ChatMessage[] = [
      { role: "system", content: "Be terse." },
      { role: "user", content: "Say pong" },
    ];
    const chunks = await collect(
      metaProvider.chat(fakeAuth, messages, {
        model: "llama-4-maverick",
        thinking: false,
        signal: controller.signal,
      }),
    );
    expect(chunks).toEqual([
      { reasoning: "Let me " },
      { reasoning: "think." },
      { content: "pong" },
    ]);
    expect(calls.chat).toEqual([
      {
        cookies: fakeAuth.cookies,
        userAgent: undefined,
        prompt: "[System]\nBe terse.\n\n[User]\nSay pong",
        model: "llama-4-maverick",
        thinking: false,
        timeoutMs: 300_000,
        signal: controller.signal,
      },
    ]);
  });

  it("chat defaults the model and leaves thinking to the site default when unset", async () => {
    const { transport, calls } = fakeTransport();
    setMetaBrowserTransport(transport);
    await collect(metaProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {}));
    expect(calls.chat[0]).toMatchObject({
      prompt: "hi",
      model: META_DEFAULT_MODEL,
      thinking: undefined,
    });
    expect(metaModels).toContain(META_DEFAULT_MODEL);

    await collect(
      metaProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], { thinking: true }),
    );
    expect(calls.chat[1]?.thinking).toBe(true);
  });

  it("chat rejects missing cookies and empty prompts without launching a browser", async () => {
    const { transport, calls } = fakeTransport();
    setMetaBrowserTransport(transport);
    await expect(
      collect(
        metaProvider.chat(
          { ...fakeAuth, cookies: { [META_COOKIE_SESSION]: "s" } },
          [{ role: "user", content: "hi" }],
          {},
        ),
      ),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });
    await expect(
      collect(metaProvider.chat(fakeAuth, [{ role: "user", content: "   " }], {})),
    ).rejects.toMatchObject({ name: "ProviderRequestError", message: expect.stringContaining("empty") });
    expect(calls.chat).toHaveLength(0);
  });

  it("chat propagates transport auth/stream errors", async () => {
    setMetaBrowserTransport(
      fakeTransport({
        async *chat() {
          throw new AuthExpiredError("meta", "signed out mid-send");
        },
      }).transport,
    );
    await expect(
      collect(metaProvider.chat(fakeAuth, [{ role: "user", content: "hi" }], {})),
    ).rejects.toMatchObject({ name: "AuthExpiredError" });
  });

  it("exports the default browser transport for restore", () => {
    expect(metaBrowserTransport).toBeTypeOf("object");
    expect(typeof metaBrowserTransport.isLoggedIn).toBe("function");
    expect(typeof metaBrowserTransport.chat).toBe("function");
  });

  it("throws a friendly ProviderRequestError when no Chromium binary is found", async () => {
    vi.resetModules();
    vi.doMock("../src/core/browser-http.js", () => ({
      findChromiumExecutable: () => undefined,
    }));
    try {
      const freshMeta = await import("../src/providers/meta.js");
      await expect(freshMeta.metaProvider.validate(fakeAuth)).rejects.toMatchObject({
        name: "ProviderRequestError",
        message: expect.stringContaining("AIBRIDGE_BROWSER_EXECUTABLE"),
      });
      await expect(freshMeta.metaProvider.validate(fakeAuth)).rejects.not.toThrow(/playwright install/i);
    } finally {
      vi.doUnmock("../src/core/browser-http.js");
      vi.resetModules();
    }
  });
});
