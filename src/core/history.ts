import { existsSync } from "node:fs";
import { normalizeText } from "../db/dedupe";
import { escapeLike, homeDbPath, openHomeStore } from "../db/store";
import { TierkeepError } from "./errors";
import { resolveHome } from "./home";

/**
 * Version control for memory bodies. Every capture, edit and delete appends a
 * row to `memory_history` in the home store, so the history outlives the repo
 * the memory lived in. Nothing here is exposed over MCP: agents see the current
 * body, never the versions, and never the trash.
 */

export type HistoryOp = "create" | "update" | "delete";

export interface HistoryEntry {
  seq: number;
  memoryId: string;
  repo: string;
  tier: string;
  op: HistoryOp;
  body: string;
  kind: string;
  requestedTier: string | null;
  recordedAt: string;
}

export interface RecordInput {
  memoryId: string;
  repo: string;
  tier: string;
  op: HistoryOp;
  body: string;
  kind: string;
  requestedTier?: string | null;
}

/**
 * Append one version. Best effort: a dev runtime without a home store, or a
 * home that cannot be written, must never fail the capture or the edit that
 * triggered it — history is a safety net, not a dependency.
 */
export function recordHistory(entry: RecordInput): void {
  const home = resolveHome();
  if (!home) return;
  try {
    const db = openHomeStore(home, { create: true });
    try {
      db.query(
        `INSERT INTO memory_history
           (memory_id, repo, tier, op, body, body_norm, kind, requested_tier, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.memoryId,
        entry.repo,
        entry.tier,
        entry.op,
        entry.body,
        normalizeText(entry.body),
        entry.kind,
        entry.requestedTier ?? null,
        new Date().toISOString(),
      );
    } finally {
      db.close();
    }
  } catch {
    // Never let bookkeeping break the write it is recording.
  }
}

/**
 * Every version of one memory, oldest first. Accepts an id prefix, because the
 * id people copy is the short one from `list` — and after a delete the live row
 * is gone, so the prefix has to resolve against the history itself.
 */
export function readHistory(idOrPrefix: string): HistoryEntry[] {
  const home = resolveHome();
  if (!home || !existsSync(homeDbPath(home))) return [];
  const db = openHomeStore(home, { readonly: true });
  try {
    const ids = (
      db
        .query(
          "SELECT DISTINCT memory_id FROM memory_history WHERE memory_id LIKE ? ESCAPE '\\'",
        )
        .all(`${escapeLike(idOrPrefix)}%`) as { memory_id: string }[]
    ).map((r) => r.memory_id);
    if (ids.length === 0) return [];
    if (ids.length > 1) {
      throw new TierkeepError(
        `ambiguous id prefix '${idOrPrefix}' — matches ${ids.length} memories`,
        2,
      );
    }
    const memoryId = ids[0];
    const rows = db
      .query(
        `SELECT seq, memory_id, repo, tier, op, body, kind, requested_tier, recorded_at
           FROM memory_history WHERE memory_id = ? ORDER BY seq ASC`,
      )
      .all(memoryId) as {
      seq: number;
      memory_id: string;
      repo: string;
      tier: string;
      op: HistoryOp;
      body: string;
      kind: string;
      requested_tier: string | null;
      recorded_at: string;
    }[];
    return rows.map((r) => ({
      seq: r.seq,
      memoryId: r.memory_id,
      repo: r.repo,
      tier: r.tier,
      op: r.op,
      body: r.body,
      kind: r.kind,
      requestedTier: r.requested_tier,
      recordedAt: r.recorded_at,
    }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}
