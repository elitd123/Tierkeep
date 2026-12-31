import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initRoot } from "../src/core/root";
import {
  findNearDuplicates,
  NEAR_DUP_THRESHOLD,
  nearDuplicatePairs,
  normalizeTokens,
} from "../src/db/dedupe";
import { openStore } from "../src/db/store";

let tmp: string;
let db: Database;
let savedHome: string | undefined;

beforeEach(() => {
  // Hermetic: the dev guard (bun test execPath) makes initRoot skip the home
  // bootstrap, so in-process tests stay out of any real TIERKEEP_HOME.
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-dedupe-"));
  initRoot(tmp);
  db = openStore(tmp, { create: true });
});

afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
});

function addMemory(body: string): string {
  const id = randomUUID();
  db.query("INSERT INTO memories (id, kind, body) VALUES (?, 'fact', ?)").run(
    id,
    body,
  );
  return id;
}

describe("normalizeTokens", () => {
  test("lowercase alphanumeric, punctuation split, deduped", () => {
    expect(normalizeTokens("Use BUN, use bun! (v1.2)")).toEqual([
      "use",
      "bun",
      "v1",
      "2",
    ]);
    expect(normalizeTokens("!!! …")).toEqual([]);
  });

  test("diacritics fold (NFKD + marks stripped) to the FTS-folded form", () => {
    expect(normalizeTokens("použiť SQLite")).toEqual(["pouzit", "sqlite"]);
    expect(normalizeTokens("Použiť,Použit!")).toEqual(["pouzit"]);
  });

  test("CJK letters stay whole tokens, never split to nothing", () => {
    expect(normalizeTokens("使用 SQLite 存储")).toEqual([
      "使用",
      "sqlite",
      "存储",
    ]);
  });
});

describe("findNearDuplicates", () => {
  test("exact duplicate found at 1.0 regardless of case and punctuation", () => {
    const id = addMemory("always use bun for installs");
    const dups = findNearDuplicates(db, "Always use BUN, for installs!");
    expect(dups.length).toBe(1);
    expect(dups[0]?.id).toBe(id);
    expect(dups[0]?.jaccard).toBe(1);
  });

  test("token overlap below threshold is not flagged", () => {
    addMemory("always use pnpm for deploys and caching");
    const dups = findNearDuplicates(db, "always use bun for local tests");
    expect(dups.length).toBe(0);
  });

  test("boundary: Jaccard exactly at the threshold is flagged (>=)", () => {
    addMemory("cache layer works well");
    const dups = findNearDuplicates(db, "cache layer works well here");
    // {cache,layer,works,well} vs {cache,layer,works,well,here}: 4/5 = 0.8
    expect(dups.length).toBe(1);
    expect(dups[0]?.jaccard).toBe(NEAR_DUP_THRESHOLD);
  });

  test("folded spelling variants land as exact duplicates (1.0)", () => {
    addMemory("použiť bun for everything here");
    const dups = findNearDuplicates(db, "pouzit bun for everything here");
    expect(dups.length).toBe(1);
    expect(dups[0]?.jaccard).toBe(1);
  });

  test("bodies with no queryable tokens match nothing, never throw", () => {
    addMemory("plain tokens sit here");
    expect(findNearDuplicates(db, "!!! ???")).toEqual([]);
    expect(findNearDuplicates(db, "")).toEqual([]);
  });

  test("sorted by jaccard desc, then id asc on ties", () => {
    const dupA = addMemory("the deploy step uses docker compose now");
    const dupB = addMemory("the deploy step uses docker compose now");
    const near = addMemory("the deploy step uses podman instead");
    const dups = findNearDuplicates(
      db,
      "The deploy step uses docker compose NOW",
      0.4,
    );
    expect(dups.map((d) => d.jaccard)).toEqual([1, 1, 4 / 9]);
    expect([dups[0]?.id, dups[1]?.id]).toEqual(
      [dups[0]?.id, dups[1]?.id].sort(),
    );
    expect(dups[0]?.id).not.toBe(dups[1]?.id);
    expect(dups[2]?.id).toBe(near);
    expect(new Set([dups[0]?.id, dups[1]?.id])).toEqual(new Set([dupA, dupB]));
  });
});

test("filters an excluded pair only once across shared prefix tokens", () => {
  const body = "one two three four five six seven eight nine ten";
  let calls = 0;
  const pairs = nearDuplicatePairs([{ body }, { body }], () => {
    calls++;
    return false;
  });
  expect([...pairs]).toEqual([]);
  expect(calls).toBe(1);
});

test("indexed near-duplicate pairs match exhaustive Jaccard including threshold ties", () => {
  const words = [
    "apple",
    "shâred",
    "x",
    "水",
    "citrus",
    "pear",
    "berry",
    "plum",
  ];
  const rows = Array.from({ length: 256 }, (_, mask) => ({
    body: words.filter((_, bit) => mask & (1 << bit)).join(" "),
    id: mask,
  }));
  rows.push({ body: "SHARED apple apple", id: 256 }, { body: "!!!", id: 257 });
  const sets = rows.map(({ body }) => new Set(normalizeTokens(body)));
  const expected: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const intersection = [...sets[i]].filter((w) => sets[j].has(w)).length;
      const union = new Set([...sets[i], ...sets[j]]).size;
      if (union && intersection / union >= NEAR_DUP_THRESHOLD)
        expected.push([i, j, intersection / union].join(":"));
    }
  }
  const actual = [...nearDuplicatePairs(rows)].map(({ left, right, score }) =>
    [left.id, right.id, score].join(":"),
  );
  expect(actual.sort()).toEqual(expected.sort());
});
