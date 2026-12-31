import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { NEAR_DUP_THRESHOLD, nearDuplicatePairs } from "../db/dedupe";
import { MS_PER_DAY } from "../db/store";
import { DEFAULT_GLOBAL_CONFIG, loadGlobalConfig } from "./globalConfig";
import { resolveHome } from "./home";
import type { Tier } from "./remember";
import { collectRoots } from "./root";
import { openRootStore, storeFileFor } from "./storeRef";

/**
 * `tierkeep lint` — the read-path hygiene pass over every store in the cwd
 * cascade. Five checks, two severities:
 *  (a) dangling links (ERROR): a `links` row whose from_id/to_id went NULL
 *      (FK ON DELETE SET NULL after the memory was deleted) points at nothing;
 *  (b) orphan memories (warning): no inbound stored link from another memory;
 *  (c) open unanswered questions (warning): kind=question and not answered;
 *  (d) near-dup pairs (warning): the shared batch comparison at
 *      NEAR_DUP_THRESHOLD — reused, not re-implemented;
 *  (e) stale memories (warning): (now - coalesce(last_used_at, created_at))
 *      > 3 x decayHalfLifeDays from the home config.
 * Descriptive only: nothing is corrected, merged, or deleted here.
 */

export type LintSeverity = "error" | "warning";

export type LintCheck =
  | "dangling-link"
  | "orphan-memory"
  | "open-question"
  | "near-dup"
  | "stale";

export interface LintIssue {
  severity: LintSeverity;
  check: LintCheck;
  /** The store file the issue was found in (same convention as `show`'s store field). */
  store: string;
  /** Link id for dangling-link, memory id for the rest. */
  id: string;
  detail: string;
}

export interface LintCounts {
  error: number;
  warning: number;
  total: number;
  byCheck: Record<LintCheck, number>;
}

export interface LintStoreInfo {
  tier: Tier;
  storeFile: string;
}

export interface LintResult {
  issues: LintIssue[];
  counts: LintCounts;
  /** Every store walked, in cascade order (the human table groups by these). */
  stores: LintStoreInfo[];
}

export interface LintOptions {
  /** Directory the tier cascade starts from. */
  cwd: string;
  noHome?: boolean;
  /** Retrieval time for the stale check; tests freeze it. Defaults to now. */
  now?: Date;
}

/** A memory is stale past this many half-lives without a use. */
export const STALE_HALF_LIVES = 3;

function hasTable(db: Database, name: string): boolean {
  return (
    (db
      .query(
        "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(name) as { one: number } | null) !== null
  );
}

/** the global decay half-life from the home config (default + warn when absent). */
function halfLifeDays(): number {
  const home = resolveHome();
  if (!home) return DEFAULT_GLOBAL_CONFIG.decayHalfLifeDays;
  return loadGlobalConfig(home).decayHalfLifeDays;
}

interface LintMemoryRow {
  id: string;
  kind: string;
  body: string;
  question_status: string | null;
  last_used_at: string | null;
  created_at: string;
}

/**
 * Walk every store in the cwd cascade and run the five checks in each. A
 * missing store is a stderr warn + skip (same as readCascade); the open is
 * read-write with create:false so a stale schema migrates on first read,
 * exactly like the other cascade reads.
 */
export function lintStores(opts: LintOptions): LintResult {
  const tMs = (opts.now ?? new Date()).getTime();
  const halfLife = opts.noHome
    ? DEFAULT_GLOBAL_CONFIG.decayHalfLifeDays
    : halfLifeDays();
  const issues: LintIssue[] = [];
  const stores: LintStoreInfo[] = [];
  for (const ref of collectRoots(opts.cwd, { noHome: opts.noHome })) {
    const storeFile = storeFileFor(ref);
    if (!existsSync(storeFile)) {
      console.error(
        ref.tier === "user"
          ? `warn: home store not found, skipping user tier: ${storeFile}`
          : `warn: store not found, skipping ${ref.tier} tier: ${storeFile}`,
      );
      continue;
    }
    stores.push({ tier: ref.tier, storeFile });
    const db = openRootStore(ref, { create: false });
    try {
      const hasLinks = hasTable(db, "links");
      // (a) dangling links: an endpoint that is NULL (FK ON DELETE SET NULL —
      // 006 declares the endpoints nullable on purpose and store.ts opens with
      // PRAGMA foreign_keys=ON, so a real `forget` of a linked memory sets the
      // endpoint NULL) or no longer resolves inside this store (FK-off writers,
      // restored stores). Both shapes are checked; the annotation below names
      // only the endpoint that is actually dangling.
      if (hasLinks) {
        const dangling = db
          .query(
            `SELECT id, from_id, to_id, type FROM links
              WHERE from_id IS NULL OR to_id IS NULL
                 OR NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = links.from_id)
                 OR NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = links.to_id)
              ORDER BY id ASC`,
          )
          .all() as {
          id: string;
          from_id: string | null;
          to_id: string | null;
          type: string;
        }[];
        const liveIds = new Set(
          (db.query("SELECT id FROM memories").all() as { id: string }[]).map(
            (r) => r.id,
          ),
        );
        for (const l of dangling) {
          // Annotate ONLY the actually-dangling endpoint: NULL -> deleted,
          // non-null but missing -> no such memory, valid endpoint -> plain id.
          const end = (v: string | null) =>
            v === null
              ? "NULL (deleted)"
              : liveIds.has(v)
                ? v
                : `${v} (no such memory)`;
          issues.push({
            severity: "error",
            check: "dangling-link",
            store: storeFile,
            id: l.id,
            detail: `link ${l.id} (${l.type}) points at a deleted memory: from_id=${end(l.from_id)} to_id=${end(l.to_id)}`,
          });
        }
      }
      const memories = db
        .query(
          "SELECT id, kind, body, question_status, last_used_at, created_at FROM memories ORDER BY id ASC",
        )
        .all() as LintMemoryRow[];
      // (b) orphan memories: no inbound stored link from ANOTHER memory. A
      // dangling inbound link (NULL or unresolved from_id) is not "another
      // memory" — that is check (a)'s error already.
      if (hasLinks) {
        const orphans = db
          .query(
            `SELECT m.id AS id, m.kind AS kind FROM memories m
              WHERE NOT EXISTS (
                SELECT 1 FROM links l
                 WHERE l.to_id = m.id
                   AND l.from_id IS NOT NULL
                   AND l.from_id <> m.id
                   AND EXISTS (SELECT 1 FROM memories src WHERE src.id = l.from_id)
              )
              ORDER BY m.id ASC`,
          )
          .all() as { id: string; kind: string }[];
        for (const o of orphans) {
          issues.push({
            severity: "warning",
            check: "orphan-memory",
            store: storeFile,
            id: o.id,
            detail: `no inbound stored link from another memory (kind=${o.kind})`,
          });
        }
      }
      for (const m of memories) {
        // (c) open unanswered questions.
        if (m.kind === "question" && m.question_status !== "answered") {
          issues.push({
            severity: "warning",
            check: "open-question",
            store: storeFile,
            id: m.id,
            detail:
              "kind=question with open or unset question_status — never answered",
          });
        }
        // (e) stale: age from coalesce(last_used_at, created_at) past 3 half-lives.
        const refMs = Date.parse(m.last_used_at ?? m.created_at);
        const days = Number.isNaN(refMs) ? 0 : (tMs - refMs) / MS_PER_DAY;
        if (days > STALE_HALF_LIVES * halfLife) {
          issues.push({
            severity: "warning",
            check: "stale",
            store: storeFile,
            id: m.id,
            detail: `age ${days.toFixed(1)}d > ${STALE_HALF_LIVES} × decayHalfLifeDays ${halfLife}d = ${STALE_HALF_LIVES * halfLife}d (home config)`,
          });
        }
      }
      // The input is ordered by id, so every pair is reported smaller id first.
      for (const { left, right, score } of nearDuplicatePairs(memories)) {
        issues.push({
          severity: "warning",
          check: "near-dup",
          store: storeFile,
          id: left.id,
          detail: `near-duplicate of ${right.id} (jaccard ${score.toFixed(3)} ≥ ${NEAR_DUP_THRESHOLD})`,
        });
      }
    } finally {
      db.close();
    }
  }
  const byCheck: Record<LintCheck, number> = {
    "dangling-link": 0,
    "orphan-memory": 0,
    "open-question": 0,
    "near-dup": 0,
    stale: 0,
  };
  let error = 0;
  let warning = 0;
  for (const issue of issues) {
    byCheck[issue.check]++;
    if (issue.severity === "error") error++;
    else warning++;
  }
  return {
    issues,
    counts: { error, warning, total: issues.length, byCheck },
    stores,
  };
}
