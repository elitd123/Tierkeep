import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { escapeLike } from "../db/store";
import { NotFoundError, TierkeepError } from "./errors";
import { recordHistory } from "./history";
import type { RawSourceRow } from "./ingest";
import { collectRoots, type RootRef } from "./root";
import { openRootStore, SELECT_COLUMNS, storeFileFor } from "./storeRef";
import { replaceMemoryBody, trashMemory } from "./trash";

/** Every `memories` column, exactly as SQLite returns it (the export record
 * minus tier). */
export interface MemoryRow {
  id: string;
  kind: string;
  body: string;
  review_state: string;
  origin: string;
  provenance: string;
  question_status: string | null;
  answer_ref: string | null;
  supersedes: string | null;
  requested_tier: string | null;
  sources: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  use_count: number;
}

/** Where the id lives: the holding store's cascade ref + file, and the row. */
export interface FoundMemory {
  ref: RootRef;
  storeFile: string;
  row: MemoryRow;
}

const SELECT_MEMORIES = `SELECT ${SELECT_COLUMNS} FROM memories ORDER BY id ASC`;

/** One store's worth of rows in the read cascade. */
export interface CascadeRows {
  ref: RootRef;
  storeFile: string;
  rows: MemoryRow[];
}

/**
 * Every memory in the read cascade, store by store in walk order (repo, tree
 * nearest-up, home). One implementation for `export` and `list` —
 * three copies of this walk would drift. A missing home store is a stderr
 * warn + skip, never a failure.
 */
export function readCascade(
  cwd: string,
  opts: { noHome?: boolean; readonly?: boolean } = {},
): CascadeRows[] {
  const out: CascadeRows[] = [];
  for (const ref of collectRoots(cwd, opts)) {
    const storeFile = storeFileFor(ref);
    if (!existsSync(storeFile)) {
      console.error(
        ref.tier === "user"
          ? `warn: home store not found, skipping user tier: ${storeFile}`
          : `warn: store not found, skipping ${ref.tier} tier: ${storeFile}`,
      );
      continue;
    }
    // The CLI upgrades legacy stores. Dashboard reads never migrate them.
    const db = openRootStore(ref, { readonly: opts.readonly });
    try {
      const rows = db.query(SELECT_MEMORIES).all() as MemoryRow[];
      out.push({ ref, storeFile, rows });
    } finally {
      db.close();
    }
  }
  return out;
}

/** One store's worth of raw_sources rows in the read cascade (migration 007). */
export interface CascadeRawRows {
  ref: RootRef;
  storeFile: string;
  rows: RawSourceRow[];
}

interface RawSourceDbRow {
  id: string;
  path: string;
  sha256: string;
  size_bytes: number;
  excerpt: string;
  ingested_at: string;
  origin: string;
  provenance: string;
}

function hasTable(db: Database, name: string): boolean {
  return (
    (db
      .query(
        "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(name) as { one: number } | null) !== null
  );
}

/**
 * Every raw_sources row in the read cascade, store by store in walk order —
 * the raw twin of readCascade. A store still at a pre-007 schema has no
 * raw_sources table and contributes nothing (guarded, not an error).
 */
export function readCascadeRaw(
  cwd: string,
  opts: { noHome?: boolean; readonly?: boolean } = {},
): CascadeRawRows[] {
  const out: CascadeRawRows[] = [];
  for (const ref of collectRoots(cwd, opts)) {
    const storeFile = storeFileFor(ref);
    if (!existsSync(storeFile)) {
      console.error(
        ref.tier === "user"
          ? `warn: home store not found, skipping user tier: ${storeFile}`
          : `warn: store not found, skipping ${ref.tier} tier: ${storeFile}`,
      );
      continue;
    }
    const db = openRootStore(ref, { readonly: opts.readonly });
    try {
      if (!hasTable(db, "raw_sources")) continue;
      const rows = db
        .query(
          `SELECT id, path, sha256, size_bytes, excerpt, ingested_at, origin, provenance
             FROM raw_sources ORDER BY id ASC`,
        )
        .all() as RawSourceDbRow[];
      out.push({
        ref,
        storeFile,
        rows: rows.map((r) => ({
          id: r.id,
          path: r.path,
          sha256: r.sha256,
          sizeBytes: r.size_bytes,
          excerpt: r.excerpt,
          ingestedAt: r.ingested_at,
          origin: r.origin,
          provenance: r.provenance,
        })),
      });
    } finally {
      db.close();
    }
  }
  return out;
}

/** One `links` row as the cascade read returns it (endpoints may be NULL after
 * FK ON DELETE SET NULL — that is lint check (a), not a lookup failure). */
export interface CascadeLinkRow {
  id: string;
  fromId: string | null;
  toId: string | null;
  type: string;
  createdAt: string;
  provenance: string;
}

export interface CascadeLinkRows {
  ref: RootRef;
  storeFile: string;
  links: CascadeLinkRow[];
}

/**
 * Every links row in the read cascade, store by store in walk order (migration
 * 006) — the links twin of readCascade, for the graph's stored-link edges and
 * the markdown export's [[...]] sections. Pre-006 stores contribute nothing.
 */
export function readCascadeLinks(
  cwd: string,
  opts: { noHome?: boolean; readonly?: boolean } = {},
): CascadeLinkRows[] {
  const out: CascadeLinkRows[] = [];
  for (const ref of collectRoots(cwd, opts)) {
    const storeFile = storeFileFor(ref);
    if (!existsSync(storeFile)) {
      console.error(
        ref.tier === "user"
          ? `warn: home store not found, skipping user tier: ${storeFile}`
          : `warn: store not found, skipping ${ref.tier} tier: ${storeFile}`,
      );
      continue;
    }
    const db = openRootStore(ref, { readonly: opts.readonly });
    try {
      if (!hasTable(db, "links")) continue;
      const rows = db
        .query(
          `SELECT id, from_id, to_id, type, created_at, provenance
             FROM links ORDER BY created_at ASC, id ASC`,
        )
        .all() as {
        id: string;
        from_id: string | null;
        to_id: string | null;
        type: string;
        created_at: string;
        provenance: string;
      }[];
      out.push({
        ref,
        storeFile,
        links: rows.map((r) => ({
          id: r.id,
          fromId: r.from_id,
          toId: r.to_id,
          type: r.type,
          createdAt: r.created_at,
          provenance: r.provenance,
        })),
      });
    } finally {
      db.close();
    }
  }
  return out;
}

/**
 * Read-cascade lookup for `tierkeep show`/`tierkeep forget`: each
 * store in range in walk order; the first store holding the id wins. Missing
 * home store = stderr warn + skip — the read side stays exit-0-capable for
 * the tiers that exist. Unknown id = loud TierkeepError listing
 * the stores searched. Opens are readonly; callers that mutate reopen the
 * hit RW via openRootStore.
 */
export function findMemory(
  cwd: string,
  id: string,
  opts: { noHome?: boolean } = {},
): FoundMemory {
  const searched: string[] = [];
  const prefixHits: FoundMemory[] = [];
  for (const ref of collectRoots(cwd, opts)) {
    if (ref.tier === "user" && !existsSync(storeFileFor(ref))) {
      console.error(
        `warn: home store not found, skipping user tier: ${storeFileFor(ref)}`,
      );
      continue;
    }
    const db = openRootStore(ref, { readonly: true });
    try {
      const row = db
        .query(`SELECT ${SELECT_COLUMNS} FROM memories WHERE id = ?`)
        .get(id) as MemoryRow | null;
      searched.push(`${ref.tier} ${storeFileFor(ref)}`);
      if (row) {
        return { ref, storeFile: storeFileFor(ref), row };
      }
      // Prefix lookup: `tierkeep list` shows short ids, so `show`/`forget` must
      // accept them. LIKE is only a coarse filter — startsWith decides, so a
      // stray wildcard can never widen the match.
      if (id.length >= 4) {
        const candidates = db
          .query(
            `SELECT ${SELECT_COLUMNS} FROM memories WHERE id LIKE ? ESCAPE '\\'`,
          )
          .all(`${escapeLike(id)}%`) as MemoryRow[];
        for (const c of candidates) {
          if (c.id.startsWith(id)) {
            prefixHits.push({ ref, storeFile: storeFileFor(ref), row: c });
          }
        }
      }
    } finally {
      db.close();
    }
  }
  if (prefixHits.length === 1) return prefixHits[0];
  if (prefixHits.length > 1) {
    throw new TierkeepError(
      `ambiguous id prefix '${id}' — matches ${prefixHits.length}: ${prefixHits
        .map((h) => `${h.row.id} (${h.ref.tier})`)
        .join(", ")}`,
      2,
    );
  }
  throw new NotFoundError(
    `no memory ${id} in the read cascade (searched: ${
      searched.join(", ") || "no stores in range"
    })`,
  );
}

/**
 * Rewrite one memory's body in the store that holds it. The FTS triggers
 * reindex from `body_norm`, so the folded copy is written in the same UPDATE —
 * a body edited without it would keep matching its old words. `updated_at`
 * follows from its own trigger. Used by the interactive list's editor.
 */
export function updateMemoryBody(
  cwd: string,
  id: string,
  body: string,
  opts: { noHome?: boolean } = {},
): FoundMemory {
  if (body.trim().length === 0) {
    throw new TierkeepError("body must not be empty", 2);
  }
  const found = findMemory(cwd, id, opts);
  replaceMemoryBody(found, body);
  recordHistory({
    memoryId: found.row.id,
    repo: found.ref.dir,
    tier: found.ref.tier,
    op: "update",
    body,
    kind: found.row.kind,
    requestedTier: found.row.requested_tier,
  });
  return { ...found, row: { ...found.row, body } };
}

/**
 * Delete one memory from the store that holds it. The lookup
 * walks readonly; only the holding store is reopened read-write. Shared by
 * `tierkeep forget` and the interactive list so both delete the same way.
 */
export function deleteMemory(
  cwd: string,
  id: string,
  opts: { noHome?: boolean } = {},
): FoundMemory {
  const found = findMemory(cwd, id, opts);
  const deleted = { ...found, row: trashMemory(found) };
  recordHistory({
    memoryId: deleted.row.id,
    repo: found.ref.dir,
    tier: found.ref.tier,
    op: "delete",
    body: deleted.row.body,
    kind: deleted.row.kind,
    requestedTier: deleted.row.requested_tier,
  });
  return deleted;
}
