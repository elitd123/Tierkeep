import type { Database } from "bun:sqlite";
import { Database as Sqlite } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { normalizeText } from "../db/dedupe";
import {
  assertSupportedSchema,
  escapeLike,
  HOME_DB_FILE,
  homeDbPath,
} from "../db/store";
import { DB_FILE } from "./config";
import { TierkeepError } from "./errors";
import { resolveHome } from "./home";
import type { FoundMemory, MemoryRow } from "./lookup";
import { prepareDatabase } from "./privateFiles";
import type { RootRef } from "./root";
import { openRootStore, SELECT_COLUMNS, storeFileFor } from "./storeRef";

/**
 * The trash: a separate SQLite file beside each live store, holding deleted
 * memories and the bodies that edits replaced.
 *
 * Separate file on purpose. Agents reach memory through the read paths, and
 * every one of those opens `tierkeep.sqlite`. A file nobody opens is a stronger
 * guarantee than a `deleted_at IS NULL` filter somebody can forget — and it
 * means `search` can never surface a deleted memory by accident.
 *
 * Nothing here is exposed over MCP. `restore` and `purge` are human commands.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS trash (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  tier TEXT NOT NULL,
  reason TEXT NOT NULL,
  body TEXT NOT NULL,
  body_norm TEXT NOT NULL,
  kind TEXT NOT NULL,
  origin TEXT NOT NULL,
  provenance TEXT NOT NULL,
  sources TEXT NOT NULL,
  requested_tier TEXT,
  review_state TEXT NOT NULL,
  question_status TEXT,
  answer_ref TEXT,
  supersedes TEXT,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT NOT NULL
);
-- raw_trash: the raw_sources twin. A full raw_sources row copy + reason +
-- deleted_at. Same structural guarantee: no read path opens trash.sqlite,
-- so a deleted raw source cannot surface anywhere by accident.
CREATE TABLE IF NOT EXISTS raw_trash (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  excerpt TEXT NOT NULL,
  excerpt_norm TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  origin TEXT NOT NULL,
  provenance TEXT NOT NULL,
  reason TEXT NOT NULL,
  deleted_at TEXT NOT NULL
);
`;

/** `trash.sqlite` sits beside the store it belongs to. */
export function trashPath(storeFile: string): string {
  return path.join(path.dirname(storeFile), "trash.sqlite");
}

function assertUnsharedTrash(storeFile: string): void {
  const otherStore = path.join(
    path.dirname(storeFile),
    path.basename(storeFile) === HOME_DB_FILE ? DB_FILE : HOME_DB_FILE,
  );
  if (existsSync(otherStore)) {
    throw new TierkeepError(
      `ambiguous trash ownership at ${trashPath(storeFile)} — configure a home separate from the repo store`,
      2,
    );
  }
}

function openTrash(
  storeFile: string,
  opts: { create?: boolean } = {},
): Database {
  const file = trashPath(storeFile);
  prepareDatabase(file, opts.create ?? false);
  if (!opts.create && !existsSync(file)) {
    throw new TierkeepError(`no trash at ${file}`);
  }
  const db = new Sqlite(file, {
    create: false,
    readwrite: true,
  });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(SCHEMA);
    // Upgrade existing undo files atomically. Legacy snapshots have no
    // question metadata or usage information, so use the live schema defaults.
    const needsMetadata = () =>
      !db
        .query(
          "SELECT 1 FROM pragma_table_info('trash') WHERE name='use_count'",
        )
        .get();
    if (needsMetadata())
      db.transaction(() => {
        if (!needsMetadata()) return;
        db.exec(`ALTER TABLE trash ADD COLUMN question_status TEXT;
        ALTER TABLE trash ADD COLUMN answer_ref TEXT;
        ALTER TABLE trash ADD COLUMN supersedes TEXT;
        ALTER TABLE trash ADD COLUMN last_used_at TEXT;
        ALTER TABLE trash ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0;`);
      }).immediate();
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

export type TrashReason = "deleted" | "replaced";

/**
 * Resolve an id prefix inside one trash table. The id people copy off `list`
 * is the short one, and after a delete the live row is gone, so the prefix
 * can only be resolved here. `table`/`noun` are internal constants, never
 * user input.
 */
function resolveTrashId(
  db: Database,
  idOrPrefix: string,
  table = "trash",
  noun = "trashed memories",
): string | null {
  const candidates = (
    db
      .query(`SELECT id FROM ${table} WHERE id LIKE ? ESCAPE '\\'`)
      .all(`${escapeLike(idOrPrefix)}%`) as { id: string }[]
  )
    .map((r) => r.id)
    .filter((id) => id.startsWith(idOrPrefix));
  if (candidates.length > 1) {
    throw new TierkeepError(
      `ambiguous id prefix '${idOrPrefix}' — matches ${candidates.length} ${noun}`,
      2,
    );
  }
  return candidates[0] ?? null;
}

export interface TrashRow {
  id: string;
  repo: string;
  tier: string;
  reason: TrashReason;
  body: string;
  kind: string;
  requestedTier: string | null;
  deletedAt: string;
}

/**
 * Lock trash before live, consistent with purge. A rejected statement rolls
 * back both writes. SQLite WAL cannot guarantee a cross-file commit if the
 * computer loses power.
 */
function withTrashAndLive<T>(
  ref: RootRef,
  create: boolean,
  work: (db: Database) => T,
): T {
  const file = storeFileFor(ref);
  assertUnsharedTrash(file);
  // Run schema checks, migrations and trigger repair before attaching.
  openRootStore(ref).close();
  const db = openTrash(file, { create });
  try {
    db.query("ATTACH DATABASE ? AS live").run(file);
    db.exec("PRAGMA foreign_keys=ON");
    return db.transaction(() => work(db)).immediate();
  } finally {
    db.close();
  }
}

/** Read the undo snapshot under the same lock as the edit or deletion. */
function snapshotMemory(
  db: Database,
  found: FoundMemory,
  reason: TrashReason,
): void {
  const row = db
    .query(
      `INSERT OR REPLACE INTO main.trash
       (repo, tier, reason, deleted_at, body_norm, ${SELECT_COLUMNS})
     SELECT ?, ?, ?, ?, body_norm, ${SELECT_COLUMNS} FROM live.memories
     WHERE id=? RETURNING id`,
    )
    .get(
      found.ref.dir,
      found.ref.tier,
      reason,
      new Date().toISOString(),
      found.row.id,
    );
  if (!row)
    throw new TierkeepError(
      `memory ${found.row.id} vanished from the ${found.ref.tier} store`,
    );
}

export function replaceMemoryBody(found: FoundMemory, body: string): void {
  withTrashAndLive(found.ref, true, (db) => {
    snapshotMemory(db, found, "replaced");
    const updated = db
      .query(
        "UPDATE live.memories SET body = ?, body_norm = ? WHERE id = ? RETURNING id",
      )
      .get(body, normalizeText(body), found.row.id);
    if (!updated)
      throw new TierkeepError(`edit was not applied to memory ${found.row.id}`);
  });
}

export function trashMemory(found: FoundMemory): MemoryRow {
  return withTrashAndLive(found.ref, true, (db) => {
    snapshotMemory(db, found, "deleted");
    const row = db
      .query(`DELETE FROM live.memories WHERE id=? RETURNING ${SELECT_COLUMNS}`)
      .get(found.row.id) as MemoryRow | null;
    if (!row)
      throw new TierkeepError(
        `delete was not applied to memory ${found.row.id}`,
      );
    return row;
  });
}

export interface RawTrashRow {
  id: string;
  tier: string;
  path: string;
  sha256: string;
  sizeBytes: number;
  excerpt: string;
  ingestedAt: string;
  origin: string;
  provenance: string;
  reason: TrashReason;
  deletedAt: string;
}

export function trashRawSource(ref: RootRef, id: string): void {
  withTrashAndLive(ref, true, (db) => {
    const snapshot = db
      .query(
        `INSERT OR REPLACE INTO main.raw_trash
        (id,path,sha256,size_bytes,excerpt,excerpt_norm,ingested_at,origin,provenance,reason,deleted_at)
       SELECT id,path,sha256,size_bytes,excerpt,excerpt_norm,ingested_at,origin,provenance,'deleted',?
       FROM live.raw_sources WHERE id=? RETURNING id`,
      )
      .get(new Date().toISOString(), id);
    if (
      !snapshot ||
      !db.query("DELETE FROM live.raw_sources WHERE id=? RETURNING id").get(id)
    ) {
      throw new TierkeepError(`delete was not applied to raw source ${id}`);
    }
  });
}

/** Every trashed raw source across the cascade's stores, newest first. */
export function readRawTrash(refs: RootRef[]): RawTrashRow[] {
  const out: RawTrashRow[] = [];
  for (const ref of refs) {
    const storeFile = storeFileFor(ref);
    if (!existsSync(trashPath(storeFile))) continue;
    const db = openTrash(storeFile);
    try {
      const rows = db
        .query(
          `SELECT id, path, sha256, size_bytes, excerpt, ingested_at, origin, provenance, reason, deleted_at
             FROM raw_trash ORDER BY deleted_at DESC`,
        )
        .all() as {
        id: string;
        path: string;
        sha256: string;
        size_bytes: number;
        excerpt: string;
        ingested_at: string;
        origin: string;
        provenance: string;
        reason: TrashReason;
        deleted_at: string;
      }[];
      for (const r of rows) {
        out.push({
          id: r.id,
          tier: ref.tier,
          path: r.path,
          sha256: r.sha256,
          sizeBytes: r.size_bytes,
          excerpt: r.excerpt,
          ingestedAt: r.ingested_at,
          origin: r.origin,
          provenance: r.provenance,
          reason: r.reason,
          deletedAt: r.deleted_at,
        });
      }
    } finally {
      db.close();
    }
  }
  return out.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

/** Every trashed row across the cascade's stores, newest first. */
export function readTrash(refs: RootRef[]): TrashRow[] {
  const out: TrashRow[] = [];
  for (const ref of refs) {
    const storeFile = storeFileFor(ref);
    if (!existsSync(trashPath(storeFile))) continue;
    const db = openTrash(storeFile);
    try {
      const rows = db
        .query(
          `SELECT id, repo, tier, reason, body, kind, requested_tier, deleted_at
             FROM trash ORDER BY deleted_at DESC`,
        )
        .all() as {
        id: string;
        repo: string;
        tier: string;
        reason: TrashReason;
        body: string;
        kind: string;
        requested_tier: string | null;
        deleted_at: string;
      }[];
      for (const r of rows) {
        out.push({
          id: r.id,
          repo: r.repo,
          tier: r.tier,
          reason: r.reason,
          body: r.body,
          kind: r.kind,
          requestedTier: r.requested_tier,
          deletedAt: r.deleted_at,
        });
      }
    } finally {
      db.close();
    }
  }
  return out.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

/** Restore all saved fields on deletion. Undoing an edit only changes the
 * body, preserving any new links, review decisions and usage since the edit. */
export function restoreFromTrash(ref: RootRef, id: string): MemoryRow {
  return withTrashAndLive(ref, false, (db) => {
    const fullId = resolveTrashId(db, id);
    if (!fullId)
      throw new TierkeepError(
        `no memory ${id} in the trash at ${storeFileFor(ref)}`,
      );
    const result = db
      .query(
        `INSERT INTO live.memories
        (id,kind,body,body_norm,review_state,origin,provenance,sources,requested_tier,
          created_at,updated_at,question_status,answer_ref,supersedes,last_used_at,use_count)
       SELECT t.id,t.kind,t.body,t.body_norm,t.review_state,t.origin,t.provenance,t.sources,t.requested_tier,
          t.created_at,t.updated_at,t.question_status,
          (SELECT id FROM live.memories WHERE id=t.answer_ref),
          (SELECT id FROM live.memories WHERE id=t.supersedes),
          t.last_used_at,t.use_count
       FROM main.trash t WHERE t.id=?
       ON CONFLICT(id) DO UPDATE SET body=excluded.body, body_norm=excluded.body_norm
         WHERE (SELECT reason FROM main.trash WHERE id=excluded.id)='replaced'
       RETURNING id`,
      )
      .get(fullId);
    if (!result)
      throw new TierkeepError("cannot restore over an existing memory");
    if (!db.query("DELETE FROM main.trash WHERE id=? RETURNING id").get(fullId))
      throw new TierkeepError("cannot remove restored trash entry");
    return db
      .query(`SELECT ${SELECT_COLUMNS} FROM live.memories WHERE id=?`)
      .get(fullId) as MemoryRow;
  });
}

export function restoreRawFromTrash(ref: RootRef, id: string): RawTrashRow {
  return withTrashAndLive(ref, false, (db) => {
    const fullId = resolveTrashId(db, id, "raw_trash", "trashed raw sources");
    if (!fullId)
      throw new TierkeepError(
        `no raw source ${id} in the trash at ${storeFileFor(ref)}`,
      );
    const restored = db
      .query(
        `INSERT INTO live.raw_sources (id,path,sha256,size_bytes,excerpt,excerpt_norm,ingested_at,origin,provenance)
      SELECT id,path,sha256,size_bytes,excerpt,excerpt_norm,ingested_at,origin,provenance
      FROM main.raw_trash WHERE id=? RETURNING id`,
      )
      .get(fullId);
    if (!restored) throw new TierkeepError("could not restore raw source");
    const row = db
      .query(`DELETE FROM main.raw_trash WHERE id=? RETURNING id,path,sha256,size_bytes AS sizeBytes,
        excerpt,ingested_at AS ingestedAt,origin,provenance,reason,deleted_at AS deletedAt`)
      .get(fullId) as Omit<RawTrashRow, "tier"> | null;
    if (!row) throw new TierkeepError("cannot remove restored raw trash entry");
    return { ...row, tier: ref.tier };
  });
}

// Attached WAL databases can commit independently on a crash. Commit history
// durably first, while the trash transaction still holds the row for retry.
function purgeHistory(fullId: string): void {
  const home = resolveHome();
  if (!home) return;
  const file = homeDbPath(home);
  if (!statSync(file, { throwIfNoEntry: false })) return;
  prepareDatabase(file, false);
  const db = new Sqlite(file, { readwrite: true, create: false });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    assertSupportedSchema(db, file);
    db.exec("PRAGMA synchronous=FULL");
    if (
      db
        .query(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_history'",
        )
        .get()
    ) {
      db.query("DELETE FROM memory_history WHERE memory_id = ?").run(fullId);
    }
  } finally {
    db.close();
  }
}

/** Resolve across both trash tables before modifying either one. */
export function findTrashed(
  refs: RootRef[],
  id: string,
): {
  ref: RootRef;
  storeFile: string;
  fullId: string;
  table: "trash" | "raw_trash";
} | null {
  if (!id.trim()) throw new TierkeepError("memory id must not be empty", 2);
  let match:
    | {
        ref: RootRef;
        storeFile: string;
        fullId: string;
        table: "trash" | "raw_trash";
      }
    | undefined;
  for (const ref of refs) {
    const storeFile = storeFileFor(ref);
    if (!existsSync(trashPath(storeFile))) continue;
    const db = openTrash(storeFile);
    try {
      const candidates = [
        { fullId: resolveTrashId(db, id), table: "trash" as const },
        {
          fullId: resolveTrashId(db, id, "raw_trash", "trashed raw sources"),
          table: "raw_trash" as const,
        },
      ];
      for (const candidate of candidates) {
        if (!candidate.fullId) continue;
        assertUnsharedTrash(storeFile);
        if (
          match &&
          (trashPath(match.storeFile) !== trashPath(storeFile) ||
            match.table !== candidate.table ||
            match.fullId !== candidate.fullId)
        ) {
          throw new TierkeepError(
            `ambiguous id prefix '${id}' — matches more than one trash entry`,
            2,
          );
        }
        match = {
          ref,
          storeFile,
          fullId: candidate.fullId,
          table: candidate.table,
        };
      }
    } finally {
      db.close();
    }
  }
  return match ?? null;
}

/** Remove the matching trash entry and saved versions, never the live row. */
export function purgeFromTrash(refs: RootRef[], id: string): number {
  const match = findTrashed(refs, id);
  if (!match) return 0;
  const { storeFile, fullId, table } = match;
  const db = openTrash(storeFile);
  try {
    if (table === "raw_trash") {
      return db.query("DELETE FROM raw_trash WHERE id = ?").run(fullId).changes;
    }
    // Roll back the trash delete if deleting the saved versions fails.
    return db
      .transaction(() => {
        const { changes } = db
          .query("DELETE FROM trash WHERE id = ?")
          .run(fullId);
        if (changes === 0) return 0;
        purgeHistory(fullId);
        return 1;
      })
      .immediate();
  } finally {
    db.close();
  }
}
