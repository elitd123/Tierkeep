import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeGlobalConfig } from "../src/core/globalConfig";
import { initRoot } from "../src/core/root";
import { openHomeStore, openStore } from "../src/db/store";

import { overview } from "../src/web/overview";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;
let repo: string;
let home: string;
let web: string;
let savedHome: string | undefined;
let children: ChildProcess[];

beforeEach(() => {
  // In-process initRoot must never touch a real home store.
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-serve-"));
  repo = path.join(tmp, "proj");
  home = path.join(tmp, "home");
  web = path.join(tmp, "web");
  mkdirSync(repo);
  mkdirSync(home);
  mkdirSync(web);
  children = [];
  initRoot(repo);
  // Seed one repo memory with a unique marker word and one home memory.
  const db = openStore(repo, { create: true });
  db.query(
    `INSERT INTO memories (id, kind, body, provenance, requested_tier, created_at, updated_at)
     VALUES ('seed-1', 'fact', 'the zqxmarker token is memorable', '{"source":"test"}', 'repo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  ).run();
  db.close();
  const homeDb = openHomeStore(home, { create: true });
  homeDb
    .query(
      `INSERT INTO memories (id, kind, body, created_at, updated_at)
       VALUES ('home-1', 'preference', 'user preference body words', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
    )
    .run();
  homeDb.close();
  writeGlobalConfig(home, { decayHalfLifeDays: 30, usageTracking: true });
  // Hand-written frontend stand-in.
  writeFileSync(
    path.join(web, "index.html"),
    "<!doctype html><html><head><title>tk-test</title></head><body>hi</body></html>\n",
  );
  writeFileSync(path.join(web, "app-abcXYZ12.js"), "// content hash");
  writeFileSync(path.join(web, "app.js"), 'console.log("tk app");\n');
});

afterEach(
  async () => {
    // Hook budget: Windows teardown + file-lock retries exceed the 5s default.
    for (const child of children) {
      if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    }
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null) return resolve();
            child.on("exit", () => resolve());
            setTimeout(() => {
              child.kill("SIGKILL");
              resolve();
            }, 5000);
          }),
      ),
    );
    children = [];
    // Windows file deletion of a tree a just-killed process held open races
    // the OS releasing the handles — retry briefly instead of dying on EBUSY.
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(tmp, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt >= 5 || process.platform !== "win32") throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      }
    }
    if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
  },
  { timeout: 20000 },
);

function childEnv(
  extra: Record<string, string> = {},
): Record<string, string | undefined> {
  const env = { ...process.env, ...extra };
  env.TIERKEEP_HOME = home;
  delete env.TIERKEEP_WEB_DIR;
  return env;
}

interface Running {
  child: ChildProcess;
  port: number;
}

/** Spawn `tierkeep serve` and resolve once the listening line is on stdout. */
function startServe(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<Running> {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: repo,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  return new Promise<Running>((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      reject(
        new Error(`no listening line within 15s; stdout=${out} stderr=${err}`),
      );
    }, 15000);
    child.stdout?.on("data", (d) => {
      out += d.toString();
      const m = out.match(
        /tierkeep serve listening on http:\/\/127\.0\.0\.1:(\d+)/,
      );
      if (m) {
        clearTimeout(timer);
        resolve({ child, port: Number(m[1]) });
      }
    });
    child.stderr?.on("data", (d) => {
      err += d.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(
        new Error(
          `serve exited before listening (code=${code}) stdout=${out} stderr=${err}`,
        ),
      );
    });
  });
}

/** One raw HTTP/1.1 request over a socket — controls bytes fetch would normalize. */
function rawRequest(port: number, raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let data = "";
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(data);
    }, 5000);
    sock.on("connect", () => sock.write(raw));
    sock.on("data", (d) => {
      data += d.toString();
    });
    sock.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/**
 * Stop a server child and assert it dies. Windows has no signal delivery to
 * piped children: SIGINT never arrives at all (the server would keep running
 * and poison every later test), and SIGTERM is an immediate TerminateProcess
 * — no graceful close, exit code null. The graceful-exit-0 property is POSIX
 * only; on Windows the assertion is just that the process dies.
 */
async function expectServerStops(
  child: ChildProcess,
  signal: "SIGINT" | "SIGTERM",
): Promise<void> {
  const graceful = process.platform !== "win32";
  child.kill(graceful ? signal : "SIGTERM");
  const exited = await new Promise<boolean>((resolve) => {
    if (child.exitCode !== null) return resolve(true);
    child.once("exit", () => resolve(true));
    setTimeout(() => resolve(false), 5000);
  });
  expect(exited).toBe(true);
  if (graceful) expect(child.exitCode).toBe(0);
}

test("overview caps previews, excludes metadata and groups dates by UTC instant", () => {
  const db = openStore(repo);
  try {
    const insert = db.query(
      "INSERT INTO memories(id,kind,body,created_at,provenance) VALUES(?,'fact',?,?,'private-metadata')",
    );
    for (let i = 1; i <= 7; i++) {
      insert.run(`item-${i}`, "x".repeat(305), `2026-03-0${i}T23:59:59-05:00`);
    }
  } finally {
    db.close();
  }
  const summary = overview(repo, true, new Date("2026-03-08T10:00:00Z"));
  expect(summary.stats.total).toBe(8);
  expect(summary.recent).toHaveLength(5);
  expect(summary.recent[0].id).toBe("item-7");
  expect(summary.recent[0].excerpt.length).toBe(200);
  expect(summary.daily.at(-1)).toEqual({ day: "03-08", count: 1 });
  expect(summary.daily.reduce((sum, d) => sum + d.count, 0)).toBe(7);
  expect(JSON.stringify(summary)).not.toContain("private-metadata");
});

describe("tierkeep serve", () => {
  test.skipIf(process.platform !== "win32")(
    "expands Windows 8.3 aliases before checking for hidden static files",
    async () => {
      const dashboard = path.join(web, "dashboard-assets");
      const hidden = path.join(dashboard, ".hidden-assets");
      mkdirSync(hidden, { recursive: true });
      writeFileSync(path.join(dashboard, "app.js"), "public");
      writeFileSync(path.join(hidden, "app.js"), "private");
      const shortName = (cwd: string, name: string) => {
        const result = spawnSync(
          "cmd.exe",
          ["/d", "/c", `for %I in (${name}) do @echo %~snxI`],
          { cwd, encoding: "utf8" },
        );
        expect(result.status).toBe(0);
        const short = result.stdout.trim();
        expect(short).not.toBe("");
        expect(existsSync(path.join(cwd, short))).toBe(true);
        return short;
      };
      const alias = shortName(dashboard, ".hidden-assets");
      if (alias.toLowerCase() === ".hidden-assets") return;
      const root = path.join(web, shortName(web, "dashboard-assets"));
      const { port } = await startServe(
        ["serve", "--port", "0", "--web-dir", root],
        childEnv(),
      );
      const base = `http://127.0.0.1:${port}`;
      expect((await fetch(`${base}/app.js`)).status).toBe(200);
      expect((await fetch(`${base}/${alias}/app.js`)).status).toBe(404);
    },
  );

  // Windows only creates symlinks with developer mode or admin rights, so
  // the staging itself is impossible on a stock runner.
  const testSymlinks = process.platform === "win32" ? test.skip : test;
  testSymlinks(
    "checks the final target of static files and directory indexes",
    async () => {
      const outside = `${web}-other`;
      mkdirSync(outside);
      writeFileSync(path.join(outside, "index.html"), "outside");
      symlinkSync(outside, path.join(web, "linked"));
      mkdirSync(path.join(web, "nested"));
      for (const file of ["file", "nested/index.html"]) {
        symlinkSync(path.join(outside, "index.html"), path.join(web, file));
      }
      symlinkSync("app.js", path.join(web, "alias.js"));
      const { port } = await startServe(
        ["serve", "--port", "0", "--web-dir", web],
        childEnv(),
      );
      const base = `http://127.0.0.1:${port}`;
      for (const file of ["file", "linked/index.html", "linked/", "nested/"]) {
        expect((await fetch(`${base}/${file}`)).status).toBe(403);
      }
      expect((await fetch(`${base}/alias.js`)).status).toBe(200);
    },
  );

  test("dashboard refuses cross-origin access and never caches memories", async () => {
    writeFileSync(path.join(web, ".env"), "private");
    writeFileSync(path.join(web, "home.sqlite"), "private");
    const { port } = await startServe(
      ["serve", "--port", "0", "--web-dir", web],
      childEnv(),
    );
    const base = `http://127.0.0.1:${port}`;
    for (const origin of [
      "https://example.com",
      "http://127.0.0.1:1234",
      "null",
    ]) {
      const response = await fetch(`${base}/api/memories`, {
        headers: { origin },
      });
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("zqxmarker");
    }
    const foreign = await fetch(`${base}/api/root`, {
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(foreign.status).toBe(403);
    const ok = await fetch(`${base}/api/memories`, {
      headers: { origin: base },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    const shell = await fetch(base);
    expect(shell.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(shell.headers.get("referrer-policy")).toBe("no-referrer");
    for (const name of [".env", "home.sqlite"])
      expect((await fetch(`${base}/${name}`)).status).toBe(404);
    for (const k of ["0", "-1", "1.5", "1001", "Infinity"])
      expect((await fetch(`${base}/api/search?q=test&k=${k}`)).status).toBe(
        400,
      );
  }, 30000);

  test("API routes, static files, method/host/traversal guards", async () => {
    const { child, port } = await startServe(
      ["serve", "--port", "0", "--web-dir", web],
      childEnv(),
    );
    try {
      const base = `http://127.0.0.1:${port}`;

      // /api/root
      const rootRes = await fetch(`${base}/api/root`);
      expect(rootRes.status).toBe(200);
      const rootBody = (await rootRes.json()) as {
        root: string | null;
        cwd: string;
        tiers: { dir: string; tier: string }[];
      };
      const rootDir = rootBody.root;
      expect(rootDir === repo || rootDir === realpathSync(repo)).toBe(true);
      expect(rootBody.tiers.map((t) => t.tier).sort()).toEqual([
        "repo",
        "user",
      ]);
      expect(rootBody.tiers.find((t) => t.tier === "user")?.dir).toBe(home);

      // /api/memories
      const memRes = await fetch(`${base}/api/memories`);
      expect(memRes.status).toBe(200);
      const mems = (await memRes.json()) as Record<string, unknown>[];
      const seed = mems.find((m) => m.id === "seed-1");
      expect(seed).toBeDefined();
      expect(seed?.kind).toBe("fact");
      expect(seed?.tier).toBe("repo");
      expect(seed?.excerpt).toBe("the zqxmarker token is memorable");
      expect(seed?.provenance).toEqual({ source: "test" });
      expect(seed?.requestedTier).toBe("repo");
      expect(typeof seed?.useCount).toBe("number");
      expect(mems.some((m) => m.id === "home-1" && m.tier === "user")).toBe(
        true,
      );

      // /api/stats
      const statsRes = await fetch(`${base}/api/stats`);
      expect(statsRes.status).toBe(200);
      const stats = (await statsRes.json()) as Record<string, unknown>;
      expect(stats.total).toBe(2);
      expect((stats.byTier as Record<string, number>).repo).toBe(1);
      expect((stats.byTier as Record<string, number>).user).toBe(1);
      expect(stats.decided).toBe(1);
      expect(stats.mismatched).toBe(0);
      expect(stats.neverUsed).toBe(2);
      expect(stats.questionsOpen).toBe(0);
      const overviewResponse = await fetch(`${base}/api/overview`);
      expect(overviewResponse.status).toBe(200);
      const overview = (await overviewResponse.json()) as {
        stats: unknown;
        recent: { id: string }[];
        daily: unknown[];
      };
      expect(overview.stats).toEqual(stats);
      expect(overview.recent.map((m) => m.id)).toEqual(["home-1", "seed-1"]);
      expect(overview.recent[0]).not.toHaveProperty("provenance");
      expect(overview.daily).toHaveLength(30);

      // /api/search?q=
      const searchRes = await fetch(
        `${base}/api/search?q=${encodeURIComponent("zqxmarker")}`,
      );
      expect(searchRes.status).toBe(200);
      const hits = (await searchRes.json()) as { id: string }[];
      expect(hits.some((h) => h.id === "seed-1")).toBe(true);

      // /api/context?q=
      const ctxRes = await fetch(`${base}/api/context?q=zqxmarker`);
      expect(ctxRes.status).toBe(200);
      expect(await ctxRes.json()).toContainEqual(
        expect.objectContaining({ id: "seed-1" }),
      );
      const db = openStore(repo, { readonly: true });
      try {
        expect(
          db
            .query(
              "SELECT use_count, last_used_at FROM memories WHERE id = 'seed-1'",
            )
            .get(),
        ).toEqual({ use_count: 0, last_used_at: null });
      } finally {
        db.close();
      }

      // /api/graph
      const graphRes = await fetch(`${base}/api/graph`);
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as {
        nodes: { id: string }[];
        edges: unknown[];
      };
      expect(Array.isArray(graph.nodes)).toBe(true);
      expect(Array.isArray(graph.edges)).toBe(true);
      expect(graph.nodes.some((n) => n.id === "seed-1")).toBe(true);

      // POST -> 405
      const postRes = await fetch(`${base}/api/search?q=x`, {
        method: "POST",
      });
      expect(postRes.status).toBe(405);

      // Evil Host header -> 403
      const evilRes = await fetch(`${base}/api/root`, {
        headers: { host: "evil.example" },
      });
      expect(evilRes.status).toBe(403);

      // Path traversal (raw bytes, %2e%2e survives to the server) -> not 200
      const traversal = await rawRequest(
        port,
        `GET /%2e%2e/%2e%2e/etc/passwd HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      const statusLine = traversal.split("\r\n")[0] ?? "";
      expect(statusLine).toContain("HTTP/1.1");
      expect(statusLine).not.toContain(" 200 ");
      expect(traversal).not.toContain("root:");

      // Static: / serves index.html, /app.js serves JS
      const indexRes = await fetch(`${base}/`);
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get("content-type")).toContain("text/html");
      expect(await indexRes.text()).toContain("<title>tk-test</title>");
      // The html shell must never be cached; hashed assets are immutable.
      expect(indexRes.headers.get("cache-control")).toBe("no-store");

      const jsRes = await fetch(`${base}/app.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toContain("javascript");
      expect(jsRes.headers.get("cache-control")).toBe("no-store");
      const hashed = await fetch(`${base}/app-abcXYZ12.js`);
      expect(hashed.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(await jsRes.text()).toContain("tk app");

      const missingRes = await fetch(`${base}/missing.txt`);
      expect(missingRes.status).toBe(404);
    } finally {
      await expectServerStops(child, "SIGTERM");
    }
  }, 30000);

  test("source mode discovers the built dashboard or falls back to API only", async () => {
    const { child, port } = await startServe(
      ["serve", "--port", "0"],
      childEnv(),
    );
    try {
      const base = `http://127.0.0.1:${port}`;
      const rootRes = await fetch(`${base}/api/root`);
      expect(rootRes.status).toBe(200);
      const indexRes = await fetch(`${base}/`);
      expect(indexRes.status).toBe(200);
      if (existsSync(path.resolve(import.meta.dir, "../web/dist/index.html"))) {
        expect(indexRes.headers.get("content-type")).toContain("text/html");
        return;
      }
      expect(indexRes.headers.get("content-type")).toContain("text/plain");
      expect(await indexRes.text()).toContain("API only");
      const otherRes = await fetch(`${base}/app.js`);
      expect(otherRes.status).toBe(404);
    } finally {
      await expectServerStops(child, "SIGINT");
    }
  }, 30000);
});

describe("/api/update", () => {
  test("reports update availability from a git source fixture", async () => {
    // A local git repo stands in for the GitHub remote; the env override also
    // re-enables checks in the dev runtime the tests run under, and exercises
    // the real clone path end to end.
    const origin = path.join(tmp, "origin");
    mkdirSync(origin);
    writeFileSync(path.join(origin, "package.json"), '{"version":"99.0.0"}\n');
    const git = (args: string[]) =>
      spawnSync("git", args, { cwd: origin, encoding: "utf8" });
    for (const args of [
      ["init", "-b", "main"],
      ["add", "package.json"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "x"],
    ]) {
      const res = git(args);
      expect(res.status).toBe(0);
    }
    const env = childEnv({
      TIERKEEP_UPDATE_SOURCE_URL: origin,
      TIERKEEP_UPDATE_CHECK: "1",
    });
    const { port } = await startServe(["serve", "--port", "0"], env);
    const res = await fetch(`http://127.0.0.1:${port}/api/update`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      latest: string | null;
      updateAvailable: boolean;
      error: string | null;
    };
    expect(body.error).toBeNull();
    expect(body.latest).toBe("99.0.0");
    expect(body.updateAvailable).toBe(true);
  });

  test("skips the network in a dev runtime without the override", async () => {
    const env = childEnv();
    delete env.TIERKEEP_UPDATE_SOURCE_URL;
    delete env.TIERKEEP_UPDATE_CHECK;
    const { port } = await startServe(["serve", "--port", "0"], env);
    const res = await fetch(`http://127.0.0.1:${port}/api/update`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      updateAvailable: boolean;
      error: string | null;
    };
    expect(body.updateAvailable).toBe(false);
    expect(body.error).toBeNull();
  });
});
