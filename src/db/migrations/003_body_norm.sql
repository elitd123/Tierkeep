-- 003_body_norm: index the NFKD-folded body, not the raw one.
--
-- Migration 001 indexed `memories.body` with FTS5's default unicode61
-- tokenizer. unicode61 folds case and diacritics but does NOT apply
-- compatibility decomposition, while the query builder NFKD-folds everything
-- so a body containing a compatibility character — the "ﬁ" ligature,
-- "①", "㎏", full-width forms — was captured but unreachable: the query
-- tokenized to "fi" and the index held "ﬁ". The two sides must normalize
-- identically, and SQLite cannot NFKD, so the app writes the folded text into
-- `body_norm` and the index reads that.
--
-- The backfill and the trigger creation live in the migration's `after` hook
-- (migrations/index.ts) because both need JS: NFKD for the backfill, and the
-- triggers must not exist while the backfill runs — otherwise every backfilled
-- row fires an FTS delete/insert pair against an index that is about to be
-- rebuilt anyway.

ALTER TABLE memories ADD COLUMN body_norm TEXT NOT NULL DEFAULT '';

DROP TRIGGER IF EXISTS memories_fts_ai;
DROP TRIGGER IF EXISTS memories_fts_ad;
DROP TRIGGER IF EXISTS memories_fts_au;
DROP TABLE IF EXISTS memories_fts;

CREATE VIRTUAL TABLE memories_fts USING fts5(
  body_norm,
  content='memories',
  content_rowid='rowid'
);
