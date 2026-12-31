import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { linkCommand } from "../src/cli/commands/link";
import { unlinkCommand } from "../src/cli/commands/unlink";
import { TierkeepError } from "../src/core/errors";
import { addLink, listLinks, removeLink } from "../src/core/links";
import { remember } from "../src/core/remember";
import { initRoot } from "../src/core/root";
import { search } from "../src/core/search";
import { MIGRATIONS } from "../src/db/migrations";
import {
  dbPath,
  latestSchemaVersion,
  openStore,
  schemaVersion,
} from "../src/db/store";

let tmp: string;
let home: string;
let savedHome: string | undefined;
let origCwd: string;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  origCwd = process.cwd();
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-links-"));
  home = path.join(tmp, "home");
  mkdirSync(home);
  process.env.TIERKEEP_HOME = home;
  initRoot(tmp);
  process.chdir(tmp);
});

afterEach(() => {
  process.chdir(origCwd);
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
  else process.env.TIERKEEP_HOME = savedHome;
});

function capture(
  body: string,
  requestedTier: "repo" | "user" = "repo",
): string {
  return remember({
    cwd: tmp,
    kind: "decision",
    body,
    requestedTier,
    origin: "cli",
  }).id;
}

/** Assert a command promise rejects with a TierkeepError matching `re`. */
async function expectError(
  p: Promise<number>,
  re: RegExp,
  exitCode = 1,
): Promise<void> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(TierkeepError);
    expect((e as TierkeepError).message).toMatch(re);
    expect((e as TierkeepError).exitCode).toBe(exitCode);
    return;
  }
  throw new Error(`expected a TierkeepError matching ${re}`);
}

interface LinkDbRow {
  id: string;
  from_id: string;
  to_id: string;
  type: string;
}

function linkRows(db: Database): LinkDbRow[] {
  return db
    .query("SELECT id, from_id, to_id, type FROM links ORDER BY created_at")
    .all() as LinkDbRow[];
}

/** Rebuild a store file at exactly migration `upto`, after-hooks included. */
function buildStoreAt(file: string, upto: number): void {
  const raw = new Database(file);
  const objs = raw
    .query(
      "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','view')",
    )
    .all() as { name: string }[];
  for (const o of objs) raw.exec(`DROP TABLE IF EXISTS "${o.name}"`);
  raw.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
  );
  for (const m of MIGRATIONS.filter((mm) => mm.version <= upto)) {
    raw.exec("BEGIN IMMEDIATE");
    raw.exec(m.sql);
    m.after?.(raw);
    raw
      .query("INSERT INTO schema_migrations (version, name) VALUES (?, ?)")
      .run(m.version, m.name);
    raw.exec("COMMIT");
  }
  raw.close();
}

describe("link / unlink", () => {
  test("happy path: the command links two repo memories, listLinks shows both directions", async () => {
    const a = capture("alpha memory");
    const b = capture("beta memory");
    expect(await linkCommand([a, b])).toBe(0);
    expect(await linkCommand([a, b, "--type", "associated"])).toBe(0);

    const db = openStore(tmp, { readonly: true });
    try {
      const rows = linkRows(db);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ from_id: a, to_id: b, type: "see_also" });
      expect(rows[1]).toMatchObject({
        from_id: a,
        to_id: b,
        type: "associated",
      });

      const out = listLinks(db, a);
      expect(out.outbound).toHaveLength(2);
      expect(out.inbound).toHaveLength(0);
      const inb = listLinks(db, b.slice(0, 8)); // prefix accepted
      expect(inb.inbound).toHaveLength(2);
      expect(inb.outbound).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("an exact duplicate (from, to, type) is rejected; another type is not", async () => {
    const a = capture("dup alpha");
    const b = capture("dup beta");
    expect(await linkCommand([a, b])).toBe(0);
    await expectError(linkCommand([a, b]), /duplicate link/, 2);
    // A different type on the same pair is a different link, not a duplicate.
    expect(await linkCommand([a, b, "--type", "associated"])).toBe(0);
  });

  test("a self-link is rejected", async () => {
    const a = capture("self me");
    await expectError(linkCommand([a, a]), /self-link/, 2);
    await expectError(linkCommand([a, a.slice(0, 8)]), /self-link/, 2);
  });

  test("a cross-store pair is rejected, naming both ids", async () => {
    const repoId = capture("repo side");
    const homeId = capture("home side", "user");
    await expectError(linkCommand([repoId, homeId]), /cross-store/);
    try {
      await linkCommand([repoId, homeId]);
    } catch (e) {
      const msg = (e as TierkeepError).message;
      expect(msg).toContain(repoId);
      expect(msg).toContain(homeId);
    }
    const db = openStore(tmp, { readonly: true });
    try {
      expect(linkRows(db)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("addLink rejects an id that is not in the store, naming both ids", () => {
    const a = capture("core alpha");
    const db = openStore(tmp);
    try {
      expect(() => addLink(db, a, "missing-id")).toThrow(/missing-id/);
      expect(() => addLink(db, "missing-a", "missing-b")).toThrow(
        /both ids: missing-a, missing-b/,
      );
      expect(() => addLink(db, a, a)).toThrow(/self-link/);
      expect(() => addLink(db, a, a, "bogus" as never)).toThrow(
        /invalid link type/,
      );
      const { id } = addLink(db, a, capture("core beta"), "see_also", {
        harness: "test",
      });
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      const removed = removeLink(db, id.slice(0, 8));
      expect(removed.id).toBe(id);
      expect(linkRows(db)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("unlink removes a link by prefix; unknown link id is loud", async () => {
    const a = capture("unlink alpha");
    const b = capture("unlink beta");
    await linkCommand([a, b]);
    const db = openStore(tmp, { readonly: true });
    const linkId = linkRows(db)[0].id;
    db.close();

    expect(await unlinkCommand([linkId.slice(0, 8)])).toBe(0);
    const db2 = openStore(tmp, { readonly: true });
    expect(linkRows(db2)).toHaveLength(0);
    db2.close();
    await expectError(unlinkCommand(["nolink00"]), /no link/);
    await expectError(unlinkCommand([]), /usage: tierkeep unlink/, 2);
  });

  test("invalid --type is a usage error", async () => {
    const a = capture("type alpha");
    const b = capture("type beta");
    await expectError(
      linkCommand([a, b, "--type", "bogus"]),
      /invalid --type/,
      2,
    );
    await expectError(linkCommand([a]), /usage: tierkeep link/, 2);
  });
});

describe("migration 006/007 on a fresh store", () => {
  test("a fresh store migrates to the latest version with links + raw_sources + FTS", () => {
    const db = openStore(tmp);
    try {
      expect(latestSchemaVersion()).toBe(7);
      expect(schemaVersion(db)).toBe(7);
      const objs = (
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type IN ('table','trigger') ORDER BY name",
          )
          .all() as { name: string }[]
      ).map((r) => r.name);
      for (const t of [
        "links",
        "raw_sources",
        "raw_sources_fts",
        "raw_sources_fts_ai",
        "raw_sources_fts_ad",
        "raw_sources_fts_au",
        "memories_fts_ai",
        "memories_fts_ad",
        "memories_fts_au",
      ]) {
        expect(objs).toContain(t);
      }
      // links CHECK constraint enforced.
      const a = capture("check alpha");
      expect(() =>
        db
          .query(
            "INSERT INTO links (id, from_id, to_id, type, created_at) VALUES ('l1', ?, ?, 'bogus', '2026-01-01T00:00:00Z')",
          )
          .run(a, a),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("migration 006/007 on a v5 store", () => {
  test("a store built at v5 upgrades cleanly to v7; memories_fts is undisturbed", () => {
    const legacy = path.join(tmp, "legacy");
    initRoot(legacy);
    buildStoreAt(dbPath(legacy), 5);
    const seed = new Database(dbPath(legacy));
    seed
      .query(
        "INSERT INTO memories (id, kind, body, body_norm, created_at, updated_at) VALUES ('legacy-1', 'decision', 'legacy row about the ﬁnal release', 'legacy row about the final release', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    seed.close();

    const db = openStore(legacy);
    try {
      expect(schemaVersion(db)).toBe(7);
      const names = (
        db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {
          name: string;
        }[]
      ).map((r) => r.name);
      expect(names).toContain("links");
      expect(names).toContain("raw_sources");
      // memories_fts triggers survived: a fresh capture with a compatibility
      // character is findable by its folded spelling.
      const res = remember({
        cwd: legacy,
        kind: "decision",
        body: "the ﬁnal build shipped",
        requestedTier: "repo",
        origin: "cli",
      });
      expect(
        search({ cwd: legacy, query: "final" }).map((h) => h.id),
      ).toContain(res.id);
      // raw_sources triggers work, including the empty-excerpt_norm fallback
      // to the raw excerpt.
      db.query(
        "INSERT INTO raw_sources (id, path, sha256, size_bytes, excerpt, ingested_at, origin) VALUES ('r1', '/x/a.md', 'aa', 3, 'plainwords here', '2026-01-01T00:00:00Z', 'cli')",
      ).run();
      db.query(
        "INSERT INTO raw_sources (id, path, sha256, size_bytes, excerpt, excerpt_norm, ingested_at, origin) VALUES ('r2', '/x/b.md', 'bb', 3, 'ﬁnal notes', 'final notes', '2026-01-01T00:00:00Z', 'cli')",
      ).run();
      expect(
        db
          .query(
            "SELECT rowid FROM raw_sources_fts WHERE raw_sources_fts MATCH 'plainwords OR final'",
          )
          .all(),
      ).toHaveLength(2);
      // The delete trigger keeps the FTS in sync.
      db.query("DELETE FROM raw_sources WHERE id = 'r1'").run();
      expect(
        db
          .query(
            "SELECT rowid FROM raw_sources_fts WHERE raw_sources_fts MATCH 'plainwords'",
          )
          .all(),
      ).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
