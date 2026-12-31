import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initRoot } from "../src/core/root";
import { dbPath, homeDbPath, openHomeStore, openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

// realpathSync: the child's getcwd resolves macOS' /var -> /private/var, so
// fixture paths are stored in the physical form the CLI prints.
let tmp: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "tierkeep-showforget-")));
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

/** One seeded `memories` row, inserted directly (ids are randomUUID — the
 * capture verb is not exercised here to keep this slice decoupled). */
interface SeedRow {
  id: string;
  kind: string;
  body: string;
  requestedTier?: string | null;
  origin?: string;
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
      "candidate",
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

// Home bootstrap like the export tests: the rw openHomeStore creates +
// migrates home.sqlite in the TIERKEEP_HOME fixture dir.
function seedHome(homeDir: string, rows: SeedRow[]): void {
  const db = openHomeStore(homeDir, { create: true });
  insertRows(db, rows);
  db.close();
}

interface Fixture {
  tree: string;
  repo: string;
  home: string;
  ids: { repo: string; tree: string; home: string };
}

/** Repo root (tmp/proj) under a tree ancestor root (tmp), seeded home
 * (tmp/home) — one thick repo row, one per store elsewhere. */
function cascadeFixture(): Fixture {
  const tree = tmp;
  const repo = path.join(tmp, "proj");
  const home = path.join(tmp, "home");
  mkdirSync(home);
  initRoot(tree);
  initRoot(repo);
  const ids = { repo: randomUUID(), tree: randomUUID(), home: randomUUID() };
  seedRoot(repo, [
    {
      id: ids.repo,
      kind: "question",
      body: "which storage scope should we use?",
      origin: "mcp",
      requestedTier: "user",
      provenance: { harness: "vibe", session: "s-9" },
      questionStatus: "open",
      sources: ["conv-42#L10"],
      createdAt: "2026-01-02T03:04:05.678Z",
      lastUsedAt: "2026-02-01T00:00:00Z",
      useCount: 2,
    },
  ]);
  seedRoot(tree, [
    {
      id: ids.tree,
      kind: "solution",
      body: "tail recursion broke under bun; use a trampoline",
      requestedTier: "tree",
    },
  ]);
  seedHome(home, [
    {
      id: ids.home,
      kind: "fact",
      body: "deep-focus blocks land on Tuesdays",
      requestedTier: "user",
    },
  ]);
  return { tree, repo, home, ids };
}

function countRows(db: Database, sql: string, ...params: string[]): number {
  return (db.query(sql).get(...params) as { n: number }).n;
}

/** FTS5 external-content table still agrees with the memories table. */
function ftsHits(db: Database, term: string): number {
  return countRows(
    db,
    "SELECT COUNT(*) AS n FROM memories_fts WHERE memories_fts MATCH ?",
    term,
  );
}

describe("tierkeep show", () => {
  test("repo tier: every column human-readable + tier + holding store path", () => {
    const { repo, home, ids } = cascadeFixture();
    const r = run(["show", ids.repo], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain(`id: ${ids.repo}`);
    expect(r.stdout).toContain("kind: question");
    expect(r.stdout).toContain("body: which storage scope should we use?");
    expect(r.stdout).toContain("tier: repo");
    expect(r.stdout).toContain(`store: ${dbPath(repo)}`);
    expect(r.stdout).toContain("review state: candidate");
    expect(r.stdout).toContain("origin: mcp");
    expect(r.stdout).toContain("provenance: harness: vibe, session: s-9");
    expect(r.stdout).toContain("question status: open");
    expect(r.stdout).toContain("answer ref: none");
    expect(r.stdout).toContain("supersedes: none");
    expect(r.stdout).toContain("requested tier: user");
    expect(r.stdout).toContain("sources: conv-42#L10");
    expect(r.stdout).toContain("created at: 2026-01-02T03:04:05.678Z");
    expect(r.stdout).toContain("updated at: 2026-01-02T03:04:05.678Z");
    expect(r.stdout).toContain("last used: 2026-02-01T00:00:00Z");
    expect(r.stdout).toContain("use count: 2");
  });

  test("tree tier: a nested-root walk finds the ancestor root's row", () => {
    const { repo, home, ids } = cascadeFixture();
    const r = run(["show", ids.tree], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain(`id: ${ids.tree}`);
    expect(r.stdout).toContain("tier: tree");
    expect(r.stdout).toContain(`store: ${dbPath(tmp)}`);
    // Non-question rows render the null status column.
    expect(r.stdout).toContain("question status: n/a");
  });

  test("home tier: TIERKEEP_HOME fixture row found at the user tier", () => {
    const { repo, home, ids } = cascadeFixture();
    const r = run(["show", ids.home], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain(`id: ${ids.home}`);
    expect(r.stdout).toContain("tier: user");
    expect(r.stdout).toContain(`store: ${homeDbPath(home)}`);
  });

  test("unknown id: loud exit 1 naming the stores searched", () => {
    const { repo, home } = cascadeFixture();
    const r = run(["show", "no-such-memory"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("tierkeep: no memory no-such-memory");
    expect(r.stderr).toContain(
      `(searched: repo ${dbPath(path.join(tmp, "proj"))}, tree ${dbPath(tmp)}, user ${homeDbPath(home)})`,
    );
  });

  test("--no-home hides the home hit but repo hits stay reachable", () => {
    const { repo, home, ids } = cascadeFixture();
    const hidden = run(["show", ids.home, "--no-home"], repo, {
      TIERKEEP_HOME: home,
    });
    expect(hidden.status).toBe(1);
    expect(hidden.stderr).toContain("no memory");
    expect(hidden.stderr).toContain(
      `(searched: repo ${dbPath(path.join(tmp, "proj"))}, tree ${dbPath(tmp)})`,
    );
    const ok = run(["show", ids.repo, "--no-home"], repo, {
      TIERKEEP_HOME: home,
    });
    expect(ok.status).toBe(0);
    expect(ok.stderr).toBe("");
    expect(ok.stdout).toContain("tier: repo");
  });

  test("missing home store: warn + skip when reached; repo hits still found", () => {
    const { repo, ids } = cascadeFixture();
    const missing = path.join(tmp, "missing-home");
    mkdirSync(missing);
    // Repo hit: first-hit-wins stops the walk before the home tier — exit 0.
    const ok = run(["show", ids.repo], repo, { TIERKEEP_HOME: missing });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("tier: repo");
    // A home-scoped id walks into the missing home tier: warn + skip, then
    // the read side stays exit-0-capable only for the tiers that exist —
    // nothing found means the loud unknown-id error.
    const miss = run(["show", ids.home], repo, { TIERKEEP_HOME: missing });
    expect(miss.status).toBe(1);
    expect(miss.stderr).toContain("warn");
    expect(miss.stderr).toContain("home store not found");
    expect(miss.stderr).toContain(`no memory ${ids.home}`);
  });

  test("usage: requires exactly one id, exit 2; help lists both verbs", () => {
    const s = run(["show"]);
    expect(s.status).toBe(2);
    expect(s.stderr).toContain("usage: tierkeep show <id> [--no-home]");
    expect(run(["show", "a", "b"]).status).toBe(2);
    const f = run(["forget"]);
    expect(f.status).toBe(2);
    expect(f.stderr).toContain("usage: tierkeep forget <id> [--no-home]");
    const h = run(["help"]);
    expect(h.status).toBe(0);
    expect(h.stdout).toContain("tierkeep show <id>");
    expect(h.stdout).toContain("tierkeep forget <id>");
  });
});

describe("tierkeep forget", () => {
  test("accepts a unique id prefix and deletes the row it resolved to", () => {
    // Regression: forget used the prefix itself in the DELETE, matched nothing,
    // and reported the memory as having vanished.
    initRoot(tmp);
    const id = randomUUID();
    seedRoot(tmp, [{ id, kind: "decision", body: "prefix delete works" }]);

    const r = run(["forget", id.slice(0, 8)], tmp);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`forgot ${id} from the repo store`);

    const db = openStore(tmp, { readonly: true });
    expect(countRows(db, "SELECT COUNT(*) AS n FROM memories")).toBe(0);
    db.close();
  });

  test("deletes only the holding store's row; FTS + sibling tiers intact", () => {
    // Same body, two stores, different uuid ids: repo A+B, tree T. Running
    // without TIERKEEP_HOME exercises the dev guard (no user tier, no warn).
    const tree = tmp;
    const repo = path.join(tmp, "proj");
    initRoot(tree);
    initRoot(repo);
    const ids = {
      a: randomUUID(),
      b: randomUUID(),
      t: randomUUID(),
    };
    const sharedBody = "prefer measured gates zzqgate";
    seedRoot(repo, [
      { id: ids.a, kind: "preference", body: sharedBody },
      { id: ids.b, kind: "decision", body: "ship decay behind flags" },
    ]);
    seedRoot(tree, [{ id: ids.t, kind: "preference", body: sharedBody }]);

    const r = run(["forget", ids.a], repo);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe(
      `forgot ${ids.a} from the repo store: ${dbPath(repo)}`,
    );

    // Holding store: exactly row A gone, row B intact, FTS trigger cleaned
    // the index for the deleted body and left the survivor's alone.
    const repoDb = openStore(repo, { readonly: true });
    expect(
      countRows(
        repoDb,
        "SELECT COUNT(*) AS n FROM memories WHERE id = ?",
        ids.a,
      ),
    ).toBe(0);
    expect(
      countRows(
        repoDb,
        "SELECT COUNT(*) AS n FROM memories WHERE id = ?",
        ids.b,
      ),
    ).toBe(1);
    expect(countRows(repoDb, "SELECT COUNT(*) AS n FROM memories")).toBe(1);
    expect(ftsHits(repoDb, "zzqgate")).toBe(0);
    expect(ftsHits(repoDb, "flags")).toBe(1);
    repoDb.close();

    // Tree tier: its same-body row untouched (different id).
    const treeDb = openStore(tree, { readonly: true });
    expect(
      countRows(
        treeDb,
        "SELECT COUNT(*) AS n FROM memories WHERE id = ?",
        ids.t,
      ),
    ).toBe(1);
    expect(countRows(treeDb, "SELECT COUNT(*) AS n FROM memories")).toBe(1);
    expect(ftsHits(treeDb, "zzqgate")).toBe(1);
    treeDb.close();

    // show after forget is a loud not-found; the tree twin still resolves.
    const gone = run(["show", ids.a], repo);
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain(`no memory ${ids.a}`);
    const twin = run(["show", ids.t], repo);
    expect(twin.status).toBe(0);
    expect(twin.stdout).toContain("tier: tree");
    // Forgetting a deleted id again is loud, not silent.
    expect(run(["forget", ids.a], repo).status).toBe(1);
  });

  test("home tier: forget removes the row from the home store", () => {
    const { repo, home, ids } = cascadeFixture();
    const r = run(["forget", ids.home], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(
      `forgot ${ids.home} from the user store: ${homeDbPath(home)}`,
    );
    const db = openHomeStore(home, { readonly: true });
    expect(
      countRows(
        db,
        "SELECT COUNT(*) AS n FROM memories WHERE id = ?",
        ids.home,
      ),
    ).toBe(0);
    db.close();
    // The repo + tree rows were never in range of that delete.
    expect(run(["show", ids.repo], repo, { TIERKEEP_HOME: home }).status).toBe(
      0,
    );
    expect(run(["show", ids.tree], repo, { TIERKEEP_HOME: home }).status).toBe(
      0,
    );
  });

  test("unknown id: loud exit 1 naming the stores searched", () => {
    const { repo } = cascadeFixture();
    const r = run(["forget", "no-such-memory"], repo);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("tierkeep: no memory no-such-memory");
    expect(r.stderr).toContain(
      `(searched: repo ${dbPath(path.join(tmp, "proj"))}, tree ${dbPath(tmp)})`,
    );
  });
});
