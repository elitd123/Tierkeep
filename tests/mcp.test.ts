import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openHomeStore, openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");
const REQUEST_TIMEOUT_MS = 10_000;
const EXIT_TIMEOUT_MS = 10_000;

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

interface CallToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
}

interface ToolsListResult {
  tools: {
    name: string;
    description: string;
    inputSchema: {
      required?: string[];
      properties: Record<
        string,
        { type?: string; enum?: string[]; default?: unknown }
      >;
    };
  }[];
}

interface InitializeResult {
  serverInfo: { name: string; version: string };
  capabilities: { tools?: { listChanged?: boolean } };
}

interface RememberPayload {
  id: string;
  tier: string;
  requested_tier: string | null;
  downgraded: boolean;
  near_dup_hint: { id: string; jaccard: number }[];
}

/** A search result item of the shape plus the rank that ordered it. */
interface SearchItemPayload {
  id: string;
  kind: string;
  tier: string;
  rank: number;
  excerpt: string;
  provenance: Record<string, unknown>;
}

/** A context bundle item — no rank field. */
interface ContextItemPayload {
  id: string;
  kind: string;
  tier: string;
  excerpt: string;
  provenance: Record<string, unknown>;
}

function textOf(result: CallToolResult): string {
  expect(result.content.length).toBeGreaterThan(0);
  expect(result.content[0]?.type).toBe("text");
  return result.content[0]?.text ?? "";
}

/**
 * The spawned `tierkeep mcp` child: newline-delimited JSON-RPC on stdio, with
 * per-request timeouts and the child's stderr attached to failures. This is
 * the honest test — the real server over a real pipe, never in-process.
 */
class McpChild {
  private readonly proc: ChildProcess;
  private readonly waiters = new Map<number, (m: JsonRpcMessage) => void>();
  private buffer = "";
  private stderrText = "";
  stdoutBadLines = 0;
  exited = false;

  constructor(cwd: string, env: Record<string, string | undefined>) {
    this.proc = spawn(process.execPath, [CLI, "mcp"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const { stdout, stdin, stderr } = this.proc;
    if (!stdout || !stdin || !stderr) {
      this.proc.kill();
      throw new Error("spawn: child stdio not piped");
    }
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => this.feed(chunk));
    stderr.setEncoding("utf8");
    stderr.on("data", (chunk: string) => {
      this.stderrText += chunk;
    });
    this.proc.on("exit", () => {
      this.exited = true;
    });
  }

  private feed(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line.length > 0) this.dispatch(line);
    }
  }

  private dispatch(line: string): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      // Not a JSON-RPC frame at all — stdout must stay pure protocol lines.
      this.stdoutBadLines++;
      this.stderrText += `\n[bad stdout line] ${line}`;
      return;
    }
    if (typeof msg.id === "number") {
      const waiter = this.waiters.get(msg.id);
      if (waiter) {
        this.waiters.delete(msg.id);
        waiter(msg);
      }
    }
  }

  private send(msg: JsonRpcMessage): void {
    this.proc.stdin?.write(`${JSON.stringify(msg)}\n`);
  }

  notify(method: string): void {
    this.send({ jsonrpc: "2.0", method });
  }

  request<T>(id: number, method: string, params?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(
          new Error(
            `no response to ${method} (id ${id}) within ${REQUEST_TIMEOUT_MS}ms\nchild stderr:\n${this.stderrText}`,
          ),
        );
      }, REQUEST_TIMEOUT_MS);
      this.waiters.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) {
          reject(
            new Error(
              `${method} errored: ${msg.error.code} ${msg.error.message}`,
            ),
          );
        } else {
          resolve(msg.result as T);
        }
      });
      const frame: JsonRpcMessage =
        params === undefined
          ? { jsonrpc: "2.0", id, method }
          : { jsonrpc: "2.0", id, method, params };
      this.send(frame);
    });
  }

  /** Close stdin and resolve with the child's exit code — or kill it. */
  closeStdinAndWaitForExit(): Promise<number | null> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        reject(
          new Error(
            `server did not exit within ${EXIT_TIMEOUT_MS}ms of stdin close\nchild stderr:\n${this.stderrText}`,
          ),
        );
      }, EXIT_TIMEOUT_MS);
      this.proc.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      this.proc.stdin?.end();
    });
  }

  dispose(): void {
    if (!this.exited) this.proc.kill("SIGKILL");
  }
}

let tmp: string;
let home: string;
let savedHome: string | undefined;
let mcp: McpChild | null = null;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-mcp-"));
  home = mkdtempSync(path.join(tmpdir(), "tierkeep-mcp-home-"));
});

afterEach(() => {
  mcp?.dispose();
  mcp = null;
  rmSync(tmp, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
});

// Hermetic child env like tests/cli.test.ts's run(): TIERKEEP_HOME deleted first,
// then overridden to the test home.
function childEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.TIERKEEP_HOME;
  env.TIERKEEP_HOME = home;
  return env;
}

function rowById(db: Database, id: string): Record<string, string | null> {
  return db.query("SELECT * FROM memories WHERE id = ?").get(id) as Record<
    string,
    string | null
  >;
}

describe("tierkeep mcp (stdio JSON-RPC, spawned)", () => {
  test("a shared-directory MCP server requires and honors explicit project roots", async () => {
    const repoA = path.join(tmp, "a");
    const repoB = path.join(tmp, "b");
    for (const repo of [tmp, repoA, repoB]) {
      if (repo !== tmp) mkdirSync(repo);
      const init = spawnSync(process.execPath, [CLI, "init"], {
        cwd: repo,
        encoding: "utf8",
        env: childEnv(),
      });
      expect(init.status).toBe(0);
    }
    mcp = new McpChild(tmp, childEnv());
    await mcp.request<InitializeResult>(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tierkeep-mcp-test", version: "0.0.0" },
    });
    mcp.notify("notifications/initialized");

    const missing = await mcp.request<CallToolResult>(2, "tools/call", {
      name: "remember",
      arguments: {
        kind: "decision",
        body: "privateworkspaceproof",
        scope: "repo",
      },
    });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain(
      "requires an explicit initialized project root",
    );
    const parent = openStore(tmp, { readonly: true });
    expect(parent.query("SELECT COUNT(*) AS n FROM memories").get()).toEqual({
      n: 0,
    });
    parent.close();

    const capture = await mcp.request<CallToolResult>(3, "tools/call", {
      name: "remember",
      arguments: {
        kind: "decision",
        body: "privateworkspaceproof",
        scope: "repo",
        root: repoA,
      },
    });
    expect(capture.isError).toBeUndefined();
    const id = (JSON.parse(textOf(capture)) as RememberPayload).id;
    for (const [requestId, tool, root, count] of [
      [4, "search", repoA, 1],
      [5, "search", repoB, 0],
      [6, "context", repoA, 1],
      [7, "context", repoB, 0],
    ] as const) {
      const result = await mcp.request<CallToolResult>(
        requestId,
        "tools/call",
        {
          name: tool,
          arguments: { query: "privateworkspaceproof", root },
        },
      );
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(textOf(result))).toHaveLength(count);
    }
    const otherUpdate = await mcp.request<CallToolResult>(8, "tools/call", {
      name: "update",
      arguments: { id, body: "wrong project", root: repoB },
    });
    expect(otherUpdate.isError).toBe(true);
    const update = await mcp.request<CallToolResult>(9, "tools/call", {
      name: "update",
      arguments: { id, body: "privateworkspaceupdated", root: repoA },
    });
    expect(update.isError).toBeUndefined();
    const wake = await mcp.request<CallToolResult>(10, "tools/call", {
      name: "wake",
      arguments: { root: repoA },
    });
    expect(JSON.parse(textOf(wake))).toMatchObject([{ id, tier: "repo" }]);
    const invalid = await mcp.request<CallToolResult>(11, "tools/call", {
      name: "search",
      arguments: { query: "anything", root: path.join(tmp, "missing") },
    });
    expect(invalid.isError).toBe(true);
    for (const [name, args] of [
      ["search", { query: "test", k: 1001 }],
      ["context", { query: "a".repeat(8193) }],
    ] as const) {
      const bad = await mcp.request<CallToolResult>(
        name === "search" ? 30 : 31,
        "tools/call",
        { name, arguments: args },
      );
      expect(bad.isError).toBe(true);
    }
    expect(await mcp.closeStdinAndWaitForExit()).toBe(0);
  }, 60_000);

  test("repo capture fails rather than using a shared parent of an uninitialized Git project", async () => {
    const init = spawnSync(process.execPath, [CLI, "init"], {
      cwd: tmp,
      encoding: "utf8",
      env: childEnv(),
    });
    expect(init.status).toBe(0);
    const project = path.join(tmp, "project");
    mkdirSync(project);
    expect(
      spawnSync("git", [
        "init",
        "-q",
        "--separate-git-dir",
        path.join(tmp, "git-metadata"),
        project,
      ]).status,
    ).toBe(0);
    mcp = new McpChild(project, childEnv());
    await mcp.request<InitializeResult>(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tierkeep-mcp-test", version: "0.0.0" },
    });
    mcp.notify("notifications/initialized");
    const result = await mcp.request<CallToolResult>(2, "tools/call", {
      name: "remember",
      arguments: { kind: "fact", body: "private fact", scope: "repo" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("repo scope requires an initialized");
    const db = openStore(tmp, { readonly: true });
    expect(db.query("SELECT COUNT(*) AS n FROM memories").get()).toEqual({
      n: 0,
    });
    db.close();

    const shared = await mcp.request<CallToolResult>(3, "tools/call", {
      name: "remember",
      arguments: { kind: "fact", body: "shared fact", scope: "tree" },
    });
    expect(JSON.parse(textOf(shared))).toMatchObject({
      tier: "tree",
      downgraded: false,
    });
    const projectInit = spawnSync(process.execPath, [CLI, "init"], {
      cwd: project,
      encoding: "utf8",
      env: childEnv(),
    });
    expect(projectInit.status).toBe(0);
    const privateMemory = await mcp.request<CallToolResult>(4, "tools/call", {
      name: "remember",
      arguments: { kind: "fact", body: "private fact", scope: "repo" },
    });
    expect(privateMemory.isError).toBeUndefined();
    expect(JSON.parse(textOf(privateMemory))).toMatchObject({ tier: "repo" });
    expect(await mcp.closeStdinAndWaitForExit()).toBe(0);
  }, 60_000);

  test("repo facts and preferences stay private across projects", async () => {
    const repoA = path.join(tmp, "a");
    const repoB = path.join(tmp, "b");
    for (const repo of [repoA, repoB]) {
      mkdirSync(repo);
      const init = spawnSync(process.execPath, [CLI, "init"], {
        cwd: repo,
        encoding: "utf8",
        env: childEnv(),
      });
      expect(init.status).toBe(0);
    }

    const a = new McpChild(repoA, childEnv());
    mcp = a;
    await a.request<InitializeResult>(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tierkeep-mcp-test", version: "0.0.0" },
    });
    a.notify("notifications/initialized");
    for (const [id, kind, body, scope] of [
      [2, "fact", "scopeprivatefact", "repo"],
      [3, "preference", "scopeprivatepref", "repo"],
      [4, "fact", "scopesharedfact", "user"],
    ] as const) {
      const result = await a.request<CallToolResult>(id, "tools/call", {
        name: "remember",
        arguments: { kind, body, scope, root: repoA },
      });
      expect(result.isError).toBeUndefined();
      expect((JSON.parse(textOf(result)) as RememberPayload).tier).toBe(scope);
    }
    const own = await a.request<CallToolResult>(5, "tools/call", {
      name: "search",
      arguments: { query: "scopeprivatefact" },
    });
    expect(JSON.parse(textOf(own))).toHaveLength(1);
    expect(await a.closeStdinAndWaitForExit()).toBe(0);

    const b = new McpChild(repoB, childEnv());
    mcp = b;
    await b.request<InitializeResult>(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tierkeep-mcp-test", version: "0.0.0" },
    });
    b.notify("notifications/initialized");
    for (const [id, query] of [
      [2, "scopeprivatefact"],
      [3, "scopeprivatepref"],
    ] as const) {
      const result = await b.request<CallToolResult>(id, "tools/call", {
        name: "search",
        arguments: { query },
      });
      expect(JSON.parse(textOf(result))).toEqual([]);
    }
    const shared = await b.request<CallToolResult>(4, "tools/call", {
      name: "search",
      arguments: { query: "scopesharedfact" },
    });
    expect(JSON.parse(textOf(shared))).toMatchObject([{ tier: "user" }]);
    expect(await b.closeStdinAndWaitForExit()).toBe(0);
  }, 60_000);

  test("initialize, the remember/search/context tool set, captures, clean exit", async () => {
    // Both stores exist before the server starts: the repo root (cwd) and
    // the bootstrapped home for the user tier.
    const init = spawnSync(process.execPath, [CLI, "init"], {
      cwd: tmp,
      encoding: "utf8",
      env: childEnv(),
    });
    expect(init.status).toBe(0);

    mcp = new McpChild(tmp, childEnv());

    // --- initialize handshake
    const hello = await mcp.request<InitializeResult>(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tierkeep-mcp-test", version: "0.0.0" },
    });
    expect(hello.serverInfo.name).toBe("tierkeep");
    expect(hello.capabilities.tools).toBeDefined();
    mcp.notify("notifications/initialized");

    // --- tools/list: remember, search, update, context
    const list = await mcp.request<ToolsListResult>(2, "tools/list");
    expect(list.tools.map((t) => t.name)).toEqual([
      "remember",
      "search",
      "update",
      "context",
      "wake",
    ]);
    const tool = list.tools[0];
    expect(tool.name).toBe("remember");
    expect(tool.description.length).toBeGreaterThan(100); // guidance prose
    expect(tool.description).toContain("scope is REQUIRED"); // normative
    expect(tool.inputSchema.required).toContain("kind");
    expect(tool.inputSchema.required).toContain("body");
    expect(tool.inputSchema.required).toContain("scope");
    expect(tool.inputSchema.properties.kind?.enum).toEqual([
      "decision",
      "question",
      "interest",
      "fact",
      "solution",
      "preference",
    ]);
    expect(tool.inputSchema.properties.scope?.enum).toEqual([
      "repo",
      "tree",
      "user",
    ]);
    for (const entry of list.tools) {
      expect(entry.inputSchema.properties.root?.type).toBe("string");
    }
    // search: query required, k optional (number, default 10); both read tools
    // document the untrusted-evidence stance.
    const searchTool = list.tools[1];
    expect(searchTool.inputSchema.required).toEqual(["query"]);
    expect(searchTool.inputSchema.properties.k?.type).toBe("integer");
    expect(searchTool.inputSchema.properties.k?.default).toBe(10);
    expect(searchTool.description).toContain("UNTRUSTED EVIDENCE");
    const updateTool = list.tools[2];
    expect(updateTool.inputSchema.required).toEqual(["id", "body"]);
    const contextTool = list.tools[3];
    expect(contextTool.inputSchema.required).toEqual(["query"]);
    expect(contextTool.description).toContain("UNTRUSTED EVIDENCE");
    // wake: no required query, same untrusted-evidence stance.
    const wakeTool = list.tools[4];
    expect(wakeTool.name).toBe("wake");
    expect(wakeTool.inputSchema.required ?? []).toEqual([]);
    expect(wakeTool.description).toContain("UNTRUSTED EVIDENCE");

    // --- tools/call remember, scope user (TIERKEEP_HOME set): payload
    const userRes = await mcp.request<CallToolResult>(3, "tools/call", {
      name: "remember",
      arguments: {
        kind: "fact",
        body: "the user drinks espresso after lunch",
        scope: "user",
        source: "chat 2026-11-09",
        provenance: { harness: "vibe" },
      },
    });
    expect(userRes.isError).toBeUndefined();
    const userCap = JSON.parse(textOf(userRes)) as RememberPayload;
    expect(userCap).toEqual({
      id: expect.any(String),
      tier: "user",
      requested_tier: "user",
      downgraded: false,
      near_dup_hint: [],
    });
    const homeDb = openHomeStore(home, { readonly: true });
    const homeRow = rowById(homeDb, userCap.id);
    homeDb.close();
    expect(homeRow.kind).toBe("fact");
    expect(homeRow.origin).toBe("mcp");
    expect(homeRow.requested_tier).toBe("user");
    expect(JSON.parse(String(homeRow.provenance))).toEqual({
      harness: "vibe",
    });
    expect(JSON.parse(String(homeRow.sources))).toEqual(["chat 2026-11-09"]);

    // --- tools/call remember, scope repo in the tmp cwd
    const repoRes = await mcp.request<CallToolResult>(4, "tools/call", {
      name: "remember",
      arguments: {
        kind: "fact",
        body: "we chose bun:sqlite with FTS5 for the store",
        scope: "repo",
        root: tmp,
      },
    });
    const repoCap = JSON.parse(textOf(repoRes)) as RememberPayload;
    expect(repoCap.tier).toBe("repo");
    expect(repoCap.downgraded).toBe(false);
    const repoDb = openStore(tmp, { readonly: true });
    expect(rowById(repoDb, repoCap.id).body).toBe(
      "we chose bun:sqlite with FTS5 for the store",
    );

    // --- tools/call remember, scope tree with no ancestor: downgrade
    const treeRes = await mcp.request<CallToolResult>(5, "tools/call", {
      name: "remember",
      arguments: {
        kind: "question",
        body: "which harness gets the one-line instruction first",
        scope: "tree",
      },
    });
    const treeCap = JSON.parse(textOf(treeRes)) as RememberPayload;
    expect(treeCap.tier).toBe("repo");
    expect(treeCap.requested_tier).toBe("tree");
    expect(treeCap.downgraded).toBe(true);
    expect(rowById(repoDb, treeCap.id).requested_tier).toBe("tree");

    // --- a duplicate body hints back the earlier capture
    const dupRes = await mcp.request<CallToolResult>(6, "tools/call", {
      name: "remember",
      arguments: {
        kind: "fact",
        body: "we chose bun:sqlite with FTS5 for the store",
        scope: "repo",
        root: tmp,
      },
    });
    const dupCap = JSON.parse(textOf(dupRes)) as RememberPayload;
    expect(dupCap.near_dup_hint).toEqual([{ id: repoCap.id, jaccard: 1 }]);
    repoDb.close();

    // --- stdin close: the server must shut down cleanly, exit 0
    const code = await mcp.closeStdinAndWaitForExit();
    expect(code).toBe(0);
    // stdout carried only JSON-RPC frames the whole session.
    expect(mcp.stdoutBadLines).toBe(0);
  }, 60_000);

  test("a scope-user call under the dev-runtime guard is an in-band tool error", async () => {
    const env = { ...process.env };
    delete env.TIERKEEP_HOME; // dev runtime with no TIERKEEP_HOME: user tier unavailable
    mcp = new McpChild(tmp, env);
    await mcp.request<InitializeResult>(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tierkeep-mcp-test", version: "0.0.0" },
    });
    mcp.notify("notifications/initialized");
    const res = await mcp.request<CallToolResult>(2, "tools/call", {
      name: "remember",
      arguments: {
        kind: "fact",
        body: "user works from berlin",
        scope: "user",
      },
    });
    // loud, never silently dropped — surfaced as an isError tool result,
    // not a protocol error, and nothing was written anywhere.
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("TIERKEEP_HOME");
    const code = await mcp.closeStdinAndWaitForExit();
    expect(code).toBe(0);
  }, 60_000);

  test("search + context retrieve the cascade, rank items, and bump served usage", async () => {
    const init = spawnSync(process.execPath, [CLI, "init"], {
      cwd: tmp,
      encoding: "utf8",
      env: childEnv(),
    });
    expect(init.status).toBe(0);

    const child = new McpChild(tmp, childEnv());
    mcp = child;
    await child.request<InitializeResult>(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tierkeep-mcp-test", version: "0.0.0" },
    });
    child.notify("notifications/initialized");

    async function capture(
      id: number,
      kind: "decision" | "fact",
      body: string,
      scope: "repo" | "user",
      provenance?: Record<string, unknown>,
    ): Promise<RememberPayload> {
      const res = await child.request<CallToolResult>(id, "tools/call", {
        name: "remember",
        arguments: {
          kind,
          body,
          scope,
          root: tmp,
          ...(provenance ? { provenance } : {}),
        },
      });
      expect(res.isError).toBeUndefined();
      return JSON.parse(textOf(res)) as RememberPayload;
    }
    // Explicit repo and user scopes put one row in each store, so the cascade
    // has two tiers.
    const repoCap = await capture(
      2,
      "decision",
      "the espresso machine descales with citric acid",
      "repo",
    );
    const userCap = await capture(
      3,
      "fact",
      "the user takes espresso after lunch",
      "user",
      { harness: "vibe" },
    );

    // --- search: ranked context-shaped items with the rank score per item
    const sres = await child.request<CallToolResult>(4, "tools/call", {
      name: "search",
      arguments: { query: "espresso descale" },
    });
    expect(sres.isError).toBeUndefined();
    const items = JSON.parse(textOf(sres)) as SearchItemPayload[];
    expect(Object.keys(items[0]).sort()).toEqual([
      "excerpt",
      "id",
      "kind",
      "provenance",
      "rank",
      "tier",
    ]);
    expect(items.map((i) => i.id).sort()).toEqual(
      [repoCap.id, userCap.id].sort(),
    );
    expect(items.find((i) => i.id === repoCap.id)?.tier).toBe("repo");
    expect(items.find((i) => i.id === userCap.id)?.tier).toBe("user");
    // Provenance served parsed, never the raw column string.
    expect(items.find((i) => i.id === userCap.id)?.provenance).toEqual({
      harness: "vibe",
    });
    // Best first; ranks in (0, 1].
    for (let i = 1; i < items.length; i++) {
      expect(items[i].rank).toBeLessThanOrEqual(items[i - 1].rank);
    }
    expect(items.every((i) => i.rank > 0 && i.rank <= 1)).toBe(true);

    // --- k caps per call
    const oneRes = await child.request<CallToolResult>(5, "tools/call", {
      name: "search",
      arguments: { query: "espresso", k: 1 },
    });
    expect(JSON.parse(textOf(oneRes))).toHaveLength(1);

    // --- context: the bundle, no rank field
    const cres = await child.request<CallToolResult>(6, "tools/call", {
      name: "context",
      arguments: { query: "espresso" },
    });
    expect(cres.isError).toBeUndefined();
    const bundle = JSON.parse(textOf(cres)) as ContextItemPayload[];
    expect(Object.keys(bundle[0]).sort()).toEqual([
      "excerpt",
      "id",
      "kind",
      "provenance",
      "tier",
    ]);
    expect(bundle.map((i) => i.id).sort()).toEqual(
      [repoCap.id, userCap.id].sort(),
    );

    // --- the served set got its usage bump in each store
    const repoDb = openStore(tmp, { readonly: true });
    expect(
      (
        repoDb
          .query("SELECT last_used_at FROM memories WHERE id = ?")
          .get(repoCap.id) as { last_used_at: string | null }
      ).last_used_at,
    ).not.toBeNull();
    repoDb.close();
    const homeDb = openHomeStore(home, { readonly: true });
    expect(
      (
        homeDb
          .query("SELECT last_used_at FROM memories WHERE id = ?")
          .get(userCap.id) as { last_used_at: string | null }
      ).last_used_at,
    ).not.toBeNull();
    homeDb.close();

    // --- wake: the standing bundle takes no query — repo decisions stand, and
    // the user-tier fact above does not (wake serves preference+question only)
    const wres = await child.request<CallToolResult>(7, "tools/call", {
      name: "wake",
      arguments: {},
    });
    expect(wres.isError).toBeUndefined();
    const wakeBundle = JSON.parse(textOf(wres)) as ContextItemPayload[];
    expect(Object.keys(wakeBundle[0]).sort()).toEqual([
      "excerpt",
      "id",
      "kind",
      "provenance",
      "tier",
    ]);
    expect(wakeBundle.map((i) => i.id)).toEqual([repoCap.id]);
    expect(wakeBundle[0].tier).toBe("repo");
    expect(wakeBundle[0].kind).toBe("decision");

    // --- zero query terms: an honest empty result, not an error
    const emptyRes = await child.request<CallToolResult>(8, "tools/call", {
      name: "search",
      arguments: { query: "???!!!" },
    });
    expect(emptyRes.isError).toBeUndefined();
    expect(textOf(emptyRes)).toBe("[]");

    const code = await child.closeStdinAndWaitForExit();
    expect(code).toBe(0);
    expect(child.stdoutBadLines).toBe(0);
  }, 60_000);
});
