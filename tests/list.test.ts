import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initRoot } from "../src/core/root";
import { openHomeStore, openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "../src/cli/index.ts");
let tmp: string;
let repo: string;
let home: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-list-"));
  repo = path.join(tmp, "repo");
  home = path.join(tmp, "home");
  mkdirSync(home);
  const previousHome = process.env.TIERKEEP_HOME;
  process.env.TIERKEEP_HOME = home;
  try {
    initRoot(tmp);
    initRoot(repo);
    openHomeStore(home, { create: true }).close();
  } finally {
    if (previousHome === undefined) delete process.env.TIERKEEP_HOME;
    else process.env.TIERKEEP_HOME = previousHome;
  }
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function run(...args: string[]) {
  const child = Bun.spawn([process.execPath, CLI, "list", ...args], {
    cwd: repo,
    env: { ...process.env, TIERKEEP_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, status };
}

function seed() {
  for (const [tier, id, kind, body, uses] of [
    ["repo", "aaaaaaaa-repo", "decision", "ship behind flags", 2],
    ["tree", "bbbbbbbb-tree", "fact", "tree fact", 1],
    ["user", "cccccccc-user", "fact", "user fact", 3],
  ] as const) {
    const db =
      tier === "user"
        ? openHomeStore(home)
        : openStore(tier === "repo" ? repo : tmp);
    db.query(`INSERT INTO memories (id, kind, body, origin, created_at, updated_at, use_count)
      VALUES (?, ?, ?, 'cli', '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z', ?)`).run(
      id,
      kind,
      body,
      uses,
    );
    db.close();
  }
}

describe("tierkeep list", () => {
  test("empty cascade", async () => {
    const result = await run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no memories in range");
  });

  test("rows show fields in cascade order", async () => {
    seed();
    const result = await run();
    expect(result.status).toBe(0);
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toMatch(
      /^aaaaaaaa\s+repo\s+decision\s+2026-01-02\s+×2\s+ship behind flags$/,
    );
    expect(lines[1]).toMatch(
      /^bbbbbbbb\s+tree\s+fact\s+2026-01-02\s+×1\s+tree fact$/,
    );
    expect(lines[2]).toMatch(
      /^cccccccc\s+user\s+fact\s+2026-01-02\s+×3\s+user fact$/,
    );
    expect(lines.at(-1)).toBe("3 memories · repo 1 · tree 1 · user 1");
  });

  test("tier, kind and limit filter rows; count remains the whole cascade", async () => {
    seed();
    const tier = await run("--tier", "tree");
    expect(tier.status).toBe(0);
    expect(tier.stdout).toContain("bbbbbbbb");
    expect(tier.stdout).not.toContain("aaaaaaaa");
    expect(tier.stdout).not.toContain("cccccccc");
    expect(tier.stdout).toContain("3 memories · repo 1 · tree 1 · user 1");
    const kind = await run("--kind", "fact");
    expect(kind.status).toBe(0);
    expect(kind.stdout).not.toContain("aaaaaaaa");
    expect(kind.stdout).toContain("bbbbbbbb");
    expect(kind.stdout).toContain("cccccccc");
    const limit = await run("--limit", "2");
    expect(limit.status).toBe(0);
    expect(limit.stdout).toContain("aaaaaaaa");
    expect(limit.stdout).toContain("bbbbbbbb");
    expect(limit.stdout).not.toContain("cccccccc");
    expect(limit.stdout).toContain("3 memories · repo 1 · tree 1 · user 1");
  });

  test("kind and limit apply to the combined memory and raw-source list", async () => {
    seed();
    const db = openStore(repo);
    for (const id of ["raw-1", "raw-2"]) {
      db.query(
        `INSERT INTO raw_sources
           (id, path, sha256, size_bytes, excerpt, ingested_at, origin)
         VALUES (?, ?, ?, 1, 'x', '2026-01-02T00:00:00Z', 'cli')`,
      ).run(id, `/${id}.md`, id);
    }
    db.close();
    const kind = await run("--json", "--kind", "decision", "--limit", "1");
    expect(kind.status).toBe(0);
    expect(JSON.parse(kind.stdout)).toMatchObject([
      { id: "aaaaaaaa-repo", item_type: "memory" },
    ]);
    const combined = await run("--json", "--tier", "repo", "--limit", "2");
    expect(combined.status).toBe(0);
    expect(JSON.parse(combined.stdout)).toMatchObject([
      { id: "aaaaaaaa-repo", item_type: "memory" },
      { item_type: "raw_source" },
    ]);
    const plain = await run("--tier", "repo", "--limit", "1");
    expect(plain.stdout).not.toContain("raw sources:");
  });

  test("JSON is an array with each row's tier", async () => {
    seed();
    const result = await run("--json");
    expect(result.status).toBe(0);
    const rows = JSON.parse(result.stdout);
    expect(Array.isArray(rows)).toBe(true);
    expect(
      rows.map((row: { id: string; tier: string }) => [row.id, row.tier]),
    ).toEqual([
      ["aaaaaaaa-repo", "repo"],
      ["bbbbbbbb-tree", "tree"],
      ["cccccccc-user", "user"],
    ]);
  });

  test("invalid tier is a usage error naming valid tiers", async () => {
    const result = await run("--tier", "global");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("invalid --tier 'global'");
    expect(result.stderr).toContain("repo | tree | user");
  });
});
