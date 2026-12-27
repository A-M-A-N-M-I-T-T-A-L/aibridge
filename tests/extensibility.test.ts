import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createDaemon, type DaemonHandle } from "../src/daemon/index.js";
import { providers } from "../src/core/registry.js";
import { saveSession } from "../src/core/session-store.js";
import type { ChatChunk, ProviderDefinition } from "../src/core/types.js";
import { parseSkillMarkdown } from "../src/control/skills.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aibridge-ext-"));
const sysSkillsDir = path.join(tmp, "system-skills");
const projADir = path.join(tmp, "proj-a");
const projBDir = path.join(tmp, "proj-b");
fs.mkdirSync(path.join(sysSkillsDir, "sys-readonly"), { recursive: true });
fs.writeFileSync(
  path.join(sysSkillsDir, "sys-readonly", "SKILL.md"),
  "---\nname: System Readonly\ndescription: Built-in system helper\n---\n\nFollow system guidelines.\n",
  "utf8",
);
fs.mkdirSync(projADir, { recursive: true });
fs.mkdirSync(projBDir, { recursive: true });
fs.writeFileSync(path.join(projADir, "only-a.txt"), "alpha workspace file\n", "utf8");
fs.writeFileSync(path.join(projBDir, "only-b.txt"), "beta workspace file\n", "utf8");

// Mock stdio MCP server (newline-delimited JSON-RPC 2.0)
const mockMcpScript = path.join(tmp, "mock-mcp.cjs");
fs.writeFileSync(
  mockMcpScript,
  `const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-stdio-mcp", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "notifications/initialized") {
    // no reply
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "echo_sum",
            description: "Adds two numbers and echoes label",
            inputSchema: {
              type: "object",
              properties: { a: { type: "number" }, b: { type: "number" }, label: { type: "string" } },
              required: ["a", "b"],
            },
          },
        ],
      },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    const args = (msg.params && msg.params.arguments) || {};
    const sum = Number(args.a || 0) + Number(args.b || 0);
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: (args.label ? args.label + "=" : "") + sum }],
      },
    }) + "\\n");
  }
});
`,
  "utf8",
);

process.env.AIBRIDGE_HOME = tmp;
process.env.AIBRIDGE_KEY = "33".repeat(32);
process.env.AIBRIDGE_SYSTEM_SKILLS_DIR = sysSkillsDir;

const fakeProvider: ProviderDefinition = {
  id: "extfake",
  name: "ExtFake",
  loginUrl: "https://example.invalid",
  models: ["ext-m"],
  defaultModel: "ext-m",
  async isLoggedIn() { return true; },
  async capture() { throw new Error("n/a"); },
  async captureNoBrowser() {
    return { provider: "extfake", origin: "https://example.invalid", cookies: {}, capturedAt: new Date().toISOString() };
  },
  async validate() {},
  async *chat(): AsyncGenerator<ChatChunk> {
    yield { content: "ok" };
  },
};

let daemon: DaemonHandle;
let token: string;
let headers: Record<string, string>;
let httpMcpServer: http.Server;
let httpMcpUrl: string;

beforeAll(async () => {
  providers["extfake"] = fakeProvider;
  await saveSession(await fakeProvider.captureNoBrowser!());

  httpMcpServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c.toString("utf8"); });
    req.on("end", () => {
      const msg = body.trim() ? JSON.parse(body) : {};
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-http-mcp" } },
        }));
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const payload = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: [{ name: "ping", description: "Pings HTTP MCP", inputSchema: { type: "object", properties: {} } }] },
        });
        res.end(`event: message\ndata: ${payload}\n\n`);
        return;
      }
      if (msg.method === "tools/call") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "pong-http" }] },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => httpMcpServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = httpMcpServer.address() as { port: number };
  httpMcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

  daemon = await createDaemon({
    port: 0,
    host: "127.0.0.1",
    logLevel: "error",
    configPath: path.join(tmp, "config.yaml"),
  });
  token = daemon.context.sessionToken;
  headers = { "x-aibridge-token": token };
});

afterAll(async () => {
  await daemon?.close();
  await new Promise<void>((resolve) => httpMcpServer?.close(() => resolve()));
  delete providers["extfake"];
  delete process.env.AIBRIDGE_KEY;
  delete process.env.AIBRIDGE_SYSTEM_SKILLS_DIR;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("extensibility backend", () => {
  it("supports projects CRUD and scopes agent file/task operations by projectId", async () => {
    const missingDir = await daemon.fastify.inject({
      method: "POST", url: "/api/projects", headers,
      payload: { name: "Missing", root: path.join(tmp, "does-not-exist") },
    });
    expect(missingDir.statusCode).toBe(404);

    const createA = await daemon.fastify.inject({
      method: "POST", url: "/api/projects", headers,
      payload: { name: "Project A", root: projADir },
    });
    expect(createA.statusCode).toBe(200);
    const projA = createA.json().project;
    expect(projA.name).toBe("Project A");
    expect(projA.root).toBe(path.resolve(projADir));

    const createB = await daemon.fastify.inject({
      method: "POST", url: "/api/projects", headers,
      payload: { name: "Project B", root: projBDir },
    });
    const projB = createB.json().project;

    const list = await daemon.fastify.inject({ method: "GET", url: "/api/projects", headers });
    expect(list.statusCode).toBe(200);
    expect(list.json().projects.length).toBe(2);
    expect(list.json().activeWorkspaceRoot).toBeTruthy();

    // File listing scoped per projectId
    const filesA = await daemon.fastify.inject({
      method: "GET", url: `/api/agent/files?projectId=${projA.id}`, headers,
    });
    expect(filesA.json().entries.map((e: { path: string }) => e.path)).toContain("only-a.txt");
    expect(filesA.json().entries.map((e: { path: string }) => e.path)).not.toContain("only-b.txt");

    const fileA = await daemon.fastify.inject({
      method: "GET", url: `/api/agent/file?path=only-a.txt&projectId=${projA.id}`, headers,
    });
    expect(fileA.statusCode).toBe(200);
    expect(fileA.json().content).toContain("alpha workspace");

    const searchB = await daemon.fastify.inject({
      method: "GET", url: `/api/agent/search?q=beta&projectId=${projB.id}`, headers,
    });
    expect(searchB.json().matches.length).toBe(1);

    const writeTool = await daemon.fastify.inject({
      method: "POST", url: "/api/agent/tool", headers,
      payload: { name: "write_file", arguments: { path: "note.txt", content: "in A" }, projectId: projA.id },
    });
    expect(writeTool.statusCode).toBe(200);
    expect(fs.existsSync(path.join(projADir, "note.txt"))).toBe(true);
    expect(fs.existsSync(path.join(projBDir, "note.txt"))).toBe(false);

    const renamed = await daemon.fastify.inject({
      method: "PUT", url: `/api/projects/${projB.id}`, headers,
      payload: { name: "Project B Renamed" },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().project.name).toBe("Project B Renamed");

    // Verify persistent chats grouped by project + detach on project delete
    const chatA = await daemon.fastify.inject({
      method: "POST", url: "/api/chats", headers,
      payload: { title: "Alpha thread", projectId: projA.id, model: "auto", reasoningEffort: "high" },
    });
    const chatB = await daemon.fastify.inject({
      method: "POST", url: "/api/chats", headers,
      payload: { title: "Beta thread", projectId: projB.id },
    });
    const chatG = await daemon.fastify.inject({
      method: "POST", url: "/api/chats", headers,
      payload: { title: "Global thread" },
    });
    expect(chatA.statusCode).toBe(200);

    const updatedChat = await daemon.fastify.inject({
      method: "PUT", url: `/api/chats/${chatA.json().chat.id}`, headers,
      payload: {
        messages: [
          {
            role: "user",
            content: "Look at this",
            images: ["data:image/png;base64,AAA="],
            attachments: [{ name: "spec.md", content: "# hi" }],
          },
          {
            role: "assistant",
            content: "Done",
            reasoning: "thought",
            routedTo: "extfake/ext-m",
            toolCalls: [{ name: "read_file", status: "done" }],
          },
        ],
      },
    });
    expect(updatedChat.statusCode).toBe(200);
    expect(updatedChat.json().chat.messages[0].images).toEqual(["data:image/png;base64,AAA="]);
    expect(updatedChat.json().chat.messages[1].routedTo).toBe("extfake/ext-m");

    const chatsForA = await daemon.fastify.inject({
      method: "GET", url: `/api/chats?projectId=${projA.id}`, headers,
    });
    expect(chatsForA.json().chats.map((c: { id: string }) => c.id)).toEqual([chatA.json().chat.id]);

    const chatsGlobal = await daemon.fastify.inject({
      method: "GET", url: "/api/chats?projectId=global", headers,
    });
    expect(chatsGlobal.json().chats.map((c: { id: string }) => c.id)).toEqual([chatG.json().chat.id]);

    const delB = await daemon.fastify.inject({ method: "DELETE", url: `/api/projects/${projB.id}`, headers });
    expect(delB.statusCode).toBe(200);

    const chatBAfter = await daemon.fastify.inject({ method: "GET", url: `/api/chats/${chatB.json().chat.id}`, headers });
    expect(chatBAfter.json().chat.projectId).toBeNull();

    const delChat = await daemon.fastify.inject({ method: "DELETE", url: `/api/chats/${chatB.json().chat.id}`, headers });
    expect(delChat.statusCode).toBe(200);
  });

  it("isolates global and project memories and exposes memory agent tools", async () => {
    const p1 = (await daemon.fastify.inject({
      method: "POST", url: "/api/projects", headers, payload: { name: "MemA", root: projADir },
    })).json().project;
    const p2 = (await daemon.fastify.inject({
      method: "POST", url: "/api/projects", headers, payload: { name: "MemB", root: projBDir },
    })).json().project;

    const gMem = (await daemon.fastify.inject({
      method: "POST", url: "/api/memory", headers,
      payload: { scope: "global", title: "Tone", content: "Prefer concise replies", tags: ["style"] },
    })).json().memory;
    const aMem = (await daemon.fastify.inject({
      method: "POST", url: "/api/memory", headers,
      payload: { scope: "project", projectId: p1.id, title: "DB", content: "Uses SQLite WAL", tags: ["db"] },
    })).json().memory;
    const bMem = (await daemon.fastify.inject({
      method: "POST", url: "/api/memory", headers,
      payload: { scope: "project", projectId: p2.id, title: "Queue", content: "Uses Redis streams", tags: ["infra"] },
    })).json().memory;

    const onlyGlobal = (await daemon.fastify.inject({ method: "GET", url: "/api/memory?scope=global", headers })).json().memories;
    expect(onlyGlobal.map((m: { id: string }) => m.id)).toEqual([gMem.id]);

    const onlyP1 = (await daemon.fastify.inject({ method: "GET", url: `/api/memory?scope=project&projectId=${p1.id}`, headers })).json().memories;
    expect(onlyP1.map((m: { id: string }) => m.id)).toEqual([aMem.id]);

    const search = (await daemon.fastify.inject({ method: "GET", url: "/api/memory?q=redis", headers })).json().memories;
    expect(search.map((m: { id: string }) => m.id)).toEqual([bMem.id]);

    // context-preview merges global + active project only (never p2!)
    const preview = (await daemon.fastify.inject({ method: "GET", url: `/api/context-preview?projectId=${p1.id}`, headers })).json();
    const previewIds = preview.memories.map((m: { id: string }) => m.id);
    expect(previewIds).toContain(gMem.id);
    expect(previewIds).toContain(aMem.id);
    expect(previewIds).not.toContain(bMem.id);

    // Agent tools: memory_save, memory_list, memory_delete
    const saved = await daemon.fastify.inject({
      method: "POST", url: "/api/agent/tool", headers,
      payload: { name: "memory_save", arguments: { title: "ToolMem", content: "Remember vitest", tags: ["test"] }, projectId: p1.id },
    });
    expect(saved.statusCode).toBe(200);
    const savedId = saved.json().memory.id as string;
    expect(saved.json().memory.scope).toBe("project");
    expect(saved.json().memory.projectId).toBe(p1.id);

    const listed = await daemon.fastify.inject({
      method: "POST", url: "/api/agent/tool", headers,
      payload: { name: "memory_list", arguments: { query: "vitest" }, projectId: p1.id },
    });
    expect(listed.json().memories.some((m: { id: string }) => m.id === savedId)).toBe(true);

    const upd = await daemon.fastify.inject({
      method: "PUT", url: `/api/memory/${gMem.id}`, headers,
      payload: { content: "Prefer concise direct replies" },
    });
    expect(upd.statusCode).toBe(200);
    expect(upd.json().memory.content).toBe("Prefer concise direct replies");

    const del = await daemon.fastify.inject({
      method: "POST", url: "/api/agent/tool", headers,
      payload: { name: "memory_delete", arguments: { id: savedId }, projectId: p1.id },
    });
    expect(del.statusCode).toBe(200);
  });

  it("discovers, creates, reads, toggles, and protects read-only system skills", async () => {
    const parsed = parseSkillMarkdown("---\nname: \"Folded\"\ndescription: >-\n  first line\n  second line\n---\n\nBody text.\n");
    expect(parsed).toEqual({ name: "Folded", description: "first line second line", body: "Body text." });

    const proj = (await daemon.fastify.inject({
      method: "POST", url: "/api/projects", headers, payload: { name: "SkillProj", root: projADir },
    })).json().project;

    const createdGlobal = await daemon.fastify.inject({
      method: "POST", url: "/api/skills", headers,
      payload: { name: "Code Review", description: "Review diffs carefully", content: "# Checklist\n- Check types", scope: "global" },
    });
    expect(createdGlobal.statusCode).toBe(200);
    const gSkill = createdGlobal.json().skill;
    expect(gSkill.id).toBe("global:code-review");
    expect(gSkill.enabled).toBe(true);

    const createdProj = await daemon.fastify.inject({
      method: "POST", url: "/api/skills", headers,
      payload: { name: "Deploy Helper", description: "Project deploy notes", content: "Run npm run build", scope: "project", projectId: proj.id },
    });
    expect(createdProj.statusCode).toBe(200);
    const pSkill = createdProj.json().skill;

    const list = (await daemon.fastify.inject({ method: "GET", url: `/api/skills?projectId=${proj.id}`, headers })).json().skills;
    const sysSkill = list.find((s: { scope: string }) => s.scope === "system");
    expect(sysSkill).toBeDefined();
    expect(sysSkill.editable).toBe(false);
    expect(sysSkill.enabled).toBe(false); // system skills opt-in by default
    expect(list.some((s: { id: string }) => s.id === gSkill.id)).toBe(true);
    expect(list.some((s: { id: string }) => s.id === pSkill.id)).toBe(true);

    // Read full body via GET and via skill_read agent tool
    const full = (await daemon.fastify.inject({
      method: "GET", url: `/api/skills/${encodeURIComponent(pSkill.id)}?projectId=${proj.id}`, headers,
    })).json().skill;
    expect(full.body).toContain("Run npm run build");

    const toolRead = await daemon.fastify.inject({
      method: "POST", url: "/api/agent/tool", headers,
      payload: { name: "skill_read", arguments: { slug: "deploy-helper" }, projectId: proj.id },
    });
    expect(toolRead.statusCode).toBe(200);
    expect(toolRead.json().skill.body).toContain("Run npm run build");

    // Toggle system skill enabled (allowed) vs edit/delete (403)
    const toggleSys = await daemon.fastify.inject({
      method: "PUT", url: `/api/skills/${encodeURIComponent(sysSkill.id)}`, headers,
      payload: { enabled: true },
    });
    expect(toggleSys.statusCode).toBe(200);
    expect(toggleSys.json().skill.enabled).toBe(true);

    const editSys = await daemon.fastify.inject({
      method: "PUT", url: `/api/skills/${encodeURIComponent(sysSkill.id)}`, headers,
      payload: { content: "hack" },
    });
    expect(editSys.statusCode).toBe(403);

    const delSys = await daemon.fastify.inject({
      method: "DELETE", url: `/api/skills/${encodeURIComponent(sysSkill.id)}`, headers,
    });
    expect(delSys.statusCode).toBe(403);

    // Update & delete custom skill
    const updGlobal = await daemon.fastify.inject({
      method: "PUT", url: `/api/skills/${encodeURIComponent(gSkill.id)}`, headers,
      payload: { description: "Updated review desc", enabled: false },
    });
    expect(updGlobal.statusCode).toBe(200);
    expect(updGlobal.json().skill.enabled).toBe(false);

    const delGlobal = await daemon.fastify.inject({
      method: "DELETE", url: `/api/skills/${encodeURIComponent(gSkill.id)}`, headers,
    });
    expect(delGlobal.statusCode).toBe(200);
  });

  it("connects to real stdio and HTTP MCP servers, exposes tools, calls them, and disconnects cleanly", async () => {
    // Stdio MCP
    const addedStdio = await daemon.fastify.inject({
      method: "POST", url: "/api/mcp", headers,
      payload: {
        name: "Mock Stdio",
        transport: "stdio",
        command: process.execPath,
        args: [mockMcpScript],
        scope: "global",
        enabled: true,
      },
    });
    expect(addedStdio.statusCode).toBe(200);
    const stdioSrv = addedStdio.json().server;
    expect(stdioSrv.status).toBe("connected");
    expect(stdioSrv.tools.map((t: { name: string }) => t.name)).toEqual(["echo_sum"]);

    // Verify exposed in /api/agent/tools with toolMeta
    const catalog = (await daemon.fastify.inject({ method: "GET", url: "/api/agent/tools", headers })).json();
    const exposedName = catalog.toolMeta.find((m: { category: string; originalName?: string }) => m.category === "mcp" && m.originalName === "echo_sum")?.name as string;
    expect(exposedName).toMatch(/^mcp__.*__echo_sum$/);

    // Direct /api/mcp/:id/call
    const directCall = await daemon.fastify.inject({
      method: "POST", url: `/api/mcp/${stdioSrv.id}/call`, headers,
      payload: { tool: "echo_sum", arguments: { a: 19, b: 23, label: "ans" } },
    });
    expect(directCall.statusCode).toBe(200);
    expect(directCall.json().result.content[0].text).toBe("ans=42");

    // Agent tool dispatch
    const agentCall = await daemon.fastify.inject({
      method: "POST", url: "/api/agent/tool", headers,
      payload: { name: exposedName, arguments: { a: 2, b: 5 } },
    });
    expect(agentCall.statusCode).toBe(200);
    expect(agentCall.json().content[0].text).toBe("7");

    // Disconnect removes tool from catalog
    const disc = await daemon.fastify.inject({ method: "POST", url: `/api/mcp/${stdioSrv.id}/disconnect`, headers });
    expect(disc.statusCode).toBe(200);
    expect(disc.json().server.status).toBe("disconnected");

    const catalogAfter = (await daemon.fastify.inject({ method: "GET", url: "/api/agent/tools", headers })).json();
    expect(catalogAfter.toolMeta.some((m: { name: string }) => m.name === exposedName)).toBe(false);

    // HTTP MCP (JSON + SSE responses)
    const addedHttp = await daemon.fastify.inject({
      method: "POST", url: "/api/mcp", headers,
      payload: { name: "Mock HTTP", transport: "http", url: httpMcpUrl, scope: "global", enabled: true },
    });
    expect(addedHttp.statusCode).toBe(200);
    const httpSrv = addedHttp.json().server;
    expect(httpSrv.status).toBe("connected");
    expect(httpSrv.tools.map((t: { name: string }) => t.name)).toEqual(["ping"]);

    const pingRes = await daemon.fastify.inject({
      method: "POST", url: `/api/mcp/${httpSrv.id}/call`, headers,
      payload: { tool: "ping", arguments: {} },
    });
    expect(pingRes.statusCode).toBe(200);
    expect(pingRes.json().result.content[0].text).toBe("pong-http");

    await daemon.fastify.inject({ method: "DELETE", url: `/api/mcp/${stdioSrv.id}`, headers });
    await daemon.fastify.inject({ method: "DELETE", url: `/api/mcp/${httpSrv.id}`, headers });
  });

  it("manages API keys with expiry, indefinite keys, expired rejection, and deletion", async () => {
    const indef = await daemon.fastify.inject({
      method: "POST", url: "/api/keys", headers,
      payload: { label: "Forever Key", expiresIn: "indefinite" },
    });
    expect(indef.statusCode).toBe(200);
    expect(indef.json().record.label).toBe("Forever Key");
    expect(indef.json().record.expiresAt).toBeNull();
    const indefKey = indef.json().key as string;
    const indefId = indef.json().record.id as string;

    const expired = await daemon.fastify.inject({
      method: "POST", url: "/api/keys", headers,
      payload: { label: "Old Key", expiresAt: Date.now() - 10_000 },
    });
    expect(expired.statusCode).toBe(200);
    expect(expired.json().record.expired).toBe(true);
    const expiredKey = expired.json().key as string;
    const expiredId = expired.json().record.id as string;

    const list = await daemon.fastify.inject({ method: "GET", url: "/api/keys", headers });
    expect(list.statusCode).toBe(200);
    expect(list.json().keys.length).toBe(2);

    // Indefinite key succeeds
    const okRes = await daemon.fastify.inject({
      method: "POST", url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${indefKey}` },
      payload: { model: "extfake/ext-m", messages: [{ role: "user", content: "hi" }], stream: false },
    });
    expect(okRes.statusCode).toBe(200);

    // Expired key returns 401 api_key_expired
    const expRes = await daemon.fastify.inject({
      method: "POST", url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${expiredKey}` },
      payload: { model: "extfake/ext-m", messages: [{ role: "user", content: "hi" }], stream: false },
    });
    expect(expRes.statusCode).toBe(401);
    expect(expRes.json().error.code).toBe("api_key_expired");

    // Wrong key returns 401 invalid_api_key
    const badRes = await daemon.fastify.inject({
      method: "POST", url: "/v1/chat/completions",
      headers: { authorization: "Bearer wrong-key" },
      payload: { model: "extfake/ext-m", messages: [{ role: "user", content: "hi" }], stream: false },
    });
    expect(badRes.statusCode).toBe(401);
    expect(badRes.json().error.code).toBe("invalid_api_key");

    // Delete both keys and verify missing id returns 404
    expect((await daemon.fastify.inject({ method: "DELETE", url: `/api/keys/${indefId}`, headers })).statusCode).toBe(200);
    expect((await daemon.fastify.inject({ method: "DELETE", url: `/api/keys/${expiredId}`, headers })).statusCode).toBe(200);
    expect((await daemon.fastify.inject({ method: "DELETE", url: `/api/keys/${expiredId}`, headers })).statusCode).toBe(404);
  });
});
