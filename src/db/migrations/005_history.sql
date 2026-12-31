-- Append-only record of every body a memory has ever had. Written to the home
-- store so it outlives the repo the memory was captured in; repo stores carry
-- the table too (one migration path) and leave it empty.
CREATE TABLE IF NOT EXISTS memory_history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  tier TEXT NOT NULL,
  op TEXT NOT NULL,
  body TEXT NOT NULL,
  body_norm TEXT NOT NULL,
  kind TEXT NOT NULL,
  requested_tier TEXT,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_history_by_memory ON memory_history(memory_id, seq);
