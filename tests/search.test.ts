import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, writeConfig } from "../src/core/config";
import { TierkeepError } from "../src/core/errors";
import { writeGlobalConfig } from "../src/core/globalConfig";
import { initRoot } from "../src/core/root";
import {
  buildFtsMatch,
  CONTEXT_PER_TIER,
  CONTEXT_TIER_BYTES,
  context,
  type SearchItem,
  search,
  tokenizeQuery,
} from "../src/core/search";
import { openHomeStore, openStore } from "../src/db/store";

// Frozen retrieval time `t`: every rank in this file decays from it.
const NOW = new Date("2026-06-01T12:00:00Z");
const HALF_LIFE = 30;

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  // Hermetic: search resolves the home via TIERKEEP_HOME; tests set it explicitly.
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-search-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
  else delete process.env.TIERKEEP_HOME;
});

interface SeedRow {
  id: string;
  kind: string;
  body: string;
  /** ISO timestamp; the decay tests pin exact ages. */
  createdAt: string;
  lastUsedAt?: string | null;
  provenance?: string;
}

function insertRows(db: Database, rows: SeedRow[]): void {
  const stmt = db.query(
    `INSERT INTO memories (id, kind, body, provenance, created_at, updated_at,
       last_used_at, use_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
  );
  for (const r of rows) {
    stmt.run(
      r.id,
      r.kind,
      r.body,
      r.provenance ?? "{}",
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
function threeTierFixture(
  repoRows: SeedRow[],
  treeRows: SeedRow[] = [],
  userRows: SeedRow[] = [],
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
  writeGlobalConfig(home, {
    decayHalfLifeDays: HALF_LIFE,
    usageTracking: true,
  });
  process.env.TIERKEEP_HOME = home;
  return { tree, repo, home };
}

function rowOf(
  rootDir: string,
  id: string,
): { use_count: number; last_used_at: string | null } {
  const db = openStore(rootDir, { readonly: true });
  const row = db
    .query("SELECT use_count, last_used_at FROM memories WHERE id = ?")
    .get(id) as { use_count: number; last_used_at: string | null };
  db.close();
  return row;
}

function homeRowOf(
  homeDir: string,
  id: string,
): { use_count: number; last_used_at: string | null } {
  const db = openHomeStore(homeDir, { readonly: true });
  const row = db
    .query("SELECT use_count, last_used_at FROM memories WHERE id = ?")
    .get(id) as { use_count: number; last_used_at: string | null };
  db.close();
  return row;
}

const UTF8_LEN = (s: string): number => new TextEncoder().encode(s).length;

describe("query tokenization", () => {
  test("lowercase alphanumerics, deduped; terms double-quoted joined with OR", () => {
    expect(tokenizeQuery("  Use Bun-XT, use BUN daily! ")).toEqual([
      "use",
      "bun",
      "xt",
      "daily",
    ]);
    expect(buildFtsMatch(["bun", "xt"])).toBe('"bun" OR "xt"');
    // User input can never produce a MATCH syntax error: only folded
    // letters/numbers survive.
    expect(buildFtsMatch(tokenizeQuery('"NEAR(a b)" OR column:*'))).toBe(
      '"near" OR "a" OR "b" OR "or" OR "column"',
    );
  });

  test("diacritics and CJK fold whole — the regression that broke Slovak queries", () => {
    expect(tokenizeQuery("použiť 使用")).toEqual(["pouzit", "使用"]);
  });

  test("diacritic and CJK queries hit what the index folds (verified defect class)", () => {
    const { repo } = threeTierFixture([
      {
        id: "r-d1",
        kind: "fact",
        body: "použiť sql na celý deň",
        createdAt: NOW.toISOString(),
      },
      {
        id: "r-d2",
        kind: "fact",
        body: "使用 SQLite 存储",
        createdAt: NOW.toISOString(),
      },
    ]);
    const ids = (r: { id: string }[]) => r.map((x) => x.id).sort();
    // Diacritic query and its folded twin both find the folded index row.
    expect(ids(search({ cwd: repo, query: "použiť", now: NOW }))).toEqual([
      "r-d1",
    ]);
    expect(ids(search({ cwd: repo, query: "pouzit", now: NOW }))).toEqual([
      "r-d1",
    ]);
    // CJK terms reach the index instead of collapsing away.
    expect(ids(search({ cwd: repo, query: "使用 存储", now: NOW }))).toEqual([
      "r-d2",
    ]);
  });

  test("zero terms → zero results, no match attempted", () => {
    const { repo } = threeTierFixture([
      {
        id: "r-1",
        kind: "fact",
        body: "flannel shirt rules",
        createdAt: NOW.toISOString(),
      },
    ]);
    expect(search({ cwd: repo, query: "???!!!", now: NOW })).toEqual([]);
    expect(search({ cwd: repo, query: "", now: NOW })).toEqual([]);
  });
});

describe("ranking (frozen time)", () => {
  test("sqlite bm25 sign: raw is more-negative for better matches; search flips it so higher = better", () => {
    const repo = tmp;
    initRoot(repo);
    seedRoot(repo, [
      {
        id: "a-strong",
        kind: "fact",
        body: "espresso espresso espresso",
        createdAt: NOW.toISOString(),
      },
      {
        id: "b-weak",
        kind: "fact",
        body: "single espresso here",
        createdAt: NOW.toISOString(),
      },
      ...[1, 2, 3, 4].map((n) => ({
        id: `filler-${n}`,
        kind: "fact" as const,
        body: `unrelated filler number ${n} entirely`,
        createdAt: NOW.toISOString(),
      })),
    ]);
    // Pin the sqlite behavior itself: bm25() < 0, and the better match is the
    // smaller (more negative) value. Flipping the sign makes higher = better.
    const db = openStore(repo, { readonly: true });
    const raw = db
      .query(
        `SELECT m.id AS id, bm25(memories_fts) AS raw, -bm25(memories_fts) AS flipped
           FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
          WHERE memories_fts MATCH ?`,
      )
      .all('"espresso"') as { id: string; raw: number; flipped: number }[];
    db.close();
    expect(raw.length).toBe(2);
    const strong = raw.find((r) => r.id === "a-strong");
    const weak = raw.find((r) => r.id === "b-weak");
    expect(strong && weak && strong.raw < weak.raw && weak.raw < 0).toBe(true);
    expect(
      strong && weak && strong.flipped > weak.flipped && weak.flipped > 0,
    ).toBe(true);
    // Through search: A (created NOW → zero days) ranks first, norm exactly 1.
    const items = search({ cwd: repo, query: "espresso", now: NOW });
    expect(items.map((i) => i.id)).toEqual(["a-strong", "b-weak"]);
    expect(items[0].rank).toBe(1);
    expect(items[1].rank).toBeGreaterThan(0);
    expect(items[1].rank).toBeLessThan(1);
  });

  test("per-store max normalization, not cross-store raw bm25: equal norms tie by id ASC, never tier", () => {
    // Identical single-hit corpora (different raw bm25 magnitudes) normalize
    // to the same bm25_norm = 1 → same rank → id decides, not the tier tag.
    const { repo } = threeTierFixture(
      [
        {
          id: "z-repo",
          kind: "fact",
          body: "alpha alpha alpha",
          createdAt: NOW.toISOString(),
        },
      ],
      [
        {
          id: "a-tree",
          kind: "fact",
          body: "alpha",
          createdAt: NOW.toISOString(),
        },
      ],
    );
    const items = search({ cwd: repo, query: "alpha", now: NOW });
    expect(items.map((i) => i.id)).toEqual(["a-tree", "z-repo"]);
    expect(items[0].tier).toBe("tree");
    expect(items[1].tier).toBe("repo");
    expect(items[0].rank).toBe(items[1].rank);
  });

  test("decay math: half-life from created_at, grace from last_used_at, floor 0.01", () => {
    const { repo } = threeTierFixture(
      [
        {
          // Never used: decays from created_at — exactly one half-life → 0.5.
          id: "r-half",
          kind: "fact",
          body: "flannel shirt warm",
          createdAt: "2026-05-02T12:00:00Z",
        },
      ],
      [
        {
          // Older memory, used recently: decay runs from last_used_at.
          id: "t-grace",
          kind: "decision",
          body: "flannel jackets prevail",
          createdAt: "2026-04-02T12:00:00Z",
          lastUsedAt: "2026-05-17T12:00:00Z",
        },
      ],
      [
        {
          // Ancient: 0.5^(days/30) ≈ 0 → the 0.01 floor.
          id: "u-floored",
          kind: "preference",
          body: "flannel forever",
          createdAt: "2020-01-01T00:00:00Z",
        },
      ],
    );
    const items = search({ cwd: repo, query: "flannel", now: NOW });
    expect(items.map((i) => i.id)).toEqual(["t-grace", "r-half", "u-floored"]);
    expect(items[0].rank).toBeCloseTo(0.5 ** (15 / HALF_LIFE), 12);
    expect(items[1].rank).toBe(0.5);
    expect(items[2].rank).toBe(0.01);
  });

  test("K: default 10, per-call k caps, invalid k is a usage error", () => {
    const repo = tmp;
    initRoot(repo);
    seedRoot(
      repo,
      Array.from({ length: 12 }, (_, i) => ({
        id: `gadget-${String(i + 1).padStart(2, "0")}`,
        kind: "fact" as const,
        body: `gadget variant ${i + 1} for the corpus`,
        createdAt: NOW.toISOString(),
      })),
    );
    expect(search({ cwd: repo, query: "gadget", now: NOW })).toHaveLength(10);
    expect(search({ cwd: repo, query: "gadget", k: 3, now: NOW })).toHaveLength(
      3,
    );
    for (const bad of [0, -1, 2.5]) {
      expect(() =>
        search({ cwd: repo, query: "gadget", k: bad, now: NOW }),
      ).toThrow(TierkeepError);
    }
  });

  test("noHome skips the user tier; missing home store skips with a warn and never fails", () => {
    const { repo } = threeTierFixture(
      [
        {
          id: "r-1",
          kind: "fact",
          body: "espresso at the repo",
          createdAt: NOW.toISOString(),
        },
      ],
      [],
      [
        {
          id: "u-1",
          kind: "fact",
          body: "espresso at home",
          createdAt: "2020-01-01T00:00:00Z",
        },
      ],
    );
    const withHome = search({ cwd: repo, query: "espresso", now: NOW });
    expect(withHome.map((i) => i.tier).sort()).toEqual(["repo", "user"]);
    const noHome = search({
      cwd: repo,
      query: "espresso",
      noHome: true,
      now: NOW,
    });
    expect(noHome.map((i) => i.id)).toEqual(["r-1"]);

    // Missing home.sqlite: the user tier is skipped, the rest still served.
    const missing = path.join(tmp, "missing-home");
    mkdirSync(missing);
    writeGlobalConfig(missing, {
      decayHalfLifeDays: HALF_LIFE,
      usageTracking: true,
    });
    process.env.TIERKEEP_HOME = missing;
    const skipped = search({ cwd: repo, query: "espresso", now: NOW });
    expect(skipped.map((i) => i.id)).toEqual(["r-1"]);
  });

  test("provenance is served as the parsed JSON object, falling back to {} when unparseable", () => {
    const repo = tmp;
    initRoot(repo);
    seedRoot(repo, [
      {
        id: "p-1",
        kind: "fact",
        body: "provenance round trip espresso",
        createdAt: NOW.toISOString(),
        provenance: JSON.stringify({ harness: "vibe", session: "s-9" }),
      },
      {
        id: "p-2",
        kind: "fact",
        body: "broken provenance espresso",
        createdAt: NOW.toISOString(),
        // Unparseable JSON: a read never fails over evidence metadata.
        provenance: '{"harness',
      },
    ]);
    const items = search({ cwd: repo, query: "espresso", now: NOW });
    const good = items.find((i) => i.id === "p-1");
    expect(good?.provenance).toEqual({ harness: "vibe", session: "s-9" });
    expect(items.find((i) => i.id === "p-2")?.provenance).toEqual({});
  });
});

describe("usage bump on reads", () => {
  test("search bumps the served set: first bump sets, immediate re-bump is a no-op, stale bumps again", () => {
    const repo = tmp;
    initRoot(repo);
    const rows: SeedRow[] = [
      {
        id: "b-1",
        kind: "fact",
        body: "espresso one",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        // Not matching: never served, never bumped.
        id: "b-0",
        kind: "fact",
        body: "unrelated tea times",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ];
    seedRoot(repo, rows);
    expect(
      search({ cwd: repo, query: "espresso", now: NOW }).map((i) => i.id),
    ).toEqual(["b-1"]);
    expect(rowOf(repo, "b-1")).toEqual({
      use_count: 1,
      last_used_at: NOW.toISOString(),
    });
    expect(rowOf(repo, "b-0").last_used_at).toBeNull();

    // Same retrieval time within the half-life: rate-limited, nothing moves.
    search({ cwd: repo, query: "espresso", now: NOW });
    expect(rowOf(repo, "b-1")).toEqual({
      use_count: 1,
      last_used_at: NOW.toISOString(),
    });

    // A later retrieval beyond the half-life bumps again (frozen clock).
    const later = new Date("2026-08-01T12:00:00Z");
    search({ cwd: repo, query: "espresso", now: later });
    expect(rowOf(repo, "b-1")).toEqual({
      use_count: 2,
      last_used_at: later.toISOString(),
    });
  });

  test("only the top-K actually served bumps: the third-ranked memory stays untouched", () => {
    const repo = tmp;
    initRoot(repo);
    seedRoot(repo, [
      {
        id: "s-fresh-1",
        kind: "fact",
        body: "espresso fresh first",
        createdAt: NOW.toISOString(),
      },
      {
        id: "s-fresh-2",
        kind: "fact",
        body: "espresso fresh second",
        createdAt: NOW.toISOString(),
      },
      {
        // Stale → floored rank → outside the top-2.
        id: "s-stale",
        kind: "fact",
        body: "espresso stale third",
        createdAt: "2020-01-01T00:00:00Z",
      },
    ]);
    const served = search({ cwd: repo, query: "espresso", k: 2, now: NOW });
    expect(served.map((i) => i.id)).toEqual(["s-fresh-1", "s-fresh-2"]);
    expect(rowOf(repo, "s-fresh-1").last_used_at).toBe(NOW.toISOString());
    expect(rowOf(repo, "s-fresh-2").last_used_at).toBe(NOW.toISOString());
    expect(rowOf(repo, "s-stale")).toEqual({
      use_count: 0,
      last_used_at: null,
    });
  });

  test("usageTracking gates each store: root config for repo/tree, global config for the home store", () => {
    const { repo, tree, home } = threeTierFixture(
      [
        {
          id: "r-1",
          kind: "fact",
          body: "flannel repo",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      [
        {
          id: "t-1",
          kind: "fact",
          body: "flannel tree",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      [
        {
          id: "u-1",
          kind: "fact",
          body: "flannel user",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    );
    // Repo root opts out via its own config; the home opts out via the global.
    writeConfig(repo, { ...loadConfig(repo), usageTracking: false });
    writeGlobalConfig(home, {
      decayHalfLifeDays: HALF_LIFE,
      usageTracking: false,
    });
    const items = search({ cwd: repo, query: "flannel", now: NOW });
    expect(items.map((i) => i.id).sort()).toEqual(["r-1", "t-1", "u-1"]);
    expect(rowOf(repo, "r-1").last_used_at).toBeNull(); // own config: off
    expect(rowOf(tree, "t-1")).toEqual({
      // tree root kept the default: bumped
      use_count: 1,
      last_used_at: NOW.toISOString(),
    });
    expect(homeRowOf(home, "u-1").last_used_at).toBeNull(); // global: off
  });
});

describe("context", () => {
  test("bundle items are id, kind, tier, provenance, excerpt — no rank, full bodies when they fit", () => {
    const { repo } = threeTierFixture([
      {
        id: "r-1",
        kind: "decision",
        body: "we ship flannel when it is cold",
        createdAt: NOW.toISOString(),
        provenance: JSON.stringify({ harness: "vibe" }),
      },
    ]);
    const bundle = context({ cwd: repo, query: "flannel", now: NOW });
    expect(bundle).toEqual([
      {
        id: "r-1",
        kind: "decision",
        tier: "repo",
        excerpt: "we ship flannel when it is cold",
        provenance: { harness: "vibe" },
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

  test("at most 3 memories per tier, the strongest ones", () => {
    const repo = tmp;
    initRoot(repo);
    seedRoot(repo, [
      ...["x", "y", "z"].map((c) => ({
        id: `fresh-${c}`,
        kind: "fact" as const,
        body: `espresso fresh ${c}`,
        createdAt: NOW.toISOString(),
      })),
      ...["p", "q"].map((c) => ({
        id: `stale-${c}`,
        kind: "fact" as const,
        body: `espresso stale ${c}`,
        createdAt: "2020-01-01T00:00:00Z",
      })),
    ]);
    const bundle = context({ cwd: repo, query: "espresso", now: NOW });
    expect(bundle).toHaveLength(CONTEXT_PER_TIER);
    expect(bundle.map((i) => i.id).sort()).toEqual([
      "fresh-x",
      "fresh-y",
      "fresh-z",
    ]);
  });

  test("per-tier quota rolls forward repo → tree → user; the 8 KB total holds absolutely", () => {
    const { repo } = threeTierFixture(
      [
        {
          id: "r-big",
          kind: "fact",
          body: "flannel r".padEnd(2000, "r"),
          createdAt: NOW.toISOString(),
        },
      ],
      [
        {
          id: "t-big",
          kind: "fact",
          body: "flannel t".padEnd(2000, "t"),
          createdAt: NOW.toISOString(),
        },
      ],
      [
        {
          id: "u-big",
          kind: "fact",
          // Far beyond the user tier's own 2730-byte quota: it lives on the
          // repo+tree leftovers (8190 - 4000 = 4190) or not at all.
          body: "flannel u".padEnd(10_000, "u"),
          createdAt: NOW.toISOString(),
        },
      ],
    );
    const bundle = context({ cwd: repo, query: "flannel", now: NOW });
    expect(bundle.map((i) => i.id)).toEqual(["r-big", "t-big", "u-big"]);
    const bytes = bundle.map((i) => UTF8_LEN(i.excerpt));
    expect(bytes[0]).toBe(2000);
    expect(bytes[1]).toBe(2000);
    expect(bundle[2].excerpt.endsWith("…")).toBe(true);
    expect(bundle[2].excerpt.slice(-2, -1)).toBe("u"); // cut on body bytes
    expect(bytes[2]).toBe(8190 - 4000);
    const total = bytes.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(8192);
    expect(total).toBe(8190);
  });

  test("quota never rolls backward: an empty tree and user leave the repo capped at its own share", () => {
    const repo = tmp;
    initRoot(repo);
    seedRoot(repo, [
      {
        id: "r-huge",
        kind: "fact",
        body: "flannel r".padEnd(9999, "r"),
        createdAt: NOW.toISOString(),
      },
    ]);
    const bundle = context({ cwd: repo, query: "flannel", now: NOW });
    expect(bundle).toHaveLength(1);
    expect(bundle[0].id).toBe("r-huge");
    expect(UTF8_LEN(bundle[0].excerpt)).toBe(CONTEXT_TIER_BYTES);
    expect(bundle[0].excerpt.endsWith("…")).toBe(true);
  });

  test("truncation cuts on a UTF-8 boundary with a trailing ellipsis — never mid-character", () => {
    const repo = tmp;
    initRoot(repo);
    seedRoot(repo, [
      {
        // 8 header bytes + 1365 two-byte é = 2738 bytes: the cut (2730 - 3)
        // lands mid-é, so it backs off to 2718 body bytes + "…" (2729 total).
        id: "r-utf8",
        kind: "fact",
        body: `flannel ${"é".repeat(1365)}`,
        createdAt: NOW.toISOString(),
      },
    ]);
    const bundle = context({ cwd: repo, query: "flannel", now: NOW });
    expect(bundle).toHaveLength(1);
    expect(bundle[0].excerpt).toBe(`flannel ${"é".repeat(1359)}…`);
    expect(UTF8_LEN(bundle[0].excerpt)).toBe(2729);
  });

  test("context bumps the bundle it served", () => {
    const repo = tmp;
    initRoot(repo);
    seedRoot(repo, [
      {
        id: "c-1",
        kind: "fact",
        body: "context bump espresso",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);
    const served = context({ cwd: repo, query: "espresso", now: NOW });
    expect(served.map((i) => i.id)).toEqual(["c-1"]);
    expect(rowOf(repo, "c-1")).toEqual({
      use_count: 1,
      last_used_at: NOW.toISOString(),
    });
  });
});

describe("determinism (identical query/corpus/config → stable top-K, the CI test)", () => {
  test("two identical searches are byte-identical; the usage limit keeps reads idempotent", () => {
    const { repo } = threeTierFixture(
      [
        {
          // last_used within the half-life: the usage limit blocks re-bumps, so
          // the corpus stays identical under repeated reads.
          id: "r-stable",
          kind: "fact",
          body: "stable corpus espresso repo",
          createdAt: "2026-01-01T00:00:00Z",
          lastUsedAt: "2026-05-31T12:00:00Z",
        },
      ],
      [
        {
          id: "t-stable",
          kind: "preference",
          body: "stable corpus espresso tree",
          createdAt: "2026-01-01T00:00:00Z",
          lastUsedAt: "2026-05-30T12:00:00Z",
        },
      ],
    );
    const first: SearchItem[] = search({
      cwd: repo,
      query: "stable corpus espresso",
      now: NOW,
    });
    const second = search({
      cwd: repo,
      query: "stable corpus espresso",
      now: NOW,
    });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(rowOf(repo, "r-stable").last_used_at).toBe("2026-05-31T12:00:00Z");
    expect(rowOf(tmp, "t-stable").last_used_at).toBe("2026-05-30T12:00:00Z");
  });
});
