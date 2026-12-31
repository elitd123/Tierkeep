import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildGraph,
  GRAPH_EDGE_CAP,
  GRAPH_NODE_CAP,
  type GraphEdge,
} from "../src/core/graph";
import { initRoot } from "../src/core/root";
import { openHomeStore, openStore } from "../src/db/store";

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  // In-process initRoot must never touch a real home store.
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-graph-"));
  initRoot(tmp);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
});

interface SeedRow {
  id: string;
  kind: string;
  body: string;
  createdAt: string;
  lastUsedAt?: string | null;
  useCount?: number;
  provenance?: string;
  answerRef?: string | null;
  requestedTier?: string | null;
}

function seed(db: Database, rows: SeedRow[]): void {
  const stmt = db.query(
    `INSERT INTO memories (id, kind, body, provenance, answer_ref, requested_tier, use_count, created_at, updated_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(
      r.id,
      r.kind,
      r.body,
      r.provenance ?? "{}",
      r.answerRef ?? null,
      r.requestedTier ?? null,
      r.useCount ?? 0,
      r.createdAt,
      r.createdAt,
      r.lastUsedAt ?? null,
    );
  }
}

function seedRoot(rows: SeedRow[]): void {
  const db = openStore(tmp, { create: true });
  seed(db, rows);
  db.close();
}

const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-02T00:00:00.000Z";
const T3 = "2026-01-03T00:00:00.000Z";

function edgeTypes(edges: GraphEdge[], a: string, b: string): string[] {
  return edges
    .filter(
      (e) =>
        (e.source === a && e.target === b) ||
        (e.source === b && e.target === a),
    )
    .map((e) => e.type);
}

describe("buildGraph", () => {
  test("nodes carry tier/kind/timestamps and sanitized, whitespace-collapsed excerpts", () => {
    seedRoot([
      {
        id: "a1",
        kind: "decision",
        body: "\x1b[31mred\x1b[0m   text\n\nwith   gaps",
        createdAt: T1,
        lastUsedAt: T3,
        useCount: 7,
        requestedTier: "repo",
      },
      {
        id: "b2",
        kind: "fact",
        body: "x".repeat(300),
        createdAt: T2,
      },
    ]);
    const { nodes, edges } = buildGraph(tmp);
    expect(edges).toEqual([]);
    expect(nodes.map((n) => n.id)).toEqual(["a1", "b2"]); // recency: T3 > T2
    const a1 = nodes[0];
    expect(a1.tier).toBe("repo");
    expect(a1.kind).toBe("decision");
    expect(a1.createdAt).toBe(T1);
    expect(a1.lastUsedAt).toBe(T3);
    expect(a1.useCount).toBe(7);
    expect(a1.origin).toBe("cli");
    expect(a1.excerpt).toBe("red text with gaps");
    expect(a1.excerpt).not.toContain("\x1b");
    // <= 200 chars even for a 300-char body.
    expect(nodes[1].excerpt.length).toBe(200);
  });

  test("near-dup edge between similar bodies, none for dissimilar", () => {
    seedRoot([
      {
        id: "dup-a",
        kind: "fact",
        body: "the quick brown fox jumps over the lazy dog",
        createdAt: T1,
      },
      {
        // 9 shared tokens, 10 total -> jaccard 0.9 >= 0.8
        id: "dup-b",
        kind: "fact",
        body: "the quick brown fox jumps over the lazy dog today",
        createdAt: T2,
      },
      {
        id: "far",
        kind: "fact",
        body: "entirely different vocabulary altogether",
        createdAt: T3,
      },
    ]);
    const { edges } = buildGraph(tmp);
    expect(edgeTypes(edges, "dup-a", "dup-b")).toEqual(["near-dup"]);
    expect(edgeTypes(edges, "dup-a", "far")).toEqual([]);
    expect(edgeTypes(edges, "dup-b", "far")).toEqual([]);
  });

  test("related edge for shared vocabulary below the near-dup threshold", () => {
    seedRoot([
      {
        id: "rel-a",
        kind: "fact",
        body: "alpha beta gamma delta epsilon zeta",
        createdAt: T1,
      },
      {
        // 3 shared of 8 union tokens -> jaccard 0.375: related, not near-dup
        id: "rel-b",
        kind: "fact",
        body: "alpha beta gamma omega theta iota",
        createdAt: T2,
      },
    ]);
    const { edges } = buildGraph(tmp);
    expect(edgeTypes(edges, "rel-a", "rel-b")).toEqual(["related"]);
  });

  test("related edges from distinctive shared terms, not function words", () => {
    seedRoot([
      {
        id: "sqlite-a",
        kind: "decision",
        body: "sqlite fts5 indexes the memory bodies",
        createdAt: T1,
      },
      {
        id: "sqlite-b",
        kind: "fact",
        body: "the sqlite store lives inside the repo root",
        createdAt: T2,
      },
      {
        id: "unrelated",
        kind: "fact",
        body: "keyboard shortcuts mirror the cli",
        createdAt: T3,
      },
      {
        // Only function words + short tokens overlap with sqlite-a — no edge.
        id: "noise",
        kind: "fact",
        body: "this store will have been there",
        createdAt: T1,
      },
    ]);
    const { edges } = buildGraph(tmp);
    expect(edgeTypes(edges, "sqlite-a", "sqlite-b")).toEqual(["related"]);
    expect(edgeTypes(edges, "sqlite-a", "noise")).toEqual([]);
    expect(edgeTypes(edges, "sqlite-a", "unrelated")).toEqual([]);
  });

  test("corpus-generic terms glue nothing: project name everywhere yields no edges", () => {
    seedRoot([
      {
        id: "g1",
        kind: "fact",
        body: "tierkeep cli remember command body",
        createdAt: T1,
      },
      {
        id: "g2",
        kind: "fact",
        body: "tierkeep search cascade output text",
        createdAt: T2,
      },
      {
        id: "g3",
        kind: "fact",
        body: "tierkeep dashboard graph view nodes",
        createdAt: T3,
      },
      {
        id: "g4",
        kind: "fact",
        body: "tierkeep mcp server protocol tools",
        createdAt: T1,
      },
    ]);
    const { edges } = buildGraph(tmp);
    // "tierkeep" appears in every memory — generic glue, no related edges.
    expect(edges.filter((e) => e.type === "related")).toEqual([]);
  });

  test("a node keeps at most its strongest few related neighbors", () => {
    seedRoot([
      {
        id: "hub",
        kind: "fact",
        body: "alpha beta gamma delta epsilon zeta eta theta",
        createdAt: T1,
      },
      {
        id: "sp1",
        kind: "fact",
        body: "alpha beta gamma delta epsilon zeta eta theta extraone",
        createdAt: T2,
      },
      {
        id: "sp2",
        kind: "fact",
        body: "alpha beta gamma delta epsilon zeta eta extratwo",
        createdAt: T3,
      },
      {
        id: "sp3",
        kind: "fact",
        body: "alpha beta gamma delta epsilon zeta extrathree",
        createdAt: T1,
      },
      {
        id: "sp4",
        kind: "fact",
        body: "alpha beta gamma delta epsilon extrafour",
        createdAt: T2,
      },
      {
        id: "sp5",
        kind: "fact",
        body: "alpha beta gamma delta extrafive",
        createdAt: T3,
      },
    ]);
    const { edges } = buildGraph(tmp);
    // sp1 shares the near-dup threshold with hub (jaccard high) — the rest
    // compete for RELATED_MAX_NEIGHBORS related slots.
    const hubRelated = edges.filter(
      (e) => e.type === "related" && (e.source === "hub" || e.target === "hub"),
    );
    expect(hubRelated.length).toBeLessThanOrEqual(3);
  });

  test("session edge when provenance session (or source) matches, none otherwise", () => {
    seedRoot([
      {
        id: "s1",
        kind: "decision",
        body: "one alpha beta",
        createdAt: T1,
        provenance: JSON.stringify({ session: "sess-1", harness: "vibe" }),
      },
      {
        id: "s2",
        kind: "decision",
        body: "two alpha beta",
        createdAt: T2,
        provenance: JSON.stringify({ session: "sess-1" }),
      },
      {
        id: "s3",
        kind: "decision",
        body: "three alpha beta",
        createdAt: T3,
        provenance: JSON.stringify({ session: "sess-2" }),
      },
      {
        id: "s4",
        kind: "decision",
        body: "four alpha beta",
        createdAt: T1,
        provenance: JSON.stringify({ source: "cli-hook" }),
      },
      {
        id: "s5",
        kind: "decision",
        body: "five alpha beta",
        createdAt: T2,
        provenance: JSON.stringify({ source: "cli-hook" }),
      },
      {
        id: "s6",
        kind: "decision",
        body: "six alpha beta",
        createdAt: T3,
        provenance: "{}",
      },
    ]);
    const { edges } = buildGraph(tmp);
    expect(edgeTypes(edges, "s1", "s2")).toContain("session");
    expect(edgeTypes(edges, "s4", "s5")).toContain("session"); // source fallback
    // No SESSION edge when sessions differ (related edges may still exist —
    // these fixture bodies share vocabulary; that is pinned separately).
    expect(edgeTypes(edges, "s1", "s3")).not.toContain("session");
    expect(edgeTypes(edges, "s1", "s6")).not.toContain("session");
    expect(edgeTypes(edges, "s3", "s6")).not.toContain("session");
  });

  test("answer edge from a question to its answer_ref when both nodes present", () => {
    seedRoot([
      {
        id: "ans-1",
        kind: "solution",
        body: "the answer body words",
        createdAt: T1,
      },
      {
        id: "q-1",
        kind: "question",
        body: "the question body words",
        createdAt: T2,
        answerRef: "ans-1",
      },
    ]);
    const { edges } = buildGraph(tmp);
    const answerEdges = edges.filter((e) => e.type === "answer");
    expect(answerEdges).toEqual([
      { source: "q-1", target: "ans-1", type: "answer" },
    ]);
  });

  test("noHome skips the user tier; with home it is included", () => {
    const home = path.join(tmp, "home");
    mkdirSync(home);
    const homeDb = openHomeStore(home, { create: true });
    seed(homeDb, [
      { id: "u-1", kind: "preference", body: "user pref words", createdAt: T3 },
    ]);
    homeDb.close();
    seedRoot([
      { id: "r-1", kind: "decision", body: "repo dec words", createdAt: T1 },
    ]);
    process.env.TIERKEEP_HOME = home;
    const withHome = buildGraph(tmp);
    expect(withHome.nodes.map((n) => [n.id, n.tier])).toEqual([
      ["u-1", "user"],
      ["r-1", "repo"],
    ]);
    const noHome = buildGraph(tmp, { noHome: true });
    expect(noHome.nodes.map((n) => n.id)).toEqual(["r-1"]);
  });

  test("caps: node cap picks most recent, edge cap truncates", () => {
    // 401 near-identical rows: every pair is a near-dup, so edges far exceed
    // the cap; recency (createdAt ascending) decides which 400 nodes survive.
    const rows: SeedRow[] = Array.from({ length: 401 }, (_, i) => ({
      id: `n-${String(i).padStart(3, "0")}`,
      kind: "fact",
      body: "alpha beta gamma delta epsilon zeta",
      createdAt: new Date(Date.parse(T1) + i * 1000).toISOString(),
    }));
    seedRoot(rows);
    const { nodes, edges } = buildGraph(tmp);
    expect(nodes.length).toBe(GRAPH_NODE_CAP);
    expect(edges.length).toBe(GRAPH_EDGE_CAP);
    // The oldest row is the one dropped.
    expect(nodes.some((n) => n.id === "n-000")).toBe(false);
    expect(nodes.some((n) => n.id === "n-400")).toBe(true);
    // Every edge references a present node.
    const ids = new Set(nodes.map((n) => n.id));
    for (const e of edges) {
      expect(ids.has(e.source)).toBe(true);
      expect(ids.has(e.target)).toBe(true);
    }
  });

  test("near-duplicates cannot spend related slots: crowded-out pairs still link", () => {
    // ndup-a is a near-duplicate of three rows whose shared terms far
    // outweigh the single term it shares with rel-e — and rel-e is in the
    // same situation with its own three near-duplicates. If selection slots
    // went to near-dup pairs first, both endpoints would discard every slot
    // and the a-e related edge would never exist.
    const core = "zephyr quanta jinxed fjords vexed waltz";
    const alt = "orchid maple cedar walnut";
    seedRoot([
      { id: "ndup-a", kind: "fact", body: `${core} xylon`, createdAt: T1 },
      { id: "ndup-b", kind: "fact", body: core, createdAt: T1 },
      { id: "ndup-c", kind: "fact", body: core, createdAt: T1 },
      { id: "ndup-d", kind: "fact", body: core, createdAt: T1 },
      { id: "rel-e", kind: "fact", body: `${alt} xylon`, createdAt: T2 },
      { id: "rel-f", kind: "fact", body: alt, createdAt: T2 },
      { id: "rel-g", kind: "fact", body: alt, createdAt: T2 },
      { id: "rel-h", kind: "fact", body: alt, createdAt: T2 },
      // Fillers keep the shared cores below the corpus-generic cutoff.
      { id: "fill-1", kind: "fact", body: "aaone abtwo", createdAt: T3 },
      { id: "fill-2", kind: "fact", body: "acthree adfour", createdAt: T3 },
      { id: "fill-3", kind: "fact", body: "aefive afsix", createdAt: T3 },
      { id: "fill-4", kind: "fact", body: "agseven aheight", createdAt: T3 },
    ]);
    const { edges } = buildGraph(tmp);
    // Sanity: the near-dup edges the scenario is built on do exist.
    expect(edgeTypes(edges, "ndup-a", "ndup-b")).toContain("near-dup");
    expect(edgeTypes(edges, "rel-e", "rel-f")).toContain("near-dup");
    // The one genuinely related pair must still connect.
    expect(edgeTypes(edges, "ndup-a", "rel-e")).toContain("related");
  });
});
