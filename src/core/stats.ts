import { nearDuplicatePairs } from "../db/dedupe";
import { type CascadeRows, readCascade } from "./lookup";
import { type Tier, USER_KINDS } from "./remember";

export interface MemoryStats {
  total: number;
  byTier: Record<Tier, number>;
  byKind: Record<string, number>;
  mismatched: number;
  decided: number;
  userKindLanded: number;
  userKindDecided: number;
  crossDupes: number;
  crossPairs: number;
  neverUsed: number;
  questionsOpen: number;
}

/** One calculation for the CLI and dashboard. Scope is explicit only when
 * requested_tier is set. Multiple ancestor stores belong to one tree tier. */
export function computeStats(
  cwd: string,
  opts: { noHome?: boolean; readonly?: boolean } = {},
): MemoryStats {
  return summarizeCascade(readCascade(cwd, opts));
}

export function summarizeCascade(cascade: readonly CascadeRows[]): MemoryStats {
  const stats: MemoryStats = {
    total: 0,
    byTier: { repo: 0, tree: 0, user: 0 },
    byKind: {},
    mismatched: 0,
    decided: 0,
    userKindLanded: 0,
    userKindDecided: 0,
    crossDupes: 0,
    crossPairs: 0,
    neverUsed: 0,
    questionsOpen: 0,
  };
  const notes: { tier: Tier; body: string }[] = [];
  for (const {
    ref: { tier },
    rows,
  } of cascade) {
    stats.crossPairs += rows.length * (stats.total - stats.byTier[tier]);
    stats.byTier[tier] += rows.length;
    stats.total += rows.length;
    for (const row of rows) {
      stats.byKind[row.kind] = (stats.byKind[row.kind] ?? 0) + 1;
      if (row.use_count === 0) stats.neverUsed++;
      if (row.kind === "question" && row.question_status !== "answered")
        stats.questionsOpen++;
      if (row.requested_tier !== null) {
        stats.decided++;
        if (row.requested_tier !== tier) stats.mismatched++;
        if (USER_KINDS.has(row.kind)) {
          stats.userKindDecided++;
          if (tier === "user") stats.userKindLanded++;
        }
      }
      notes.push({ tier, body: row.body });
    }
  }
  if (stats.crossPairs) {
    for (const _pair of nearDuplicatePairs(notes, (a, b) => a.tier !== b.tier))
      stats.crossDupes++;
  }
  return stats;
}
