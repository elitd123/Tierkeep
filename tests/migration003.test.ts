import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { remember } from "../src/core/remember";
import { initRoot } from "../src/core/root";
import { search } from "../src/core/search";
import { MIGRATIONS } from "../src/db/migrations";
import { dbPath, openStore, schemaVersion } from "../src/db/store";

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-migration003-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
});

describe("migration 003 — body_norm", () => {
  test("a compatibility character is captured and found by its folded spelling", () => {
    initRoot(tmp);
    // U+FB01 LATIN SMALL LIGATURE FI. NFKD folds it to "fi"; FTS5's unicode61
    // does not, which is exactly why the index reads body_norm.
    remember({
      cwd: tmp,
      kind: "decision",
      body: "we shipped the ﬁnal build on friday",
      requestedTier: "repo",
      origin: "cli",
    });
    const hits = search({ cwd: tmp, query: "final" });
    expect(hits).toHaveLength(1);
    expect(hits[0].excerpt).toContain("ﬁnal");
  });

  test("diacritics still fold in both directions", () => {
    initRoot(tmp);
    remember({
      cwd: tmp,
      kind: "fact",
      body: "používame bun namiesto npm",
      requestedTier: "repo",
      origin: "cli",
    });
    expect(search({ cwd: tmp, query: "pouzivame" })).toHaveLength(1);
    expect(search({ cwd: tmp, query: "používame" })).toHaveLength(1);
  });

  test("body_norm is written on capture and differs from the raw body", () => {
    initRoot(tmp);
    const res = remember({
      cwd: tmp,
      kind: "decision",
      body: "We Chose BUN — ﬁnal",
      requestedTier: "repo",
      origin: "cli",
    });
    const db = openStore(tmp, { readonly: true });
    try {
      const row = db
        .query("SELECT body, body_norm FROM memories WHERE id = ?")
        .get(res.id) as { body: string; body_norm: string };
      expect(row.body).toBe("We Chose BUN — ﬁnal");
      expect(row.body_norm).toBe("we chose bun — final");
    } finally {
      db.close();
    }
  });

  test("a row written without body_norm is still searchable (trigger fallback)", () => {
    initRoot(tmp);
    const db = openStore(tmp);
    try {
      db.query(
        "INSERT INTO memories (id, kind, body) VALUES ('raw-1', 'decision', 'raw insert stays findable')",
      ).run();
    } finally {
      db.close();
    }
    const hits = search({ cwd: tmp, query: "findable" });
    expect(hits.map((h) => h.id)).toEqual(["raw-1"]);
  });

  test("a v2 store is backfilled on open: existing rows become searchable", () => {
    // Build a v2 store by hand: migrations 1 and 2 only, no body_norm column.
    initRoot(tmp);
    const file = dbPath(tmp);
    const raw = new Database(file);
    raw.exec("DROP TABLE memories_fts");
    raw.exec("DROP TABLE memories");
    raw.exec("DROP TABLE schema_migrations");
    for (const m of MIGRATIONS.filter((m) => m.version <= 2)) raw.exec(m.sql);
    raw.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
    );
    raw.exec(
      "INSERT INTO schema_migrations (version, name) VALUES (1,'001_init'),(2,'002_usage_decay')",
    );
    raw
      .query(
        "INSERT INTO memories (id, kind, body, created_at, updated_at) VALUES (?, 'decision', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
      .run("legacy-1", "legacy row about the ﬁnal release");
    raw.close();

    // Opening read-write runs the remaining migrations (3 onwards).
    const db = openStore(tmp);
    try {
      expect(schemaVersion(db)).toBe(MIGRATIONS.length);
      const row = db
        .query(
          "SELECT body_norm, updated_at FROM memories WHERE id = 'legacy-1'",
        )
        .get() as { body_norm: string; updated_at: string };
      expect(row.body_norm).toBe("legacy row about the final release");
      // The backfill must not rewrite edit history.
      expect(row.updated_at).toBe("2026-01-01T00:00:00.000Z");
    } finally {
      db.close();
    }

    expect(search({ cwd: tmp, query: "final" })).toHaveLength(1);
  });

  test("re-opening an already-migrated store is a no-op", () => {
    initRoot(tmp);
    const first = openStore(tmp);
    const v = schemaVersion(first);
    first.close();
    const second = openStore(tmp);
    expect(schemaVersion(second)).toBe(v);
    second.close();
  });
});
