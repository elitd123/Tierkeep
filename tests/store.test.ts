import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initRoot } from "../src/core/root";
import { MIGRATIONS } from "../src/db/migrations";
import {
  bumpUsage,
  dbPath,
  latestSchemaVersion,
  openStore,
  runMigrations,
  schemaVersion,
} from "../src/db/store";

let tmp: string;
let db: Database;
let savedHome: string | undefined;

beforeEach(() => {
  // Hermetic: the dev guard (bun test execPath) makes initRoot skip the home
  // bootstrap, so in-process tests stay out of any real TIERKEEP_HOME.
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-store-"));
  initRoot(tmp);
  db = openStore(tmp, { create: true });
});

afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
});

describe("migrations", () => {
  test("applies all migrations and is idempotent", () => {
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    runMigrations(db);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
  });

  test("a current schema needs no writer lock to check migrations", () => {
    const concurrent = openStore(tmp);
    try {
      concurrent.exec("PRAGMA busy_timeout=1");
      db.exec("BEGIN IMMEDIATE");
      expect(() => runMigrations(concurrent)).not.toThrow();
    } finally {
      db.exec("ROLLBACK");
      concurrent.close();
    }
  });

  test("newer schemas are rejected without changing the store", () => {
    const futureVersion = latestSchemaVersion() + 1;
    db.query(
      "INSERT INTO schema_migrations (version, name) VALUES (?, 'future')",
    ).run(futureVersion);
    db.query(
      "INSERT INTO memories (id, kind, body) VALUES ('keep', 'fact', 'unchanged')",
    ).run();

    const message = `store schema ${futureVersion} is newer than supported schema ${latestSchemaVersion()}`;
    expect(() => openStore(tmp, { readonly: true })).toThrow(message);
    expect(() => openStore(tmp)).toThrow(message);
    expect(() => runMigrations(db)).toThrow(message);
    expect(schemaVersion(db)).toBe(futureVersion);
    expect(
      db.query("SELECT body FROM memories WHERE id = 'keep'").get(),
    ).toEqual({ body: "unchanged" });
  });

  test("002 adds usage/decay columns with safe defaults", () => {
    const id = randomUUID();
    db.query(
      "INSERT INTO memories (id, kind, body) VALUES (?, 'fact', 'bun is the runtime')",
    ).run(id);
    const row = db
      .query("SELECT use_count, last_used_at FROM memories WHERE id = ?")
      .get(id) as { use_count: number; last_used_at: string | null };
    expect(row.use_count).toBe(0);
    expect(row.last_used_at).toBeNull();
    db.query(
      "UPDATE memories SET last_used_at = '2026-11-09T00:00:00Z', use_count = use_count + 1 WHERE id = ?",
    ).run(id);
    const after = db
      .query("SELECT use_count, last_used_at FROM memories WHERE id = ?")
      .get(id) as { use_count: number; last_used_at: string | null };
    expect(after.use_count).toBe(1);
    expect(after.last_used_at).toBe("2026-11-09T00:00:00Z");
  });
});

describe("fts", () => {
  test("memory insert is searchable via memories_fts", () => {
    db.query(
      "INSERT INTO memories (id, kind, body, review_state, origin, question_status) VALUES (?, 'decision', 'use WAL mode for the store', 'candidate', 'cli', NULL)",
    ).run(randomUUID());
    const rows = db
      .query(
        "SELECT body_norm FROM memories_fts WHERE memories_fts MATCH 'WAL'",
      )
      .all();
    expect(rows.length).toBe(1);
  });
});

describe("integrity", () => {
  test("question_status constraint enforced", () => {
    expect(() =>
      db
        .query(
          "INSERT INTO memories (id, kind, body, question_status) VALUES (?, 'question', 'q', 'bogus')",
        )
        .run(randomUUID()),
    ).toThrow();
  });

  test("preference kind accepted, bogus kind rejected", () => {
    db.query(
      "INSERT INTO memories (id, kind, body) VALUES (?, 'preference', 'always use bun')",
    ).run(randomUUID());
    expect(() =>
      db
        .query("INSERT INTO memories (id, kind, body) VALUES (?, 'bogus', 'x')")
        .run(randomUUID()),
    ).toThrow();
  });

  test("provenance JSON roundtrips", () => {
    const id = randomUUID();
    const provenance = JSON.stringify({
      harness: "vibe",
      session: "abc123",
    });
    db.query(
      "INSERT INTO memories (id, kind, body, provenance) VALUES (?, 'fact', 'chose sqlite', ?)",
    ).run(id, provenance);
    const row = db
      .query("SELECT provenance FROM memories WHERE id = ?")
      .get(id) as { provenance: string };
    expect(JSON.parse(row.provenance)).toEqual({
      harness: "vibe",
      session: "abc123",
    });
  });

  test("answer_ref must reference an existing memory", () => {
    expect(() =>
      db
        .query(
          "INSERT INTO memories (id, kind, body, answer_ref) VALUES (?, 'question', 'q', ?)",
        )
        .run(randomUUID(), randomUUID()),
    ).toThrow();
  });

  test("requested_tier: agent scope persisted, CLI default null, bogus rejected", () => {
    const id = randomUUID();
    db.query(
      "INSERT INTO memories (id, kind, body, requested_tier) VALUES (?, 'fact', 'x', 'user')",
    ).run(id);
    expect(
      (
        db
          .query("SELECT requested_tier FROM memories WHERE id = ?")
          .get(id) as { requested_tier: string | null }
      ).requested_tier,
    ).toBe("user");
    db.query(
      "INSERT INTO memories (id, kind, body) VALUES (?, 'fact', 'cli default')",
    ).run(randomUUID());
    expect(() =>
      db
        .query(
          "INSERT INTO memories (id, kind, body, requested_tier) VALUES (?, 'fact', 'x', 'bogus')",
        )
        .run(randomUUID()),
    ).toThrow();
    expect(latestSchemaVersion()).toBe(schemaVersion(db));
  });

  test("row updates refresh updated_at (trigger), insert default stays", () => {
    const id = randomUUID();
    db.query(
      "INSERT INTO memories (id, kind, body, created_at, updated_at) VALUES (?, 'fact', 'x', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run(id);
    db.query("UPDATE memories SET body = 'y' WHERE id = ?").run(id);
    const row = db
      .query("SELECT updated_at FROM memories WHERE id = ?")
      .get(id) as { updated_at: string };
    expect(row.updated_at).not.toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("readonly", () => {
  test("readonly open sets busy_timeout + query_only", () => {
    const ro = openStore(tmp, { readonly: true });
    const busy = ro.query("PRAGMA busy_timeout").get() as {
      timeout: number;
    };
    const qo = ro.query("PRAGMA query_only").get() as { query_only: number };
    expect(busy.timeout).toBe(5000);
    expect(qo.query_only).toBe(1);
    ro.close();
  });

  test("deleted store file: clean TierkeepError, never a raw SQLite CANTOPEN", () => {
    // Windows refuses to unlink a file with an open handle (EBUSY), and the
    // missing-store behavior under test is identical either way — close the
    // shared handle first and reopen it for the tests that follow. Take the
    // sidecars too: a stale WAL makes the recreated file unreadable
    // (deleting a store means the whole set).
    db.close();
    try {
      rmSync(dbPath(tmp), { force: true });
      rmSync(`${dbPath(tmp)}-wal`, { force: true });
      rmSync(`${dbPath(tmp)}-shm`, { force: true });
      expect(() => openStore(tmp, { readonly: true })).toThrow(/store missing/);
      // RW still creates + migrates (init semantics) — no readonly probe there.
      const db2 = openStore(tmp, { create: true });
      expect(schemaVersion(db2)).toBe(latestSchemaVersion());
      db2.close();
    } finally {
      db = openStore(tmp, { create: true });
    }
  });
});

describe("usage bump", () => {
  // The usage limit is time-based, so the clock is frozen here.
  const halfLife = 30;
  const now = new Date("2026-06-15T12:00:00Z"); // cutoff = 2026-05-16T12:00:00.000Z

  function countsOf(id: string): {
    use_count: number;
    last_used_at: string | null;
  } {
    return db
      .query("SELECT use_count, last_used_at FROM memories WHERE id = ?")
      .get(id) as { use_count: number; last_used_at: string | null };
  }

  test("first bump sets last_used_at; an immediate second bump is a no-op (usage limit)", () => {
    const id = randomUUID();
    db.query(
      "INSERT INTO memories (id, kind, body) VALUES (?, 'fact', 'x')",
    ).run(id);
    expect(bumpUsage(db, [id], { now, halfLife })).toBe(true);
    const first = countsOf(id);
    expect(first.use_count).toBe(1);
    expect(first.last_used_at).toBe(now.toISOString());

    // Re-retrieved within the half-life: rate-limited, nothing moves.
    expect(bumpUsage(db, [id], { now, halfLife })).toBe(true);
    expect(bumpUsage(db, [id, id], { now, halfLife })).toBe(true);
    expect(countsOf(id)).toEqual(first);
  });

  test("backdating last_used_at beyond the half-life bumps again; exactly at the cutoff does not", () => {
    const stale = randomUUID();
    const straddling = randomUUID();
    db.query(
      "INSERT INTO memories (id, kind, body, last_used_at) VALUES (?, 'fact', 'x', '2026-05-01T00:00:00Z')",
    ).run(stale);
    // Exactly one half-life old: the gate is strict (<), not (<=).
    db.query(
      "INSERT INTO memories (id, kind, body, last_used_at) VALUES (?, 'fact', 'x', '2026-05-16T12:00:00.000Z')",
    ).run(straddling);
    expect(bumpUsage(db, [stale, straddling], { now, halfLife })).toBe(true);
    expect(countsOf(stale)).toEqual({
      use_count: 1,
      last_used_at: now.toISOString(),
    });
    expect(countsOf(straddling)).toEqual({
      use_count: 0,
      last_used_at: "2026-05-16T12:00:00.000Z",
    });
  });

  test("bumpUsage is best-effort: never throws, false on a read-only handle", () => {
    expect(bumpUsage(db, [randomUUID()], { now, halfLife })).toBe(true);
    expect(bumpUsage(db, [], { now, halfLife })).toBe(true);
    const ro = openStore(tmp, { readonly: true });
    expect(bumpUsage(ro, [randomUUID()], { now, halfLife })).toBe(false);
    ro.close();
  });

  test("rw opens run synchronous=NORMAL under WAL", () => {
    const mode = db.query("PRAGMA synchronous").get() as {
      synchronous: number;
    };
    expect(mode.synchronous).toBe(1);
  });
});
