import { Database } from "bun:sqlite";
import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { DB_FILE, tierkeepDir } from "../core/config";
import { TierkeepError } from "../core/errors";
import { prepareDatabase } from "../core/privateFiles";
import { ensureMemoryFtsUpdateTrigger, MIGRATIONS } from "./migrations";

export function dbPath(rootDir: string): string {
  return path.join(tierkeepDir(rootDir), DB_FILE);
}

/** The home store lives directly in the install home. */
export const HOME_DB_FILE = "home.sqlite";

export function homeDbPath(homeDir: string): string {
  return path.join(homeDir, HOME_DB_FILE);
}

export interface StoreOptions {
  readonly?: boolean;
  /**
   * Allow a read-write open to create the file. Default false: a write to a
   * deleted store must fail loud, never silently recreate an empty store and
   * report success while the old memories are gone. Only `init` and the home
   * bootstrap create stores.
   */
  create?: boolean;
}

export function assertSupportedSchema(db: Database, dbFile: string): void {
  const hasMigrations = db
    .query(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get();
  if (!hasMigrations) return;
  const version = schemaVersion(db);
  const supported = latestSchemaVersion();
  if (version > supported) {
    throw new TierkeepError(
      `store schema ${version} is newer than supported schema ${supported}: ${dbFile}`,
    );
  }
}

/**
 * Open a SQLite store at an explicit path. WAL + foreign keys + bounded busy
 * timeout. Read-write opens apply pending migrations transactionally;
 * read-only opens never migrate and set query_only.
 */
export function openStoreAt(dbFile: string, opts: StoreOptions = {}): Database {
  prepareDatabase(dbFile, Boolean(opts.create && !opts.readonly));
  // A missing store is a clean program error naming the file, never a raw
  // SQLite CANTOPEN leak — and a write must never conjure one back.
  if (!existsSync(dbFile) && !(opts.create && !opts.readonly)) {
    throw new TierkeepError(
      `store missing: ${dbFile} (run: tierkeep init — it creates + migrates the store)`,
    );
  }
  const db = opts.readonly
    ? new Database(dbFile, { readonly: true })
    : new Database(dbFile, { readwrite: true, create: false });
  try {
    // Reject newer stores before enabling WAL or running any migrations.
    db.exec("PRAGMA busy_timeout=5000");
    assertSupportedSchema(db, dbFile);
    if (opts.readonly) {
      db.exec("PRAGMA query_only=1");
    } else {
      // busy_timeout BEFORE journal_mode: the WAL switch itself can contend
      // with another writer, and an unset timeout fails that switch instantly.
      db.exec("PRAGMA journal_mode=WAL");
      // WAL + NORMAL: fsync per checkpoint, not per commit — the usual durability
      // trade for a local memory store that writes on every read (usage bumps).
      db.exec("PRAGMA synchronous=NORMAL");
      db.exec("PRAGMA foreign_keys=ON");
      runMigrations(db, dbFile);
      ensureMemoryFtsUpdateTrigger(db);
    }
  } catch (e) {
    // A failed pragma or migration must not leak the handle: a long-lived MCP
    // process would accumulate them one failed open at a time.
    db.close();
    throw e;
  }
  return db;
}

/** Open the root's store (`.tierkeep/tierkeep.sqlite`). */
export function openStore(rootDir: string, opts: StoreOptions = {}): Database {
  if (
    lstatSync(tierkeepDir(rootDir), { throwIfNoEntry: false })?.isSymbolicLink()
  ) {
    throw new TierkeepError("refusing a linked .tierkeep directory");
  }
  return openStoreAt(dbPath(rootDir), opts);
}

/** Open the install home's store (`homeDir/home.sqlite`). */
export function openHomeStore(
  homeDir: string,
  opts: StoreOptions = {},
): Database {
  return openStoreAt(homeDbPath(homeDir), opts);
}

export function runMigrations(db: Database, dbFile = "store"): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
  );
  assertSupportedSchema(db, dbFile);
  // Opening a current store is a read. Only a genuinely pending migration
  // needs the write lock, followed by a second check under that lock.
  const existing = new Set(
    (
      db.query("SELECT version FROM schema_migrations").all() as {
        version: number;
      }[]
    ).map((row) => row.version),
  );
  for (const m of MIGRATIONS) {
    if (existing.has(m.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      assertSupportedSchema(db, dbFile);
      const applied = db
        .query("SELECT 1 FROM schema_migrations WHERE version = ?")
        .get(m.version);
      if (applied) {
        db.exec("COMMIT");
        continue;
      }
      db.exec(m.sql);
      m.after?.(db);
      db.query(
        "INSERT INTO schema_migrations (version, name) VALUES (?, ?)",
      ).run(m.version, m.name);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
}

export function schemaVersion(db: Database): number {
  const row = db
    .query("SELECT MAX(version) AS v FROM schema_migrations")
    .get() as { v: number | null };
  return row.v ?? 0;
}

/** Newest version in MIGRATIONS — correct even if versions are not contiguous. */
export function latestSchemaVersion(): number {
  return Math.max(...MIGRATIONS.map((m) => m.version));
}

/** One day in milliseconds — decay and the usage rate limit both count days. */
export const MS_PER_DAY = 86_400_000;

/**
 * Escape LIKE wildcards for a bound `? ESCAPE '\\'` parameter, so an id
 * prefix can never widen its own match. The single definition — the three
 * prefix lookups (memories, trash, history) all use it with a startsWith
 * re-check on top.
 */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Best-effort usage bump for search hits: `last_used_at` + one
 * `use_count`, one atomic batch per store, in a transaction. Failure
 * (concurrent writer holding the WAL, read-only handle) skips the bump and
 * returns false — the caller's rankings age slightly; the read itself must
 * never fail on this.
 */
export interface BumpUsageOptions {
  /** Retrieval time. Injected so tests can freeze the clock. */
  now: Date;
  /** Global decay half-life in days — one bump is allowed per half-life. */
  halfLife: number;
}

/**
 * Bump only when `last_used_at IS NULL OR last_used_at < t - halfLife`.
 * The gate is what stops the ranking from locking in: without it,
 * bump-on-retrieval plus decay-from-`last_used_at` is rich-get-richer — a
 * retrieved memory never decays, so top-K reinforces itself and nothing new
 * can enter. With it, `use_count` counts half-life periods in which the
 * memory hit the served result set.
 */
export function bumpUsage(
  db: Database,
  ids: string[],
  opts: BumpUsageOptions,
): boolean {
  if (ids.length === 0) return true;
  try {
    // Inside the try: a half-life large enough to push the cutoff past the
    // representable Date range throws here, and a read must never fail over
    // an optional usage bump.
    const now = opts.now.toISOString();
    const cutoff = new Date(
      opts.now.getTime() - opts.halfLife * MS_PER_DAY,
    ).toISOString();
    const bump = db.transaction((t_ids: string[]) => {
      const stmt = db.query(
        "UPDATE memories SET last_used_at = ?, use_count = use_count + 1 WHERE id = ? AND (last_used_at IS NULL OR julianday(last_used_at) < julianday(?))",
      );
      for (const id of t_ids) stmt.run(now, id, cutoff);
    });
    bump(ids);
    return true;
  } catch {
    return false;
  }
}
