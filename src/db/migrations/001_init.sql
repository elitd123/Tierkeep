-- 001_init: v0.1 core schema. Root metadata + the memories matrix (kinds,
-- capture echo, provenance) with its FTS5 index. Ingest-era tables
-- (nodes/files/chunks/ingest_runs) were cut from v0.1 along with file
-- ingest; v0.2 evidence-grounding re-adds its own
-- migration. Migrations are versioned in schema_migrations and applied
-- transactionally by store.ts.

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('decision', 'question', 'interest', 'fact', 'solution', 'preference')),
  body TEXT NOT NULL,
  review_state TEXT NOT NULL DEFAULT 'candidate' CHECK (review_state IN ('candidate', 'approved', 'rejected')),
  origin TEXT NOT NULL DEFAULT 'cli' CHECK (origin IN ('cli', 'mcp', 'hook')),
  provenance TEXT NOT NULL DEFAULT '{}',      -- JSON: harness, session, source
  question_status TEXT CHECK (question_status IS NULL OR question_status IN ('open', 'answered')),
  answer_ref TEXT REFERENCES memories(id) ON DELETE SET NULL,  -- id of the answering memory (kind='question')
  supersedes TEXT REFERENCES memories(id) ON DELETE SET NULL,
  requested_tier TEXT CHECK (requested_tier IS NULL OR requested_tier IN ('repo', 'tree', 'user')),
                                              -- scope the agent asked for at capture;
                                              -- NULL = CLI default, not a placement decision
  sources TEXT NOT NULL DEFAULT '[]',        -- JSON array of source references
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS memories_kind_idx ON memories(kind, review_state);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  body,
  content='memories',
  content_rowid='rowid'
);
CREATE TRIGGER IF NOT EXISTS memories_fts_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, body) VALUES (new.rowid, new.body);
END;
CREATE TRIGGER IF NOT EXISTS memories_fts_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
END;
CREATE TRIGGER IF NOT EXISTS memories_fts_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  INSERT INTO memories_fts(rowid, body) VALUES (new.rowid, new.body);
END;

-- Row changes (usage bumps, review-state transitions) refresh updated_at,
-- otherwise it stalls at insert time. Recursive triggers are off by default,
-- so this inner UPDATE does not re-fire itself.
CREATE TRIGGER IF NOT EXISTS memories_updated_at_au AFTER UPDATE ON memories BEGIN
  UPDATE memories SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = new.id;
END;
