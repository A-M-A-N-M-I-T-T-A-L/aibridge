import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_TOOL_DEFS,
  AgentToolError,
  checkWorkspaceEnvironment,
  copyWorkspacePath,
  createWorkspaceDirectory,
  deleteWorkspacePath,
  editWorkspaceFile,
  executeAgentTool,
  getWorkspaceFileInfo,
  globWorkspaceFiles,
  listWorkspaceFiles,
  moveWorkspacePath,
  readWorkspaceFile,
  resolveSafePath,
  runWorkspaceCommand,
  searchWorkspaceFiles,
  writeWorkspaceBinaryFile,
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
      "glob_files",
      "file_info",
      "create_directory",
      "delete_file",
      "move_file",
      "copy_file",
      "write_binary_file",
      "run_command",
      "check_environment",
      "run_task",
      "get_task_status",
      "list_tasks",
      "send_task_input",
      "kill_task",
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

    const listed = (await executeAgentTool("list_tasks", {}, { workspaceRoot: root, taskManager })) as {
      tasks: Array<{ id: string }>;
    };
    expect(listed.tasks.some((t) => t.id === longTask.id)).toBe(true);

    // send_task_input rejects already-exited tasks with 409.
    await expect(
      executeAgentTool("send_task_input", { taskId: started.taskId, input: "hi\n" }, { workspaceRoot: root, taskManager }),
    ).rejects.toMatchObject({ status: 409 });

    // kill_task returns 404 for unknown task.
    await expect(
      executeAgentTool("kill_task", { taskId: "task_missing" }, { workspaceRoot: root, taskManager }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("supports glob, file_info, directory/file CRUD, binary writes, and replaceAll=false", async () => {
    await createWorkspaceDirectory(root, "reports/2027");
    await writeWorkspaceFile(root, "reports/2027/summary.txt", "foo bar foo\n");
    await writeWorkspaceFile(root, "reports/2027/data.csv", "a,b\n1,2\n");
    fs.mkdirSync(path.join(root, "reports", ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(root, "reports", ".ssh", "id_rsa"), "secret");

    const singleEdit = await editWorkspaceFile(root, "reports/2027/summary.txt", "foo", "baz", false);
    expect(singleEdit.replacements).toBe(1);
    expect((await readWorkspaceFile(root, "reports/2027/summary.txt")).content).toBe("baz bar foo\n");

    const globbed = await globWorkspaceFiles(root, "**/*.{txt,csv}");
    expect(globbed.matches.map((m) => m.path)).toEqual([
      "reports/2027/data.csv",
      "reports/2027/summary.txt",
    ]);

    const infoText = await getWorkspaceFileInfo(root, "reports/2027/summary.txt");
    expect(infoText).toMatchObject({ exists: true, type: "file", extension: ".txt", isBinary: false, lineCount: 2 });

    const infoMissing = await getWorkspaceFileInfo(root, "reports/missing.xlsx");
    expect(infoMissing).toEqual({ path: "reports/missing.xlsx", exists: false });

    const binBuf = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]); // zip/xlsx magic header + NUL
    const wroteBin = await writeWorkspaceBinaryFile(root, "reports/out.xlsx", `data:application/octet-stream;base64,${binBuf.toString("base64")}`);
    expect(wroteBin).toMatchObject({ ok: true, bytes: binBuf.length, created: true });
    expect((await getWorkspaceFileInfo(root, "reports/out.xlsx")).isBinary).toBe(true);
    await expect(writeWorkspaceBinaryFile(root, "reports/bad.bin", "not!valid")).rejects.toMatchObject({ status: 400 });
    await expect(writeWorkspaceBinaryFile(root, "../escape.bin", binBuf.toString("base64"))).rejects.toMatchObject({ status: 403 });

    // Directory copy skips secrets, enforces overwrite guard.
    await copyWorkspacePath(root, "reports", "backup");
    expect(fs.existsSync(path.join(root, "backup", "2027", "data.csv"))).toBe(true);
    expect(fs.existsSync(path.join(root, "backup", ".ssh"))).toBe(false);
    await expect(copyWorkspacePath(root, "reports", "backup")).rejects.toMatchObject({ status: 409 });

    // Move & rename; block moving directory into itself.
    await moveWorkspacePath(root, "backup/2027/data.csv", "backup/2027/renamed.csv");
    expect(fs.existsSync(path.join(root, "backup", "2027", "renamed.csv"))).toBe(true);
    await expect(moveWorkspacePath(root, "backup", "backup/nested")).rejects.toMatchObject({ status: 400 });

    // Delete guards: root refused, non-empty dir requires recursive.
    await expect(deleteWorkspacePath(root, ".")).rejects.toMatchObject({ status: 400 });
    await expect(deleteWorkspacePath(root, "backup")).rejects.toMatchObject({ status: 400 });
    await deleteWorkspacePath(root, "backup", true);
    expect(fs.existsSync(path.join(root, "backup"))).toBe(false);
  });

  it("runs synchronous commands with stdout/stderr, non-zero exit codes, timeouts, and probes environment", async () => {
    const okCmd = process.platform === "win32"
      ? 'Write-Output "sync-ok"; [Console]::Error.WriteLine("sync-err")'
      : 'echo "sync-ok"; echo "sync-err" >&2';
    const okRes = await runWorkspaceCommand(root, okCmd);
    expect(okRes.ok).toBe(true);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.timedOut).toBe(false);
    expect(okRes.stdout).toContain("sync-ok");
    expect(okRes.stderr).toContain("sync-err");

    const failCmd = process.platform === "win32" ? "exit 7" : "exit 7";
    const failRes = await runWorkspaceCommand(root, failCmd);
    expect(failRes.ok).toBe(false);
    expect(failRes.exitCode).toBe(7);

    await expect(runWorkspaceCommand(root, "echo nope", { cwd: "../outside" })).rejects.toMatchObject({ status: 403 });

    const hangCmd = process.platform === "win32" ? "Start-Sleep -Seconds 20" : "sleep 20";
    const timedOut = await runWorkspaceCommand(root, hangCmd, { timeoutMs: 1000 });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.timedOut).toBe(true);

    const env = await checkWorkspaceEnvironment(root);
    expect(env.runtimes.node?.available).toBe(true);
    expect(env.platform).toBe(process.platform);
    expect(typeof env.pythonPackages).toBe("object");

    const viaTool = (await executeAgentTool(
      "run_command",
      { command: process.platform === "win32" ? "node -e \"console.log(2+2)\"" : "node -e 'console.log(2+2)'" },
      { workspaceRoot: root, taskManager },
    )) as { ok: boolean; stdout: string };
    expect(viaTool.ok).toBe(true);
    expect(viaTool.stdout.trim()).toBe("4");
  }, 15000);
});
