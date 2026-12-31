import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeGlobalConfig } from "../src/core/globalConfig";
import { initRoot } from "../src/core/root";
import { openHomeStore, openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  // In-process initRoot must never touch a real home store.
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-wake-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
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

interface WakeItem {
  id: string;
  kind: string;
  tier: string;
  excerpt: string;
  provenance: Record<string, unknown>;
}

function parseBundle(stdout: string): WakeItem[] {
  return JSON.parse(stdout) as WakeItem[];
}

const encoder = new TextEncoder();
const byteLen = (s: string) => encoder.encode(s).length;

// Fixed recency ladder: T0 oldest ... T5 newest.
const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";
const T2 = "2026-01-03T00:00:00.000Z";
const T3 = "2026-01-04T00:00:00.000Z";
const T4 = "2026-01-05T00:00:00.000Z";

describe("tierkeep wake (CLI)", () => {
  test("answered questions do not displace open questions in a bounded wake", () => {
    const { repo, home } = twoTierFixture(
      [],
      [],
      [
        { id: "q1", kind: "question", body: "still open", createdAt: T1 },
        { id: "q2", kind: "question", body: "answered", createdAt: T4 },
        { id: "q3", kind: "question", body: "open", createdAt: T2 },
        { id: "q4", kind: "preference", body: "shared", createdAt: T3 },
        { id: "q0", kind: "preference", body: "older", createdAt: T0 },
      ],
    );
    const db = openHomeStore(home);
    db.exec("UPDATE memories SET question_status='answered' WHERE id='q2'");
    db.close();
    const res = run(["wake"], repo, { TIERKEEP_HOME: home });
    expect(res.status).toBe(0);
    expect(parseBundle(res.stdout).map((row) => row.id)).toEqual([
      "q4",
      "q3",
      "q1",
    ]);
  });

  test("serves user preference+question and repo/tree decisions, merged by recency, tier-tagged", () => {
    const { repo, home } = twoTierFixture(
      [
        // decision counts; last_used_at wins over created_at (coalesce), so
        // r-dec's T0 lastUsedAt sinks it below the T1+ rows.
        {
          id: "r-dec",
          kind: "decision",
          body: "repo decision",
          createdAt: T3,
          lastUsedAt: T0,
        },
        // repo/tree contribute decisions ONLY: fact/question here are excluded.
        {
          id: "r-fact",
          kind: "fact",
          body: "repo fact excluded",
          createdAt: T4,
        },
      ],
      [
        { id: "t-dec", kind: "decision", body: "tree decision", createdAt: T2 },
        {
          id: "t-q",
          kind: "question",
          body: "tree question excluded",
          createdAt: T4,
        },
      ],
      [
        {
          id: "u-pref",
          kind: "preference",
          body: "user preference",
          createdAt: T1,
        },
        {
          id: "u-q",
          kind: "question",
          body: "user question",
          createdAt: T2,
          lastUsedAt: T4,
        },
        // user fact is NOT a wake kind.
        {
          id: "u-fact",
          kind: "fact",
          body: "user fact excluded",
          createdAt: T3,
        },
      ],
    );
    const r = run(["wake"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    const bundle = parseBundle(r.stdout);
    // coalesce(last_used_at, created_at) DESC, id ASC across the whole cascade.
    expect(bundle.map((b) => b.id)).toEqual([
      "u-q",
      "t-dec",
      "u-pref",
      "r-dec",
    ]);
    expect(bundle.map((b) => b.tier)).toEqual(["user", "tree", "user", "repo"]);
    expect(bundle.map((b) => b.kind)).toEqual([
      "question",
      "decision",
      "preference",
      "decision",
    ]);
    // ContextItem shape exactly: id, kind, tier, excerpt, provenance.
    expect(Object.keys(bundle[0]).sort()).toEqual([
      "excerpt",
      "id",
      "kind",
      "provenance",
      "tier",
    ]);
    expect(bundle[0].excerpt).toBe("user question");
    expect(bundle[0].provenance).toEqual({});
  });

  test("caps: more than 3 per tier -> at most 3 per tier, total excerpts <= 8192 bytes", () => {
    const body = "x".repeat(900); // fits several per tier quota
    const rows = (prefix: string, kind: string) =>
      Array.from({ length: 5 }, (_, i) => ({
        id: `${prefix}-${i}`,
        kind,
        body: `${body} ${prefix}${i}`,
        createdAt: T1,
      }));
    const { repo, home } = twoTierFixture(
      rows("r", "decision"),
      rows("t", "decision"),
      rows("u", "preference"),
    );
    const r = run(["wake"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    const bundle = parseBundle(r.stdout);
    expect(bundle.length).toBeLessThanOrEqual(9);
    const perTier: Record<string, number> = {};
    for (const b of bundle) perTier[b.tier] = (perTier[b.tier] ?? 0) + 1;
    for (const tier of ["repo", "tree", "user"]) {
      expect(perTier[tier] ?? 0).toBeLessThanOrEqual(3);
    }
    // With 5 seeded per tier, the per-tier cap bites: exactly 3 per tier.
    expect(perTier).toEqual({ repo: 3, tree: 3, user: 3 });
    const totalBytes = bundle.reduce((n, b) => n + byteLen(b.excerpt), 0);
    expect(totalBytes).toBeLessThanOrEqual(8192);
  });

  test("byte cap truncates long bodies inside 8 KB (ellipsis bought from the allowance)", () => {
    const { repo, home } = twoTierFixture(
      Array.from({ length: 4 }, (_, i) => ({
        id: `r-big-${i}`,
        kind: "decision",
        body: "y".repeat(5000),
        createdAt: T1,
      })),
      [],
      [],
    );
    const r = run(["wake"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    const bundle = parseBundle(r.stdout);
    expect(bundle.length).toBeGreaterThan(0);
    const totalBytes = bundle.reduce((n, b) => n + byteLen(b.excerpt), 0);
    expect(totalBytes).toBeLessThanOrEqual(8192);
    expect(bundle[0].excerpt.endsWith("…")).toBe(true);
  });

  test("--no-home excludes the user tier", () => {
    const { repo, home } = twoTierFixture(
      [{ id: "r-dec", kind: "decision", body: "repo decision", createdAt: T1 }],
      [{ id: "t-dec", kind: "decision", body: "tree decision", createdAt: T2 }],
      [
        {
          id: "u-pref",
          kind: "preference",
          body: "user preference",
          createdAt: T3,
        },
        { id: "u-q", kind: "question", body: "user question", createdAt: T4 },
      ],
    );
    const r = run(["wake", "--no-home"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    const bundle = parseBundle(r.stdout);
    expect(bundle.map((b) => [b.id, b.tier])).toEqual([
      ["t-dec", "tree"],
      ["r-dec", "repo"],
    ]);
  });

  test("missing home store: stderr warn, repo+tree still served, exit 0", () => {
    const { repo } = twoTierFixture(
      [{ id: "r-dec", kind: "decision", body: "repo decision", createdAt: T1 }],
      [{ id: "t-dec", kind: "decision", body: "tree decision", createdAt: T2 }],
      [
        {
          id: "u-pref",
          kind: "preference",
          body: "user preference",
          createdAt: T3,
        },
      ],
    );
    const missing = path.join(tmp, "missing-home");
    mkdirSync(missing);
    writeGlobalConfig(missing, { decayHalfLifeDays: 30, usageTracking: true });
    const r = run(["wake"], repo, { TIERKEEP_HOME: missing });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("warn: home store not found");
    expect(parseBundle(r.stdout).map((b) => b.id)).toEqual(["t-dec", "r-dec"]);
  });

  test("empty store -> [] exit 0", () => {
    const repo = tmp;
    const home = path.join(tmp, "home");
    mkdirSync(home);
    initRoot(repo);
    seedHome(home, []);
    writeGlobalConfig(home, { decayHalfLifeDays: 30, usageTracking: true });
    const r = run(["wake"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("[]");
    expect(parseBundle(r.stdout)).toEqual([]);
  });

  test("positional arg -> usage error exit 2; help lists wake", () => {
    const repo = tmp;
    initRoot(repo);
    const bad = run(["wake", "extra"], repo);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("usage: tierkeep wake [--no-home]");
    const help = run(["help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("tierkeep wake");
  });
});
