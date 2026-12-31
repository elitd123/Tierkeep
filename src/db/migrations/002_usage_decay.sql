-- 002_usage_decay: read-side junk control for unsupervised capture.
-- rank = bm25_norm * 0.5^(days_since_last_use / halfLifeDays), computed at query time.
-- Rows are never deleted by decay; last_used_at bumps when a memory hits top-K results.
ALTER TABLE memories ADD COLUMN last_used_at TEXT;
ALTER TABLE memories ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0;
