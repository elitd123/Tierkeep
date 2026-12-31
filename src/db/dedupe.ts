import type { Database } from "bun:sqlite";

/** A near-duplicate = normalized-token Jaccard >= 0.8. */
export const NEAR_DUP_THRESHOLD = 0.8;

/**
 * The one text normalization: NFKD-folded with combining
 * marks stripped and lowercased, so "použiť" and "pouzit" are the same text.
 *
 * This is also what gets written to `memories.body_norm` and indexed by FTS5
 * (migration 003). unicode61 does case and diacritic folding but NOT
 * compatibility decomposition, so indexing the raw body left "ﬁ" unreachable
 * from the query "fi". Index and query must fold identically; this function
 * is that single definition.
 */
export function normalizeText(body: string): string {
  return body
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}

/**
 * Shared token vocabulary for query building and near-dup Jaccard.
 * Letters/numbers in any script: CJK words stay whole (an [a-z0-9] split
 * regressed both — verified).
 */
export function normalizeTokens(body: string): string[] {
  const m = normalizeText(body).match(/[\p{L}\p{N}]+/gu);
  return m ? [...new Set(m)] : [];
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * Exact batch comparison for stats and lint. Order tokens globally, rarest
 * first. A qualifying pair must share at least ceil(threshold * size) tokens
 * in EACH set, so its first common token lies in both indexed prefixes.
 * The final Jaccard check keeps the result identical to an exhaustive scan.
 */
export function* nearDuplicatePairs<T extends { body: string }>(
  rows: readonly T[],
  include: (left: T, right: T) => boolean = () => true,
): Generator<{ left: T; right: T; score: number }> {
  const counts = new Map<string, number>();
  const tokens = rows.map(({ body }) => {
    const words = normalizeTokens(body);
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    return words;
  });
  const postings = new Map<string, number[]>();
  const sets: Set<string>[] = [];
  for (const [i, words] of tokens.entries()) {
    if (!words.length) continue;
    const current = new Set(words);
    sets[i] = current;
    words.sort(
      (a, b) =>
        (counts.get(a) ?? 0) - (counts.get(b) ?? 0) ||
        (a < b ? -1 : a > b ? 1 : 0),
    );
    const prefix =
      words.length - Math.ceil(NEAR_DUP_THRESHOLD * words.length) + 1;
    const seen = new Set<number>();
    for (const word of words.slice(0, prefix)) {
      const candidates = postings.get(word) ?? [];
      for (const j of candidates) {
        if (seen.has(j)) continue;
        seen.add(j);
        if (!include(rows[j], rows[i])) continue;
        const other = sets[j];
        if (
          Math.min(current.size, other.size) <
          NEAR_DUP_THRESHOLD * Math.max(current.size, other.size)
        )
          continue;
        const score = jaccard(current, other);
        if (score >= NEAR_DUP_THRESHOLD)
          yield { left: rows[j], right: rows[i], score };
      }
      candidates.push(i);
      postings.set(word, candidates);
    }
  }
}

export interface NearDup {
  id: string;
  body: string;
  jaccard: number;
}

/**
 * Near-duplicate candidates for a prospective memory body:
 * FTS pre-filter — only memories sharing at least one queryable token are
 * Jaccard'd, never the whole table. Suggestion-only by design; callers
 * surface the hints, nothing is merged or rejected here.
 * shortcut: OR-match over all tokens, not rare-term selection — switch to
 * rare-token candidates if a store exceeds ~10k memories.
 */
export function findNearDuplicates(
  db: Database,
  body: string,
  threshold = NEAR_DUP_THRESHOLD,
): NearDup[] {
  const tokens = normalizeTokens(body);
  const queryable = tokens.filter((t) => t.length >= 2);
  if (queryable.length === 0) return [];
  const match = queryable.map((t) => `"${t}"`).join(" OR ");
  const rows = db
    .query(
      "SELECT m.id, m.body FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH ?",
    )
    .all(match) as { id: string; body: string }[];
  const target = new Set(tokens);
  const out: NearDup[] = [];
  for (const r of rows) {
    const j = jaccard(target, new Set(normalizeTokens(r.body)));
    if (j >= threshold) out.push({ id: r.id, body: r.body, jaccard: j });
  }
  out.sort((a, b) => b.jaccard - a.jaccard || (a.id < b.id ? -1 : 1));
  return out;
}
