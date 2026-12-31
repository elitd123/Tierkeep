import type { Database } from "bun:sqlite";
import { normalizeText } from "../dedupe";
import sql001 from "./001_init.sql" with { type: "text" };
import sql002 from "./002_usage_decay.sql" with { type: "text" };
import sql003 from "./003_body_norm.sql" with { type: "text" };
import sql004 from "./004_roots.sql" with { type: "text" };
import sql005 from "./005_history.sql" with { type: "text" };
import sql006 from "./006_links.sql" with { type: "text" };
import sql007 from "./007_raw_sources.sql" with { type: "text" };

export interface Migration {
  version: number;
  name: string;
  sql: string;
  /**
   * Optional JS step, run inside the migration's transaction right after
   * `sql`. Needed when a migration cannot be expressed in SQL alone — NFKD
   * normalization is not available in SQLite.
   */
  after?: (db: Database) => void;
}

/**
 * The FTS triggers, defined once. They mirror `body_norm` — the folded copy
 * the app writes — so the index and the query tokenizer normalize identically.
 */
/**
 * The indexed value: the folded copy when the app wrote one, the raw body
 * otherwise. A row with an empty body_norm must never become unsearchable —
 * that is silent data loss, and it is what a hand-written INSERT or a future
 * write path would produce.
 */
const INDEXED = "COALESCE(NULLIF(new.body_norm, ''), new.body)";
const INDEXED_OLD = "COALESCE(NULLIF(old.body_norm, ''), old.body)";

const FTS_UPDATE_TRIGGER = `
CREATE TRIGGER memories_fts_au AFTER UPDATE OF body, body_norm ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, body_norm) VALUES ('delete', old.rowid, ${INDEXED_OLD});
  INSERT INTO memories_fts(rowid, body_norm) VALUES (new.rowid, ${INDEXED});
END;
`;

const FTS_TRIGGERS = `
CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, body_norm) VALUES (new.rowid, ${INDEXED});
END;
CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, body_norm) VALUES ('delete', old.rowid, ${INDEXED_OLD});
END;
${FTS_UPDATE_TRIGGER}
`;

/** Repair the compatible schema-7 trigger without reindexing timestamp updates. */
export function ensureMemoryFtsUpdateTrigger(db: Database): void {
  const current = () =>
    db
      .query(
        "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'memories_fts_au'",
      )
      .get() as { sql: string } | null;
  const unsafe = /AFTER\s+UPDATE\s+ON\s+memories\b/i;
  if (!unsafe.test(current()?.sql ?? "")) return;
  db.transaction(() => {
    if (!unsafe.test(current()?.sql ?? "")) return;
    db.exec("DROP TRIGGER memories_fts_au");
    db.exec(FTS_UPDATE_TRIGGER);
  }).immediate();
}

const UPDATED_AT_TRIGGER = `
CREATE TRIGGER memories_updated_at_au AFTER UPDATE ON memories BEGIN
  UPDATE memories SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = new.id;
END;
`;

/**
 * The raw_sources FTS triggers, defined once, mirroring FTS_TRIGGERS above:
 * they index the folded `excerpt_norm` the app writes, falling back to the raw
 * excerpt when that column is empty so a hand-written row stays findable.
 * They touch only raw_sources — the memories_fts triggers are never disturbed.
 */
const RAW_INDEXED = "COALESCE(NULLIF(new.excerpt_norm, ''), new.excerpt)";
const RAW_INDEXED_OLD = "COALESCE(NULLIF(old.excerpt_norm, ''), old.excerpt)";

const RAW_FTS_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS raw_sources_fts_ai AFTER INSERT ON raw_sources BEGIN
  INSERT INTO raw_sources_fts(rowid, excerpt_norm) VALUES (new.rowid, ${RAW_INDEXED});
END;
CREATE TRIGGER IF NOT EXISTS raw_sources_fts_ad AFTER DELETE ON raw_sources BEGIN
  INSERT INTO raw_sources_fts(raw_sources_fts, rowid, excerpt_norm) VALUES ('delete', old.rowid, ${RAW_INDEXED_OLD});
END;
CREATE TRIGGER IF NOT EXISTS raw_sources_fts_au AFTER UPDATE ON raw_sources BEGIN
  INSERT INTO raw_sources_fts(raw_sources_fts, rowid, excerpt_norm) VALUES ('delete', old.rowid, ${RAW_INDEXED_OLD});
  INSERT INTO raw_sources_fts(rowid, excerpt_norm) VALUES (new.rowid, ${RAW_INDEXED});
END;
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "001_init", sql: sql001 },
  { version: 2, name: "002_usage_decay", sql: sql002 },
  {
    version: 3,
    name: "003_body_norm",
    sql: sql003,
    after: (db) => {
      // The backfill rewrites every row; the updated_at trigger would stamp
      // all of them with the migration time and destroy real edit history.
      db.exec("DROP TRIGGER IF EXISTS memories_updated_at_au");
      const rows = db.query("SELECT id, body FROM memories").all() as {
        id: string;
        body: string;
      }[];
      const update = db.query("UPDATE memories SET body_norm = ? WHERE id = ?");
      for (const r of rows) update.run(normalizeText(r.body), r.id);
      // Rows whose body folded to nothing keep an empty body_norm and are
      // indexed from the raw body by the triggers above.
      // Rebuild reads the content table directly: authoritative, and immune to
      // the half-written state the backfill leaves mid-transaction.
      db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
      db.exec(UPDATED_AT_TRIGGER);
      db.exec(FTS_TRIGGERS);
    },
  },
  { version: 4, name: "004_roots", sql: sql004 },
  { version: 5, name: "005_history", sql: sql005 },
  { version: 6, name: "006_links", sql: sql006 },
  {
    version: 7,
    name: "007_raw_sources",
    sql: sql007,
    after: (db) => {
      // Same shape as 003's after hook: NFKD backfill in JS, then an
      // authoritative FTS rebuild reading the content table directly, then
      // the triggers. raw_sources has no updated_at trigger to protect.
      const rows = db.query("SELECT id, excerpt FROM raw_sources").all() as {
        id: string;
        excerpt: string;
      }[];
      const update = db.query(
        "UPDATE raw_sources SET excerpt_norm = ? WHERE id = ?",
      );
      for (const r of rows) update.run(normalizeText(r.excerpt), r.id);
      // Rows whose excerpt folded to nothing keep an empty excerpt_norm and
      // are indexed from the raw excerpt by the triggers above.
      db.exec("INSERT INTO raw_sources_fts(raw_sources_fts) VALUES('rebuild')");
      db.exec(RAW_FTS_TRIGGERS);
    },
  },
];
