import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, writeConfig } from "../src/core/config";
import { writeGlobalConfig } from "../src/core/globalConfig";
import { initRoot } from "../src/core/root";
import { openHomeStore, openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-search-cli-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// TIERKEEP_HOME is always deleted from the child env first (hermetic: every spawn
// runs as the dev runtime from bun test), then the per-call overrides apply.
function run(args: string[], cwd = tmp, env: Record<string, string> = {}) {
  const childEnv = { ...process.env };
  delete childEnv.TIERKEEP_HOME;
  Object.assign(childEnv, env);
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: childEnv,
  });
}

interface SeedRow {
  id: string;
  kind: string;
  body: string;
  createdAt: string;
  lastUsedAt?: string | null;
}

function insertRows(db: Database, rows: SeedRow[]): void {
  const stmt = db.query(
    `INSERT INTO memories (id, kind, body, created_at, updated_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(
      r.id,
      r.kind,
      r.body,
      r.createdAt,
      r.createdAt,
      r.lastUsedAt ?? null,
    );
  }
}

function seedRoot(rootDir: string, rows: SeedRow[]): void {
  const db = openStore(rootDir, { create: true }); // rw open: creates + migrates the store
  insertRows(db, rows);
  db.close();
}

function seedHome(homeDir: string, rows: SeedRow[]): void {
  const db = openHomeStore(homeDir, { create: true });
  insertRows(db, rows);
  db.close();
}

/** repo root (tmp/proj) under a tree root (tmp), plus a configured home. */
function twoTierFixture(
  repoRows: SeedRow[],
  treeRows: SeedRow[],
  userRows: SeedRow[],
): { tree: string; repo: string; home: string } {
  const tree = tmp;
  const repo = path.join(tmp, "proj");
  const home = path.join(tmp, "home");
  mkdirSync(home);
  initRoot(repo);
  initRoot(tree);
  seedRoot(repo, repoRows);
  seedRoot(tree, treeRows);
  seedHome(home, userRows);
  writeGlobalConfig(home, { decayHalfLifeDays: 30, usageTracking: true });
  return { repo, tree, home };
}

/** One parsed human-readable search line. */
interface SearchLine {
  id: string;
  tier: string;
  kind: string;
  rank: number;
  excerpt: string;
}

function parseSearchLines(stdout: string): SearchLine[] {
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [id, tier, kind, rank, ...excerpt] = line.split("  ");
      expect(rank).toMatch(/^[01](\.\d+)?$/);
      return {
        id,
        tier,
        kind,
        rank: Number(rank),
        excerpt: excerpt.join("  "),
      };
    });
}

/** Fresh seeds decay at most a few ms — the CLI's `t` is the real now. */
const FRESH = new Date(Date.now() - 60_000).toISOString();
const ANCIENT = "2020-01-01T00:00:00Z";

describe("tierkeep search (CLI)", () => {
  test("human-readable lines across the cascade: id, tier, kind, rank, best first", () => {
    const { repo, home } = twoTierFixture(
      [
        {
          id: "r-fresh",
          kind: "fact",
          body: "espresso fresh repo",
          createdAt: FRESH,
        },
        {
          id: "r-stale",
          kind: "decision",
          body: "espresso stale repo",
          createdAt: ANCIENT,
        },
      ],
      [
        {
          id: "t-fresh",
          kind: "fact",
          body: "espresso fresh tree",
          createdAt: FRESH,
        },
      ],
      [
        {
          id: "u-fresh",
          kind: "preference",
          body: "espresso fresh user",
          createdAt: FRESH,
        },
      ],
    );
    const r = run(["search", "espresso"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    const lines = parseSearchLines(r.stdout);
    expect(lines).toHaveLength(4);
    expect(lines.map((l) => l.id)).toContain("r-stale");
    // Every result carries its tier tag; ranks never increase down the list.
    expect(new Set(lines.map((l) => l.tier))).toEqual(
      new Set(["repo", "tree", "user"]),
    );
    for (let i = 1; i < lines.length; i++) {
      expect(lines[i].rank).toBeLessThanOrEqual(lines[i - 1].rank);
    }
    // The ancient memory hit the 0.01 floor and serves last.
    expect(lines[3].id).toBe("r-stale");
    expect(lines[3].rank).toBe(0.01);
    // Line shape: id, tier, kind, rank, excerpt — excerpt whitespace-collapsed.
    expect(r.stdout).toContain(
      "r-stale  repo  decision  0.0100  espresso stale repo",
    );
  });

  test("K: default 10 items, --k caps per call, invalid --k is a usage error", () => {
    const repo = tmp;
    initRoot(repo);
    seedRoot(
      repo,
      Array.from({ length: 12 }, (_, i) => ({
        id: `g-${String(i).padStart(2, "0")}`,
        kind: "fact",
        body: `espresso variant ${i + 1}`,
        createdAt: FRESH,
      })),
    );
    const def = run(["search", "espresso"], repo);
    expect(def.status).toBe(0);
    expect(parseSearchLines(def.stdout)).toHaveLength(10);
    const capped = run(["search", "espresso", "--k", "3"], repo);
    expect(capped.status).toBe(0);
    expect(parseSearchLines(capped.stdout)).toHaveLength(3);
    expect(run(["search", "espresso", "--k", "abc"], repo).status).toBe(2);
    expect(run(["search", "espresso", "--k", "0"], repo).status).toBe(2);
  });

  test("--no-home: no user-tier lines even with a seeded home", () => {
    const { repo, home } = twoTierFixture(
      [{ id: "r-1", kind: "fact", body: "espresso repo", createdAt: FRESH }],
      [{ id: "t-1", kind: "fact", body: "espresso tree", createdAt: FRESH }],
      [{ id: "u-1", kind: "fact", body: "espresso user", createdAt: FRESH }],
    );
    const r = run(["search", "espresso", "--no-home"], repo, {
      TIERKEEP_HOME: home,
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    const ids = parseSearchLines(r.stdout).map((l) => [l.id, l.tier]);
    expect(ids).toEqual([
      ["r-1", "repo"],
      ["t-1", "tree"],
    ]);
  });

  test("--no-home reads ignore even a malformed user configuration", () => {
    const { repo, home } = twoTierFixture(
      [{ id: "r-1", kind: "fact", body: "espresso repo", createdAt: FRESH }],
      [],
      [],
    );
    writeFileSync(path.join(home, "tierkeep.config.json"), "{broken");
    for (const args of [
      ["search", "espresso"],
      ["context", "espresso"],
      ["wake"],
      ["lint"],
    ]) {
      const r = run([...args, "--no-home"], repo, { TIERKEEP_HOME: home });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
    }
  });

  test("missing home store: stderr warn, repo+tree still served, exit 0", () => {
    const { repo } = twoTierFixture(
      [{ id: "r-1", kind: "fact", body: "espresso repo", createdAt: FRESH }],
      [{ id: "t-1", kind: "fact", body: "espresso tree", createdAt: FRESH }],
      [{ id: "u-1", kind: "fact", body: "espresso user", createdAt: FRESH }],
    );
    const missing = path.join(tmp, "missing-home");
    mkdirSync(missing);
    writeGlobalConfig(missing, { decayHalfLifeDays: 30, usageTracking: true });
    const r = run(["search", "espresso"], repo, { TIERKEEP_HOME: missing });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("warn: home store not found");
    expect(parseSearchLines(r.stdout).map((l) => l.id)).toEqual(["r-1", "t-1"]);
  });

  test("usage errors and help coverage", () => {
    const repo = tmp;
    initRoot(repo);
    const noQuery = run(["search"], repo);
    expect(noQuery.status).toBe(2);
    expect(noQuery.stderr).toContain("usage: tierkeep search");
    const help = run(["help"]);
    expect(help.stdout).toContain("tierkeep search");
    expect(help.stdout).toContain("tierkeep context");
    expect(help.stdout).toContain("tools: remember, search, context");
  });

  test("determinism: identical query/corpus/config prints byte-identical output after a process restart", () => {
    const repo = tmp;
    const treeRows = [
      {
        id: "a-201",
        kind: "fact",
        body: "ancient espresso corpus tree",
        createdAt: ANCIENT,
      },
      {
        id: "a-199",
        kind: "fact",
        body: "another ancient espresso tree",
        createdAt: ANCIENT,
      },
    ];
    const repoRows = [
      {
        id: "a-300",
        kind: "decision",
        body: "ancient espresso corpus repo",
        createdAt: ANCIENT,
      },
      {
        id: "a-100",
        kind: "preference",
        body: "more ancient espresso repo",
        createdAt: ANCIENT,
      },
    ];
    initRoot(repo);
    initRoot(tmp);
    seedRoot(repo, repoRows);
    seedRoot(tmp, treeRows);
    // usageTracking off: the corpus must stay identical under reads, and the
    // ancient seeds put every rank on the 0.01 floor — so the merged order is
    // id ASC and the output is immune to the real clock the CLI runs on.
    writeConfig(repo, { ...loadConfig(repo), usageTracking: false });
    writeConfig(tmp, { ...loadConfig(tmp), usageTracking: false });

    const first = run(["search", "espresso"], repo);
    expect(first.status).toBe(0);
    const second = run(["search", "espresso"], repo);
    expect(second.status).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(parseSearchLines(first.stdout).map((l) => l.id)).toEqual([
      "a-100",
      "a-199",
      "a-201",
      "a-300",
    ]);
    for (const line of parseSearchLines(first.stdout)) {
      expect(line.rank).toBe(0.01);
    }
  });
});

describe("tierkeep context (CLI)", () => {
  test("prints the bundle as one JSON line: id, kind, tier, provenance, excerpt", () => {
    const { repo, home } = twoTierFixture(
      [
        {
          id: "r-1",
          kind: "decision",
          body: "we drink espresso at the repo",
          createdAt: FRESH,
        },
      ],
      [],
      [
        {
          id: "u-1",
          kind: "preference",
          body: "the user grades espresso beans",
          createdAt: FRESH,
        },
      ],
    );
    // --no-home: proof the flag threads through to the context verb too.
    const r = run(["context", "espresso", "--no-home"], repo, {
      TIERKEEP_HOME: home,
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    const bundle = JSON.parse(r.stdout) as Record<string, unknown>[];
    expect(bundle).toEqual([
      {
        id: "r-1",
        kind: "decision",
        tier: "repo",
        excerpt: "we drink espresso at the repo",
        provenance: {},
      },
    ]);
    expect(Object.keys(bundle[0]).sort()).toEqual([
      "excerpt",
      "id",
      "kind",
      "provenance",
      "tier",
    ]);
  });

  test("usage error without a query", () => {
    const repo = tmp;
    initRoot(repo);
    const r = run(["context"], repo);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("usage: tierkeep context");
  });
});
