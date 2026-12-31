-- 006_links: directed links between memories. Same-store only: each store is
-- a separate SQLite file, so a cross-store foreign key is impossible — the
-- same-store rule is enforced in code (src/core/links.ts), which rejects a
-- pair whose ids do not both resolve inside one store.
--
-- memory_history (005) deliberately does not record link ops: its kind/body
-- columns are NOT NULL and its ops are memory-body create/update/delete.
-- Endpoints are nullable on purpose (same pattern as answer_ref/supersedes in
-- 001): ON DELETE SET NULL keeps `forget` working on a linked memory, and the
-- NULL endpoint is exactly what `tierkeep lint` reports as a dangling link.
CREATE TABLE IF NOT EXISTS links (
  id TEXT PRIMARY KEY,
  from_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
  to_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
  type TEXT NOT NULL CHECK (type IN ('see_also', 'associated')) DEFAULT 'see_also',
  created_at TEXT NOT NULL,
  provenance TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS links_from_idx ON links(from_id);
CREATE INDEX IF NOT EXISTS links_to_idx ON links(to_id);
