import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, writeConfig } from "../src/core/config";
import { initRoot } from "../src/core/root";
import { openHomeStore, openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-export-"));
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

/** One seeded `memories` row. `requestedTier` omitted = CLI default capture
 * (NULL because a default is not a placement decision). */
interface SeedRow {
  id: string;
  kind: string;
  body: string;
  requestedTier?: string | null;
  origin?: string;
  reviewState?: string;
  provenance?: Record<string, unknown>;
  questionStatus?: string | null;
  sources?: string[];
  createdAt?: string;
  lastUsedAt?: string | null;
  useCount?: number;
}

const DEFAULT_AT = "2026-01-01T00:00:00Z";

function insertRows(db: Database, rows: SeedRow[]): void {
  const stmt = db.query(
    `INSERT INTO memories (id, kind, body, review_state, origin, provenance,
       question_status, requested_tier, sources, created_at, updated_at,
       last_used_at, use_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(
      r.id,
      r.kind,
      r.body,
      r.reviewState ?? "candidate",
      r.origin ?? "cli",
      JSON.stringify(r.provenance ?? {}),
      r.questionStatus ?? null,
      r.requestedTier ?? null,
      JSON.stringify(r.sources ?? []),
      r.createdAt ?? DEFAULT_AT,
      r.createdAt ?? DEFAULT_AT,
      r.lastUsedAt ?? null,
      r.useCount ?? 0,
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

/** Repo root (tmp/proj), tree ancestor root (tmp), seeded home. Rows carry
 * distinct requested_tier values, inserted out of id order per store. */
function twoTierFixture(): { tree: string; repo: string; home: string } {
  const tree = tmp;
  const repo = path.join(tmp, "proj");
  const home = path.join(tmp, "home");
  mkdirSync(home);
  initRoot(tree);
  initRoot(repo);
  seedRoot(repo, [
    {
      id: "r-m",
      kind: "decision",
      body: "repo decisions ship behind flags",
      requestedTier: "repo",
    },
    {
      // An agent-chosen user scope that landed at repo tier.
      id: "r-a",
      kind: "fact",
      body: "a user fact that landed at repo tier",
      requestedTier: "user",
      provenance: { harness: "vibe", session: "s-1" },
      sources: ["conv-42#L10"],
      createdAt: "2026-01-02T03:04:05.678Z",
    },
    // r-b: CLI default capture — requested_tier NULL
    { id: "r-b", kind: "preference", body: "always use bun" },
  ]);
  seedRoot(tree, [
    {
      id: "t-b",
      kind: "interest",
      body: "how per-store rank merge behaves under decay",
      requestedTier: "tree",
    },
    {
      id: "t-a",
      kind: "solution",
      body: "tail recursion broke under bun; use a trampoline",
      requestedTier: "tree",
      lastUsedAt: "2026-02-01T00:00:00Z",
      useCount: 2,
    },
  ]);
  seedHome(home, [
    {
      id: "u-b",
      kind: "fact",
      body: "deep-focus blocks land on Tuesdays",
      requestedTier: "user",
      provenance: { harness: "codex", session: "c-9" },
    },
    {
      id: "u-a",
      kind: "question",
      body: "which storage scope should we use?",
      requestedTier: "user",
      origin: "mcp",
      questionStatus: "open",
    },
  ]);
  return { tree, repo, home };
}

function parseLines(stdout: string): Record<string, unknown>[] {
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

// The record = every memories column + tier, key set sorted.
const RECORD_KEYS = [
  "answer_ref",
  "body",
  "created_at",
  "id",
  "kind",
  "last_used_at",
  "origin",
  "provenance",
  "question_status",
  "requested_tier",
  "review_state",
  "sources",
  "supersedes",
  "tier",
  "updated_at",
  "use_count",
];

describe("tierkeep export --jsonl", () => {
  test("full cascade: repo < tree < user order, id ASC per store, every column round-trips", () => {
    const { repo, home } = twoTierFixture();
    const r = run(["export", "--jsonl"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");

    const recs = parseLines(r.stdout);
    expect(recs.length).toBe(7);
    expect(Object.keys(recs[0]).sort()).toEqual(RECORD_KEYS);

    // Walk order: repo lines precede tree lines precede user lines.
    expect(recs.map((m) => m.tier)).toEqual([
      "repo",
      "repo",
      "repo",
      "tree",
      "tree",
      "user",
      "user",
    ]);
    // id-ASC inside each store (seeds were inserted out of order).
    expect(recs.map((m) => m.id)).toEqual([
      "r-a",
      "r-b",
      "r-m",
      "t-a",
      "t-b",
      "u-a",
      "u-b",
    ]);

    // Unmodified column values, JSON.parse'd back per line.
    expect(recs[0]).toEqual({
      id: "r-a",
      kind: "fact",
      body: "a user fact that landed at repo tier",
      review_state: "candidate",
      origin: "cli",
      provenance: JSON.stringify({ harness: "vibe", session: "s-1" }),
      question_status: null,
      answer_ref: null,
      supersedes: null,
      requested_tier: "user",
      sources: JSON.stringify(["conv-42#L10"]),
      created_at: "2026-01-02T03:04:05.678Z",
      updated_at: "2026-01-02T03:04:05.678Z",
      last_used_at: null,
      use_count: 0,
      tier: "repo",
    });
    expect(recs[1]).toEqual({
      id: "r-b",
      kind: "preference",
      body: "always use bun",
      review_state: "candidate",
      origin: "cli",
      provenance: "{}",
      question_status: null,
      answer_ref: null,
      supersedes: null,
      requested_tier: null,
      sources: "[]",
      created_at: DEFAULT_AT,
      updated_at: DEFAULT_AT,
      last_used_at: null,
      use_count: 0,
      tier: "repo",
    });
    expect(recs[3]).toEqual({
      id: "t-a",
      kind: "solution",
      body: "tail recursion broke under bun; use a trampoline",
      review_state: "candidate",
      origin: "cli",
      provenance: "{}",
      question_status: null,
      answer_ref: null,
      supersedes: null,
      requested_tier: "tree",
      sources: "[]",
      created_at: DEFAULT_AT,
      updated_at: DEFAULT_AT,
      last_used_at: "2026-02-01T00:00:00Z",
      use_count: 2,
      tier: "tree",
    });
    expect(recs[5]).toEqual({
      id: "u-a",
      kind: "question",
      body: "which storage scope should we use?",
      review_state: "candidate",
      origin: "mcp",
      provenance: "{}",
      question_status: "open",
      answer_ref: null,
      supersedes: null,
      requested_tier: "user",
      sources: "[]",
      created_at: DEFAULT_AT,
      updated_at: DEFAULT_AT,
      last_used_at: null,
      use_count: 0,
      tier: "user",
    });

    // Identical corpus → identical file: gate runs are diffable.
    const again = run(["export", "--jsonl"], repo, { TIERKEEP_HOME: home });
    expect(again.status).toBe(0);
    expect(again.stdout).toBe(r.stdout);
  });

  test("cascade:false on the middle root cuts the walk there: below it + the cutoff root + home", () => {
    const top = tmp;
    const mid = path.join(tmp, "client");
    const repo = path.join(mid, "proj");
    const home = path.join(tmp, "home");
    mkdirSync(home);
    initRoot(top);
    initRoot(mid);
    initRoot(repo);
    seedRoot(repo, [
      {
        id: "r-a",
        kind: "fact",
        body: "repo fact",
        requestedTier: "repo",
      },
    ]);
    seedRoot(mid, [
      {
        id: "m-a",
        kind: "solution",
        body: "client-tree fix",
        requestedTier: "tree",
      },
    ]);
    seedRoot(top, [
      {
        id: "x-a",
        kind: "interest",
        body: "top-of-tree interest",
        requestedTier: "tree",
      },
    ]);
    seedHome(home, [
      {
        id: "u-a",
        kind: "preference",
        body: "prefer measured gates",
        requestedTier: "user",
      },
    ]);

    // Full walk first: everything is in range.
    const full = run(["export", "--jsonl"], repo, { TIERKEEP_HOME: home });
    expect(full.status).toBe(0);
    expect(parseLines(full.stdout).map((m) => [m.id, m.tier])).toEqual([
      ["r-a", "repo"],
      ["m-a", "tree"],
      ["x-a", "tree"],
      ["u-a", "user"],
    ]);

    // cascade:false on mid stops the walk at mid — mid stays in range
    // (collectRoots pushes then breaks), roots above it never export.
    writeConfig(mid, { ...loadConfig(mid), cascade: false });
    const cut = run(["export", "--jsonl"], repo, { TIERKEEP_HOME: home });
    expect(cut.status).toBe(0);
    expect(cut.stderr).toBe("");
    expect(parseLines(cut.stdout).map((m) => [m.id, m.tier])).toEqual([
      ["r-a", "repo"],
      ["m-a", "tree"],
      ["u-a", "user"],
    ]);
    expect(cut.stdout).not.toContain("x-a");
  });

  test("--no-home emits no user lines and no warn even with a seeded home", () => {
    const { repo, home } = twoTierFixture();
    const r = run(["export", "--jsonl", "--no-home"], repo, {
      TIERKEEP_HOME: home,
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    const recs = parseLines(r.stdout);
    expect(recs.every((m) => m.tier !== "user")).toBe(true);
    expect(recs.map((m) => m.id)).toEqual(["r-a", "r-b", "r-m", "t-a", "t-b"]);
  });

  test("TIERKEEP_HOME set but home.sqlite missing: stderr warn, repo+tree lines emit, exit 0", () => {
    const { repo } = twoTierFixture();
    const missing = path.join(tmp, "missing-home");
    mkdirSync(missing);
    const r = run(["export", "--jsonl"], repo, { TIERKEEP_HOME: missing });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("warn");
    expect(r.stderr).toContain("home store not found");
    const recs = parseLines(r.stdout);
    expect(recs.map((m) => m.id)).toEqual(["r-a", "r-b", "r-m", "t-a", "t-b"]);
    expect(recs.every((m) => m.tier !== "user")).toBe(true);
  });

  test("no --jsonl is a usage error: exit 2", () => {
    const { repo } = twoTierFixture();
    const r = run(["export"], repo);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("usage: tierkeep export --jsonl");
    expect(run(["export", "--no-home"], repo).status).toBe(2);
    expect(run(["help"]).stdout).toContain("tierkeep export --jsonl");
  });

  test("--since includes the boundary and newer rows, excluding older rows", () => {
    const { repo, home } = twoTierFixture();
    const db = openStore(repo);
    db.query("UPDATE memories SET created_at = ? WHERE id = ?").run(
      "2026-01-02T00:00:00Z",
      "r-b",
    );
    db.close();

    const r = run(
      ["export", "--jsonl", "--since", "2026-01-02T00:00:00Z"],
      repo,
      {
        TIERKEEP_HOME: home,
      },
    );
    expect(r.status).toBe(0);
    expect(parseLines(r.stdout).map((m) => m.id)).toEqual(["r-a", "r-b"]);
  });

  test("--since compares fractional and offset timestamps as instants", () => {
    const { repo, home } = twoTierFixture();
    const db = openStore(repo);
    db.query("UPDATE memories SET created_at = ? WHERE id = ?").run(
      "2026-01-02T00:00:00.500Z",
      "r-b",
    );
    db.close();
    for (const cutoff of [
      "2026-01-02T00:00:00Z",
      "2026-01-01T19:00:00-05:00",
    ]) {
      const r = run(["export", "--jsonl", "--since", cutoff], repo, {
        TIERKEEP_HOME: home,
      });
      expect(r.status).toBe(0);
      expect(parseLines(r.stdout).map((m) => m.id)).toEqual(["r-a", "r-b"]);
    }
  });

  test("invalid --since is a usage error", () => {
    const r = run(["export", "--jsonl", "--since", "not-a-date"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("invalid --since");
  });

  test("--tier emits only the selected tier", () => {
    const { repo, home } = twoTierFixture();
    for (const [tier, ids] of [
      ["repo", ["r-a", "r-b", "r-m"]],
      ["tree", ["t-a", "t-b"]],
      ["user", ["u-a", "u-b"]],
    ] as const) {
      const r = run(["export", "--jsonl", "--tier", tier], repo, {
        TIERKEEP_HOME: home,
      });
      expect(r.status).toBe(0);
      const recs = parseLines(r.stdout);
      expect(recs.map((m) => m.id)).toEqual([...ids]);
      expect(recs.every((m) => m.tier === tier)).toBe(true);
    }
  });

  test("invalid --tier is a usage error naming valid tiers", () => {
    const r = run(["export", "--jsonl", "--tier", "invalid"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("invalid --tier");
    for (const tier of ["repo", "tree", "user"])
      expect(r.stderr).toContain(tier);
  });

  test("--manifest heads plain records with the full in-range cascade", () => {
    const { tree, repo, home } = twoTierFixture();
    const since = "2026-01-02T00:00:00Z";
    const r = run(
      ["export", "--jsonl", "--manifest", "--since", since, "--tier", "repo"],
      repo,
      {
        TIERKEEP_HOME: home,
      },
    );
    expect(r.status).toBe(0);
    const [header, ...recs] = parseLines(r.stdout);
    expect(header).toEqual({
      _manifest: {
        cwd: realpathSync(repo),
        since,
        tier_filter: "repo",
        stores: [
          {
            tier: "repo",
            dir: realpathSync(repo),
            store: path.join(
              realpathSync(repo),
              ".tierkeep",
              "tierkeep.sqlite",
            ),
            rows: 3,
          },
          {
            tier: "tree",
            dir: realpathSync(tree),
            store: path.join(
              realpathSync(tree),
              ".tierkeep",
              "tierkeep.sqlite",
            ),
            rows: 2,
          },
          {
            tier: "user",
            dir: home,
            store: path.join(home, "home.sqlite"),
            rows: 2,
          },
        ],
      },
    });
    expect(recs.map((m) => m.id)).toEqual(["r-a"]);
    expect(
      recs.every(
        (m) =>
          !Object.hasOwn(m, "_manifest") &&
          Object.keys(m).sort().join() === RECORD_KEYS.join(),
      ),
    ).toBe(true);
  });

  test("duplicate ids across stores are emitted once", () => {
    const { repo, home } = twoTierFixture();
    const duplicate = {
      id: "duplicate",
      kind: "fact",
      body: "same id in two stores",
    };
    const repoDb = openStore(repo);
    insertRows(repoDb, [duplicate]);
    repoDb.close();
    const homeDb = openHomeStore(home);
    insertRows(homeDb, [duplicate]);
    homeDb.close();

    const r = run(["export", "--jsonl"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    const matches = parseLines(r.stdout).filter((m) => m.id === duplicate.id);
    expect(matches).toHaveLength(1);
    expect(matches[0].tier).toBe("repo");
  });
});
