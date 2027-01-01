import { beforeAll, describe, expect, it, vi } from "vitest";
import React from "react";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Ink suppresses live frames when `is-in-ci` sees CI=true (evaluated on import).
vi.hoisted(() => {
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
});

import { render } from "ink";
import { App } from "../src/tui/app.js";

/**
 * TUI smoke / regression test.
 *
 * Regression guard for: `Text string must be rendered inside <Text> component`.
 * Inline whitespace between JSX elements on the same line becomes a bare text
 * node (a direct <Box> child), which Ink rejects — and which silently blanked
 * the whole TUI. This harness renders the real Ink app against a fake terminal
 * so that a bare text node throws and these tests fail.
 *
 * Runs fully offline: AIBRIDGE_HOME points at an empty temp dir, so no saved
 * session exists and no provider `validate()` probe ever reaches the network.
 */

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-tui-"));

beforeAll(() => {
  process.env.AIBRIDGE_HOME = home;
});

class FakeStdout extends EventEmitter {
  columns = 100;
  rows = 32;
  isTTY = true;
  getColorDepth() {
    return 8;
  }
  write = (s: string) => {
    (this as unknown as { _buf: string })._buf =
      String((this as unknown as { _buf: string })._buf ?? "") + String(s);
    return true;
  };
  ref() {}
  unref() {}
  frame() {
    return String((this as unknown as { _buf: string })._buf ?? "");
  }
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  /** Ink reads through `readable` + `read()`, never through `data`. */
  private queue: string[] = [];
  setRawMode(v: boolean) {
    this.isRaw = v;
    return this;
  }
  setEncoding() {
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
  ref() {}
  unref() {}
  read() {
    return this.queue.shift() ?? null;
  }
  /** Type a chunk the way a raw-mode TTY would deliver it. */
  type(chunk: string) {
    this.queue.push(chunk);
    this.emit("readable");
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mount() {
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  const instance = render(React.createElement(App), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  await wait(400);
  return { stdout, stdin, instance };
}

describe("TUI", () => {
  it("renders the dashboard without a bare-text-node crash", async () => {
    const { stdout, instance } = await mount();
    try {
      const frame = stdout.frame();
      for (const id of [
        "aibridge",
        "qwen",
        "zai",
        "deepseek",
        "gemini",
        "longcat",
        "chatgpt",
        "copilot",
      ]) {
        expect(frame).toContain(id);
      }
      expect(frame).toContain("select");
      expect(frame).toContain("open /ui");
      expect(frame).not.toContain("beta/roadmap");
      expect(frame).not.toMatch(/webbridge/i);
    } finally {
      try {
        instance.unmount();
      } catch {
        /* ignore */
      }
    }
  }, 30000);

  it("opens the dashboard model picker via m and selects a model", async () => {
    const { stdout, stdin, instance } = await mount();
    try {
      stdin.type("m");
      await wait(250);
      const pickerFrame = stdout.frame();
      expect(pickerFrame).toContain("select model ·");
      stdin.type("\u001B[B"); // move to second model
      await wait(150);
      stdin.type("\r"); // select it
      await wait(250);
      expect(stdout.frame()).toContain("model ");
      expect(stdout.frame()).toContain("→");
    } finally {
      try {
        instance.unmount();
      } catch {
        /* ignore */
      }
    }
  }, 30000);

  it("survives keyboard input and switches to the login view", async () => {
    const { stdout, stdin, instance } = await mount();
    try {
      const before = stdout.frame().length;
      stdin.type("\u001B[B"); // down — moves to deepseek (browser login)
      await wait(250);
      stdin.type("l"); // login view
      await wait(350);
      const frame = stdout.frame();
      expect(frame.toLowerCase()).toContain("login url:");
      expect(frame.toLowerCase()).toContain("login ·");
      expect(frame.toLowerCase()).toContain("--from-chrome");
      expect(frame.length).toBeGreaterThan(before);
      stdin.type("\u001B"); // back to dashboard
      await wait(150);
      stdin.type("s"); // serve view
      await wait(200);
      expect(stdout.frame().toLowerCase()).toContain("aibridge gateway");
    } finally {
      try {
        instance.unmount();
      } catch {
        /* ignore */
      }
    }
  }, 30000);
});
