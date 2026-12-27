import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_TOOL_DEFS,
  AgentToolError,
  editWorkspaceFile,
  executeAgentTool,
  listWorkspaceFiles,
  readWorkspaceFile,
  resolveSafePath,
  searchWorkspaceFiles,
  writeWorkspaceFile,
} from "../src/control/agent-tools.js";
import { TaskManager } from "../src/control/tasks.js";
import { EventBus } from "../src/control/events.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("timed out waiting for condition");
}

describe("agent workspace tools", () => {
  let root: string;
  let taskManager: TaskManager;
  let eventBus: EventBus;

  beforeEach(() => {
    root = makeTempDir("aibridge-tools-");
    eventBus = new EventBus();
    taskManager = new TaskManager({ defaultCwd: root, eventBus });
  });

  afterEach(async () => {
    await taskManager.closeAll();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("blocks path traversal and sensitive secret paths with 403", () => {
    expect(resolveSafePath(root, "src/index.ts")).toBe(path.join(path.resolve(root), "src", "index.ts"));

    const outside = path.resolve(root, "..", "outside.txt");
    for (const bad of [
      "../secret.txt",
      "sub/../../escape.txt",
      outside,
      ".aibridge/config.yaml",
      "sessions.json",
      "nested/vault.json",
      "vault.key",
      ".ssh/config",
      ".gnupg/pubring.kbx",
      "keys/id_rsa",
      "keys/id_ed25519",
      "keys/id_ed25519.pub",
    ]) {
      try {
        resolveSafePath(root, bad);
        expect.unreachable(`expected 403 for ${bad}`);
      } catch (err) {
        expect(err).toBeInstanceOf(AgentToolError);
        expect((err as AgentToolError).status).toBe(403);
      }
    }
  });

  it("writes, reads line ranges, edits with diff preview, and lists skipping ignored dirs", async () => {
    expect(AGENT_TOOL_DEFS.map((t) => t.function.name)).toEqual([
      "list_files",
      "read_file",
      "write_file",
      "edit_file",
      "search_files",
      "run_task",
      "get_task_status",
    ]);

    const wrote = await writeWorkspaceFile(root, "src/hello.txt", "line1\nhello world\nline3\n");
    expect(wrote.ok).toBe(true);
    expect(wrote.created).toBe(true);
    expect(wrote.bytes).toBeGreaterThan(0);
    expect(wrote.diffPreview).toContain("+hello world");

    const range = await readWorkspaceFile(root, "src/hello.txt", 2, 2);
    expect(range.content).toBe("hello world");
    expect(range.totalLines).toBe(4);
    expect(range.truncated).toBe(false);

    const edited = await editWorkspaceFile(root, "src/hello.txt", "hello world", "hi aibridge");
    expect(edited.ok).toBe(true);
    expect(edited.replacements).toBe(1);
    expect(edited.diffPreview).toContain("-hello world");
    expect(edited.diffPreview).toContain("+hi aibridge");

    await expect(editWorkspaceFile(root, "src/hello.txt", "NO_MATCH", "x")).rejects.toMatchObject({ status: 400 });

    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "skip");
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist", "out.js"), "built");
    fs.mkdirSync(path.join(root, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(root, ".ssh", "config"), "secret");

    const top = await listWorkspaceFiles(root, "", 3);
    const paths = top.entries.map((e) => e.path);
    expect(paths).toContain("src/hello.txt");
    expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
    expect(paths.some((p) => p.includes("dist"))).toBe(false);
    expect(paths.some((p) => p.includes(".ssh"))).toBe(false);

    const targetedDist = await listWorkspaceFiles(root, "dist", 2);
    expect(targetedDist.entries.map((e) => e.path)).toContain("dist/out.js");
  });

  it("searches files case-insensitively and caps matches at 100", async () => {
    const manyLines = Array.from({ length: 130 }, (_, i) => `needle row ${i + 1}`).join("\n");
    await writeWorkspaceFile(root, "notes.txt", manyLines);
    const res = await searchWorkspaceFiles(root, "NEEDLE");
    expect(res.matches).toHaveLength(100);
    expect(res.truncated).toBe(true);
    expect(res.matches[0]).toMatchObject({ path: "notes.txt", line: 1, column: 1 });
  });

  it("runs background tasks, streams output events, and kills long-running processes", async () => {
    const echoCmd = process.platform === "win32"
      ? 'Write-Output "alpha-out"; Write-Error "beta-err"'
      : 'echo "alpha-out"; echo "beta-err" >&2';

    const started = (await executeAgentTool(
      "run_task",
      { command: echoCmd, label: "echo-test" },
      { workspaceRoot: root, taskManager },
    )) as { taskId: string; status: string; label: string };
    expect(started.status).toBe("running");
    expect(started.label).toBe("echo-test");

    const done = await waitFor(() => {
      const t = taskManager.get(started.taskId);
      return t && t.status !== "running" ? t : undefined;
    }, 8000);
    expect(done.output).toContain("alpha-out");
    expect(done.output).toContain("beta-err");

    const status = (await executeAgentTool(
      "get_task_status",
      { taskId: started.taskId },
      { workspaceRoot: root, taskManager },
    )) as { taskId: string; output: string; status: string };
    expect(status.taskId).toBe(started.taskId);
    expect(status.output).toContain("alpha-out");

    const eventTypes = eventBus.recent(50).map((e) => e.type as string);
    expect(eventTypes).toContain("task.started");
    expect(eventTypes).toContain("task.output");
    expect(eventTypes).toContain("task.finished");

    // Traversal blocked on run_task cwd.
    await expect(
      executeAgentTool("run_task", { command: "echo nope", cwd: "../outside" }, { workspaceRoot: root, taskManager }),
    ).rejects.toMatchObject({ status: 403 });

    // Kill a long-running task.
    const sleepCmd = process.platform === "win32"
      ? 'Write-Output "alive"; Start-Sleep -Seconds 30'
      : 'echo "alive"; sleep 30';
    const longTask = taskManager.start({ command: sleepCmd, cwd: root, label: "sleeper" });
    await waitFor(() => (taskManager.get(longTask.id)?.output.includes("alive") ? true : undefined), 8000);
    taskManager.kill(longTask.id);
    const killed = await waitFor(() => {
      const t = taskManager.get(longTask.id);
      return t && t.status !== "running" ? t : undefined;
    }, 8000);
    expect(killed.status).toBe("killed");
  });
});
