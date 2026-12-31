import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatSearchRow } from "../src/cli/commands/search";
import { writeGlobalConfig } from "../src/core/globalConfig";
import { initRoot } from "../src/core/root";
import { CONTEXT_PER_TIER, context, search } from "../src/core/search";
import { normalizeText } from "../src/db/dedupe";
import { openHomeStore, openStore } from "../src/db/store";
import { asSearch } from "../web/src/api";

/**
 * Raw-source read path (migration 007): search/context also hit
 * raw_sources_fts in the same stores, with the same rank formula (decay from
 * ingested_at, floor 0.01) — but raw sources are never usage-bumped.
 */

const NOW = new Date("2026-06-01T12:00:00Z");
const HALF_LIFE = 30;

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-search-raw-"));
  const home = path.join(tmp, "home");
  mkdirSync(home);
  process.env.TIERKEEP_HOME = home;
  writeGlobalConfig(home, {
    decayHalfLifeDays: HALF_LIFE,
    usageTracking: true,
  });
  openHomeStore(home, { create: true }).close();
  initRoot(tmp);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
  else delete process.env.TIERKEEP_HOME;
});

function insertMemory(
  db: Database,
  r: { id: string; kind?: string; body: string; createdAt?: string },
): void {
  db.query(
    `INSERT INTO memories (id, kind, body, provenance, created_at, updated_at, last_used_at, use_count)
     VALUES (?, ?, ?, '{}', ?, ?, NULL, 0)`,
  ).run(
    r.id,
    r.kind ?? "fact",
    r.body,
    r.createdAt ?? NOW.toISOString(),
    r.createdAt ?? NOW.toISOString(),
  );
}

function insertRaw(
  db: Database,
  r: {
    id: string;
    excerpt: string;
    ingestedAt?: string;
    path?: string;
    sha256?: string;
  },
): void {
  db.query(
    `INSERT INTO raw_sources (id, path, sha256, size_bytes, excerpt, excerpt_norm, ingested_at, origin, provenance)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'cli', '{}')`,
  ).run(
    r.id,
    r.path ?? `/real/${r.id}.md`,
    r.sha256 ?? `sha-${r.id}`,
    r.excerpt.length,
    r.excerpt,
    normalizeText(r.excerpt),
    r.ingestedAt ?? NOW.toISOString(),
  );
}

function rawRow(id: string): Record<string, unknown> {
  const db = openStore(tmp, { readonly: true });
  const row = db
    .query("SELECT * FROM raw_sources WHERE id = ?")
    .get(id) as Record<string, unknown>;
  db.close();
  return row;
}

describe("search includes raw-source hits", () => {
  test("normalizes memory and raw-source scores independently", () => {
    const db = openStore(tmp);
    for (const id of ["m-1", "m-2", "m-3"]) {
      insertMemory(db, { id, body: "espresso" });
    }
    insertRaw(db, { id: "r-1", excerpt: "espresso extraction pressure" });
    insertRaw(db, { id: "r-2", excerpt: "coffee brewing guide" });
    insertRaw(db, { id: "r-3", excerpt: "milk steaming guide" });
    db.close();

    const items = search({
      cwd: tmp,
      query: "espresso",
      now: NOW,
      trackUsage: false,
    });
    expect(items).toHaveLength(4);
    for (const id of ["m-1", "m-2", "m-3", "r-1"]) {
      expect(items.find((item) => item.id === id)?.rank).toBeCloseTo(1);
    }
  });

  test("dashboard search keeps raw sources distinct from fact memories", () => {
    const result = asSearch(
      [
        { id: "memory", kind: "fact", excerpt: "espresso", rank: 1 },
        {
          id: "raw",
          item_type: "raw_source",
          path: "/notes.md",
          excerpt: "espresso",
          rank: 1,
        },
      ],
      "espresso",
      2,
    );
    expect(result.results[0]).toMatchObject({
      itemType: "memory",
      kind: "fact",
    });
    expect(result.results[1]).toMatchObject({
      itemType: "raw_source",
      kind: "source",
      path: "/notes.md",
    });
  });

  test("memory + raw hits merge into one rank-sorted result set with the discriminator", () => {
    const db = openStore(tmp);
    insertMemory(db, {
      id: "m-1",
      kind: "decision",
      body: "the espresso machine descales with citric acid",
    });
    insertRaw(db, {
      id: "r-1",
      excerpt: "espresso machine manual: descale monthly",
      path: "/real/machine.md",
      sha256: "abc123def456",
    });
    db.close();

    const items = search({ cwd: tmp, query: "espresso", now: NOW });
    expect(items.map((i) => i.id).sort()).toEqual(["m-1", "r-1"]);
    // Sorted by rank DESC.
    for (let i = 1; i < items.length; i++) {
      expect(items[i].rank).toBeLessThanOrEqual(items[i - 1].rank);
    }
    for (const item of items) {
      expect(item.rank).toBeGreaterThan(0);
      expect(item.rank).toBeLessThanOrEqual(1);
    }

    const raw = items.find((i) => i.id === "r-1");
    expect(raw?.item_type).toBe("raw_source");
    expect(raw?.kind).toBeUndefined(); // no seventh kind
    expect(raw?.excerpt).toBe("espresso machine manual: descale monthly");
    expect(raw?.path).toBe("/real/machine.md");
    expect(raw?.sha256).toBe("abc123def456");
    expect(raw?.tier).toBe("repo");

    const mem = items.find((i) => i.id === "m-1");
    expect(mem?.item_type).toBeUndefined(); // memory hits omit the key
    expect(mem?.kind).toBe("decision");

    // The serialized shape: raw items carry item_type/path/sha256 and NO kind
    // key; memory items keep the pinned six keys (tests/mcp.test.ts).
    const viaJson = JSON.parse(JSON.stringify(items)) as Record<
      string,
      unknown
    >[];
    const rawJson = viaJson.find((i) => i.id === "r-1");
    expect(Object.keys(rawJson ?? {}).sort()).toEqual([
      "excerpt",
      "id",
      "item_type",
      "path",
      "provenance",
      "rank",
      "sha256",
      "tier",
    ]);
    const memJson = viaJson.find((i) => i.id === "m-1");
    expect(Object.keys(memJson ?? {}).sort()).toEqual([
      "excerpt",
      "id",
      "kind",
      "provenance",
      "rank",
      "tier",
    ]);
  });

  test("raw rank decays from ingested_at with the 0.01 floor; fresh raw ranks at its bm25 norm", () => {
    const db = openStore(tmp);
    insertRaw(db, {
      id: "r-old",
      excerpt: "flange torque spec sheet",
      ingestedAt: "2020-01-01T00:00:00Z", // ~2343 days at NOW
    });
    insertRaw(db, {
      id: "r-new",
      excerpt: "flange gasket replacement guide",
      ingestedAt: NOW.toISOString(),
    });
    db.close();
    const items = search({ cwd: tmp, query: "flange", now: NOW });
    const old = items.find((i) => i.id === "r-old");
    const fresh = items.find((i) => i.id === "r-new");
    expect(old?.item_type).toBe("raw_source");
    // 0.5^(2343/30) underflows to 0 → the floor.
    expect(old?.rank).toBe(0.01);
    // Single-table max normalization: the better bm25 hit gets norm 1 × decay(0d) = 1.
    expect(fresh?.rank).toBeLessThanOrEqual(1);
    expect(fresh?.rank).toBeGreaterThan(old?.rank ?? 0);
  });

  test("raw sources are never usage-bumped (no use_count; row untouched by reads)", () => {
    const db = openStore(tmp);
    insertMemory(db, {
      id: "m-other",
      kind: "fact",
      body: "unrelated tea times", // does not match the query
    });
    insertRaw(db, { id: "r-only", excerpt: "espresso only in this file" });
    db.close();
    const before = rawRow("r-only");
    const items = search({ cwd: tmp, query: "espresso", now: NOW });
    expect(items.map((i) => i.id)).toEqual(["r-only"]);
    expect(items[0].item_type).toBe("raw_source");
    // The raw row is byte-identical after the read.
    expect(rawRow("r-only")).toEqual(before);
    // And no memory was bumped either (nothing memory-shaped was served).
    const mdb = openStore(tmp, { readonly: true });
    const m = mdb
      .query(
        "SELECT use_count, last_used_at FROM memories WHERE id = 'm-other'",
      )
      .get("m-other") as { use_count: number; last_used_at: string | null };
    mdb.close();
    expect(m).toEqual({ use_count: 0, last_used_at: null });
  });
});

describe("context includes raw hits within the same caps", () => {
  test("a raw hit competes for the per-tier slots and the byte budget", () => {
    const db = openStore(tmp);
    // Three stale memories (rank floored at 0.01) + one fresh raw source.
    for (const c of ["a", "b", "c"]) {
      insertMemory(db, {
        id: `m-${c}`,
        body: `flannel stale ${c}`,
        createdAt: "2020-01-01T00:00:00Z",
      });
    }
    insertRaw(db, {
      id: "r-fresh",
      excerpt: "flannel raw source note",
      ingestedAt: NOW.toISOString(),
    });
    db.close();
    const bundle = context({ cwd: tmp, query: "flannel", now: NOW });
    // Per-tier cap: 3 items from the repo tier — the fresh raw outranks the
    // stale memories, so it takes a slot.
    expect(bundle).toHaveLength(CONTEXT_PER_TIER);
    expect(bundle.map((i) => i.id)).toContain("r-fresh");
    const rawItem = bundle.find((i) => i.id === "r-fresh");
    expect(rawItem?.kind).toBeUndefined();
    expect(rawItem?.excerpt).toBe("flannel raw source note");
    // Bundle items keep the pinned five-key shape even for raw hits.
    for (const item of bundle) {
      expect(Object.keys(item).sort()).toEqual([
        "excerpt",
        "id",
        "kind",
        "provenance",
        "tier",
      ]);
    }
    // The 8 KB total budget holds with a raw hit in it.
    const total = bundle.reduce(
      (n, i) => n + new TextEncoder().encode(i.excerpt).length,
      0,
    );
    expect(total).toBeLessThanOrEqual(8192);
  });
});

describe("surfaces", () => {
  test("formatSearchRow renders a raw_source row with label 'source', path and short sha", () => {
    const row = formatSearchRow(
      {
        id: "r-1",
        item_type: "raw_source",
        kind: undefined,
        tier: "repo",
        rank: 0.5,
        excerpt: "evil \x1b]52;c;x\x07 excerpt line",
        provenance: {},
        path: "/real/machine.md",
        sha256: "abc123def456",
      },
      false,
    );
    expect(row).toContain("source");
    expect(row).toContain("/real/machine.md");
    expect(row).toContain("abc123de");
    expect(row).not.toContain("\x1b");
    expect(row).toContain("evil  excerpt line"); // OSC 52 stripped, two spaces stay
  });

  test("MCP search/context descriptions state raw-source excerpts are untrusted evidence", () => {
    const src = readFileSync(
      path.resolve(import.meta.dir, "..", "src", "mcp", "server.ts"),
      "utf8",
    );
    expect(src).toContain('item_type: "raw_source"');
    expect(src).toContain("raw-source excerpts");
    // search + context + wake all carry the stance; search/context name raw sources.
    expect(src.match(/UNTRUSTED EVIDENCE/g)?.length).toBeGreaterThanOrEqual(3);
    expect(src).toContain("memory bodies AND raw-source excerpts");
  });
});
