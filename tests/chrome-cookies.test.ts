import { describe, expect, it } from "vitest";
import {
  hostMatches,
  chromeExecutablePaths,
  braveExecutablePaths,
  edgeExecutablePaths,
  browserExecutablePaths,
  relaunchCommand,
  CdpUnavailableError,
} from "../src/core/chrome-cookies.js";

describe("chrome cookie host matching", () => {
  it("matches exact, subdomain and parent-domain cookies", () => {
    expect(hostMatches("gemini.google.com", "https://gemini.google.com")).toBe(true);
    // a leading-dot cookie covers subdomains, as the browser does
    expect(hostMatches(".google.com", "https://gemini.google.com")).toBe(true);
    // a host cookie for a sibling subdomain applies on this host too
    expect(hostMatches("google.com", "https://gemini.google.com")).toBe(true);
  });

  it("rejects unrelated domains (the secure default)", () => {
    expect(hostMatches("chatgpt.com", "https://gemini.google.com")).toBe(false);
    expect(hostMatches("evil.gemini.google.com.attacker.net", "https://gemini.google.com")).toBe(false);
    expect(hostMatches("google.com.attacker.net", "https://gemini.google.com")).toBe(false);
  });

  it("never lets a prefix trick match", () => {
    expect(hostMatches("notgoogle.com", "https://google.com")).toBe(false);
    expect(hostMatches("google.com.evil.io", "https://google.com")).toBe(false);
  });

  it("tolerates an unparseable origin", () => {
    expect(hostMatches("gemini.google.com", "not a url")).toBe(false);
  });
});

describe("chrome discovery", () => {
  function withWindowsEnv(fn: () => void) {
    const keys = ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] as const;
    const saved = new Map<string, string | undefined>();
    for (const k of keys) saved.set(k, process.env[k]);
    process.env["ProgramFiles(x86)"] = "C:\\Program Files (x86)";
    process.env["ProgramFiles"] = "C:\\Program Files";
    process.env["LOCALAPPDATA"] = "C:\\Users\\demo\\AppData\\Local";
    try {
      fn();
    } finally {
      for (const k of keys) {
        const prev = saved.get(k);
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    }
  }

  it("finds a chrome.exe path on this platform", () => {
    withWindowsEnv(() => {
      const paths = chromeExecutablePaths();
      expect(paths.length).toBeGreaterThan(0);
      for (const p of paths) expect(p).toContain("chrome.exe");
    });
  });

  it("lists Brave and Edge paths and keeps Chrome first in the combined browser list", () => {
    withWindowsEnv(() => {
      const brave = braveExecutablePaths();
      expect(brave.length).toBeGreaterThan(0);
      for (const p of brave) expect(p).toContain("brave.exe");
      const edge = edgeExecutablePaths();
      expect(edge.length).toBeGreaterThan(0);
      for (const p of edge) expect(p).toContain("msedge.exe");
      const all = browserExecutablePaths();
      expect(all.slice(0, chromeExecutablePaths().length)).toEqual(chromeExecutablePaths());
      expect(all.some((p) => p.includes("brave.exe"))).toBe(true);
      expect(all.some((p) => p.includes("msedge.exe"))).toBe(true);
    });
  });

  it("prints a copy-pasteable relaunch command with the port", () => {
    const cmd = relaunchCommand(9222);
    expect(cmd).toContain("--remote-debugging-port=9222");
    expect(relaunchCommand(9333)).toContain("--remote-debugging-port=9333");
  });
});

describe("CdpUnavailableError", () => {
  it("explains the required restart, quoting the ports tried", () => {
    const e = new CdpUnavailableError([9222, 9223]);
    expect(e.message).toContain("no Chrome with remote debugging on port 9222, 9223");
    expect(e.message).toContain("--remote-debugging-port=9222");
    expect(e.message).toContain("Brave");
    expect(e.name).toBe("CdpUnavailableError");
  });
});
