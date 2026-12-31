-- Every initialized root registers itself in the home store, so `list --all`
-- can enumerate repos without walking the filesystem. Repo stores carry the
-- same table (one migration path) and simply leave it empty.
CREATE TABLE IF NOT EXISTS roots (
  path TEXT PRIMARY KEY,
  last_seen TEXT NOT NULL
);
