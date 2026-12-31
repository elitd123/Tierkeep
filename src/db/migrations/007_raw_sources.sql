-- 007_raw_sources: ingested raw files (the v0.2 evidence-grounding write path).
-- One row per ingested file: the REALPATH (never the user-supplied path), the
-- sha256 of the full content, and a capped excerpt. `excerpt_norm` mirrors the
-- 003 body_norm pattern: the app writes the NFKD-folded copy and the FTS5 index
-- below reads it, so the index and the query tokenizer fold identically
-- (unicode61 alone does not apply compatibility decomposition). The backfill,
-- the FTS rebuild and the triggers live in the migration's `after` hook
-- (migrations/index.ts) for the same reason as 003: NFKD needs JS, and the
-- triggers must not exist while the backfill runs. The memories_fts triggers
-- are not touched here.
CREATE TABLE IF NOT EXISTS raw_sources (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  excerpt TEXT NOT NULL,
  excerpt_norm TEXT NOT NULL DEFAULT '',
  ingested_at TEXT NOT NULL,
  origin TEXT NOT NULL,
  provenance TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS raw_sources_path_idx ON raw_sources(path);
CREATE INDEX IF NOT EXISTS raw_sources_sha256_idx ON raw_sources(sha256);

CREATE VIRTUAL TABLE IF NOT EXISTS raw_sources_fts USING fts5(
  excerpt_norm,
  content='raw_sources',
  content_rowid='rowid'
);
