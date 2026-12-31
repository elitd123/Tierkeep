import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { normalizeTokens } from "../db/dedupe";
import { bumpUsage, MS_PER_DAY } from "../db/store";
import { loadConfig } from "./config";
import { TierkeepError } from "./errors";
import {
  DEFAULT_GLOBAL_CONFIG,
  type GlobalConfig,
  loadGlobalConfig,
} from "./globalConfig";
import { resolveHome } from "./home";
import { TIERS, type Tier } from "./remember";
import { collectRoots, type RootRef } from "./root";
import { openRootStore, storeFileFor } from "./storeRef";

/** `search` returns K items by default; K is a per-call argument. */
export const DEFAULT_K = 10;
/** Bounds for HTTP and MCP clients. Interactive CLI reads are local. */
export const MAX_QUERY_CHARS = 8192;
export const MAX_API_RESULTS = 1000;

/** total bundle cap 8 KB (~2k tokens at 4 chars/token, rounded down —
 * the documented, conservative estimator; the caps themselves are bytes). */
export const CONTEXT_TOTAL_BYTES = 8192;

/** per-tier byte quota = total / 3, floored; unused rolls forward. */
export const CONTEXT_TIER_BYTES = Math.floor(CONTEXT_TOTAL_BYTES / 3);

/** max memories per tier in the bundle. */
export const CONTEXT_PER_TIER = 3;

/** The trailing ellipsis of a truncated excerpt (U+2026, 3 UTF-8 bytes). */
const ELLIPSIS = "…";
const ELLIPSIS_BYTES = 3;

/** Options shared by both read verbs. */
export interface ReadOptions {
  /** Directory the tier cascade starts from (CLI/MCP process cwd). */
  cwd: string;
  query: string;
  /** Read-only callers can suppress usage updates across all tiers. */
  trackUsage?: boolean;
  /** Skip the user tier and use the default decay half-life. */
  noHome?: boolean;
  /**
   * Retrieval time `t`: ranks decay with wall time, so it is injectable
   * and tests freeze it. Defaults to now.
   */
  now?: Date;
}

export interface SearchOptions extends ReadOptions {
  /** Result size K. Default 10. */
  k?: number;
}

/** Options for the standing session-start bundle: no query, just the cascade. */
export interface WakeOptions {
  /** Directory the tier cascade starts from (CLI/MCP process cwd). */
  cwd: string;
  /** Skip the user tier. */
  noHome?: boolean;
  /** Retrieval time (usage bump). Defaults to now. */
  now?: Date;
}

/**
 * The standing bundle's per-tier kinds: the user tier contributes what shapes
 * the user (preferences, open questions); repo and tree contribute decisions.
 */
const WAKE_KINDS: Record<Tier, string[]> = {
  repo: ["decision"],
  tree: ["decision"],
  user: ["preference", "question"],
};

/** A served search item: the evidence shape plus the rank that ordered it. */
export interface SearchItem {
  id: string;
  /**
   * Discriminator for ingested raw sources (migration 007): a raw hit carries
   * `item_type: "raw_source"` plus path + sha256, and `kind` stays undefined —
   * raw sources are not a seventh memory kind. Memory hits omit the key so the
   * serialized shape stays byte-stable (pinned by tests/mcp.test.ts).
   */
  item_type?: "memory" | "raw_source";
  kind: string | undefined;
  tier: Tier;
  /** Decay-weighted score in (0, 1]; higher = better. */
  rank: number;
  excerpt: string;
  provenance: Record<string, unknown>;
  /** Raw-source hits only: the realpath and sha256 of the ingested file. */
  path?: string;
  sha256?: string;
}

/** A bundle item, exactly: id, kind, tier, provenance, body excerpt.
 * Raw-source hits join the bundle with kind undefined (no discriminator key —
 * the bundle shape is pinned by tests). */
export interface ContextItem {
  id: string;
  kind: string | undefined;
  tier: Tier;
  excerpt: string;
  provenance: Record<string, unknown>;
}

/**
 * The query never carries raw FTS syntax: it tokenizes to lowercase
 * alphanumeric terms — the same normalization as the dedupe pre-filter — so
 * user input can never produce a MATCH syntax error.
 */
export function tokenizeQuery(query: string): string[] {
  return normalizeTokens(query);
}

/** Terms double-quoted, joined with " OR ". Terms contain Unicode letters and numbers, so no
 * quoting edge exists; zero terms must never reach this. */
export function buildFtsMatch(terms: string[]): string {
  return terms.map((t) => `"${t}"`).join(" OR ");
}

/** The cascade's ranked hits carry the store they came from for the usage bump. */
interface Hit {
  id: string;
  /** "memory" for memories rows, "raw_source" for ingested files (007). */
  itemType: "memory" | "raw_source";
  /** Undefined for raw sources — they are not a seventh kind. */
  kind: string | undefined;
  tier: Tier;
  /** Memory body, or the raw excerpt for raw hits. */
  body: string;
  provenanceRaw: string;
  rank: number;
  store: RootRef;
  /** Raw hits only. */
  path?: string;
  sha256?: string;
}

/** Merge clause: ORDER BY rank DESC, id ASC — ids break ties, never tier. */
function mergeOrder(a: Hit, b: Hit): number {
  return b.rank - a.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * days = (t - coalesce(last_used_at, created_at)) / 24h: unused
 * memories decay from creation. An unparseable timestamp stays at zero days —
 * NaN would poison the merge sort's determinism; schema-valid data never
 * reaches the guard.
 */
function ageDays(lastUsedAt: string | null, createdAt: string, tMs: number) {
  const refMs = Date.parse(lastUsedAt ?? createdAt);
  return Number.isNaN(refMs) ? 0 : (tMs - refMs) / MS_PER_DAY;
}

/** rank = max(bm25_norm * 0.5^(days / halfLife), 0.01) — decay ranks down,
 * never deletes; the floor is 0.01. */
function decayRank(bm25Norm: number, days: number, halfLife: number): number {
  return Math.max(bm25Norm * 0.5 ** (days / halfLife), 0.01);
}

/** True when the store has the raw_sources FTS table (a pre-007 store does not). */
function hasRawFts(db: Database): boolean {
  return (
    (db
      .query(
        "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'raw_sources_fts'",
      )
      .get() as { one: number } | null) !== null
  );
}

/**
 * Per store, every hit for the match with its rank: bm25 flipped so
 * higher = better, normalized separately for each FTS corpus, then decayed from
 * coalesce(last_used_at, created_at) for memories, from ingested_at for raw
 * sources (migration 007: they have no use_count and are never bumped).
 */
function storeHits(
  db: Database,
  ref: RootRef,
  match: string,
  tMs: number,
  halfLife: number,
): Hit[] {
  const rows = db
    .query(
      `SELECT m.id AS id, m.kind AS kind, m.body AS body, m.provenance AS provenance,
              m.last_used_at AS lastUsedAt, m.created_at AS createdAt,
              -bm25(memories_fts) AS score
         FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
        WHERE memories_fts MATCH ?`,
    )
    .all(match) as {
    id: string;
    kind: string;
    body: string;
    provenance: string;
    lastUsedAt: string | null;
    createdAt: string;
    score: number;
  }[];
  // Raw-source hits (007): same FTS match against raw_sources_fts, same rank
  // formula — only the decay anchor differs (ingested_at, never last_used_at).
  const rawRows = hasRawFts(db)
    ? (db
        .query(
          `SELECT r.id AS id, r.path AS path, r.sha256 AS sha256, r.excerpt AS excerpt,
                  r.provenance AS provenance, r.ingested_at AS ingestedAt,
                  -bm25(raw_sources_fts) AS score
             FROM raw_sources_fts JOIN raw_sources r ON r.rowid = raw_sources_fts.rowid
            WHERE raw_sources_fts MATCH ?`,
        )
        .all(match) as {
        id: string;
        path: string;
        sha256: string;
        excerpt: string;
        provenance: string;
        ingestedAt: string;
        score: number;
      }[])
    : [];
  if (rows.length === 0 && rawRows.length === 0) return [];
  // A loop, not Math.max(...spread): a broad query can match more rows than
  // the engine's maximum argument count, and spreading would throw instead of
  // returning results.
  let maxMemoryScore = 0;
  let maxRawScore = 0;
  for (const r of rows) if (r.score > maxMemoryScore) maxMemoryScore = r.score;
  for (const r of rawRows) if (r.score > maxRawScore) maxRawScore = r.score;
  if (!(maxMemoryScore > 0)) maxMemoryScore = 1;
  if (!(maxRawScore > 0)) maxRawScore = 1;
  const hits: Hit[] = rows.map((r) => {
    const bm25Norm = r.score / maxMemoryScore;
    return {
      id: r.id,
      itemType: "memory" as const,
      kind: r.kind,
      tier: ref.tier,
      body: r.body,
      provenanceRaw: r.provenance,
      rank: decayRank(
        bm25Norm,
        ageDays(r.lastUsedAt, r.createdAt, tMs),
        halfLife,
      ),
      store: ref,
    };
  });
  for (const r of rawRows) {
    hits.push({
      id: r.id,
      itemType: "raw_source",
      kind: undefined,
      tier: ref.tier,
      body: r.excerpt,
      provenanceRaw: r.provenance,
      rank: decayRank(
        r.score / maxRawScore,
        ageDays(null, r.ingestedAt, tMs),
        halfLife,
      ),
      store: ref,
      path: r.path,
      sha256: r.sha256,
    });
  }
  return hits;
}

/**
 * decayHalfLifeDays is global, from the home config.json — per-store
 * scales would make the cross-store merge meaningless. Home absent (or config
 * absent, inside loadGlobalConfig) = default 30 plus one stderr warn — a read
 * never fails loud over decay; present-but-invalid is a loud config error.
 * The same config owns the home store's usageTracking, so it is loaded
 * once and shared.
 */
function globalReadConfig(noHome = false): GlobalConfig {
  if (noHome) return { ...DEFAULT_GLOBAL_CONFIG };
  const homeDir = resolveHome();
  if (!homeDir) {
    console.error(
      `warn: home unavailable — decayHalfLifeDays defaulting to ${DEFAULT_GLOBAL_CONFIG.decayHalfLifeDays}`,
    );
    return { ...DEFAULT_GLOBAL_CONFIG };
  }
  return loadGlobalConfig(homeDir);
}

function openForSearch(ref: RootRef): Database | null {
  if (ref.tier === "user" && !existsSync(storeFileFor(ref))) {
    console.error(
      `warn: home store not found, skipping user tier: ${storeFileFor(ref)}`,
    );
    return null;
  }
  return openRootStore(ref, { readonly: true });
}

interface Cascade {
  hits: Hit[];
  halfLife: number;
  config: GlobalConfig;
}

/**
 * Ranked hits across the read cascade, merged by rank DESC,
 * id ASC — or null when the query has zero terms: zero results, no store
 * opened, no match attempted.
 */
function retrieve(opts: ReadOptions, tMs: number): Cascade | null {
  const terms = tokenizeQuery(opts.query);
  if (terms.length === 0) return null;
  const match = buildFtsMatch(terms);
  const config = globalReadConfig(opts.noHome);
  const halfLife = config.decayHalfLifeDays;
  const hits: Hit[] = [];
  for (const ref of collectRoots(opts.cwd, { noHome: opts.noHome })) {
    const db = openForSearch(ref);
    if (!db) continue;
    try {
      for (const hit of storeHits(db, ref, match, tMs, halfLife))
        hits.push(hit);
    } finally {
      db.close();
    }
  }
  hits.sort(mergeOrder);
  return { hits, halfLife, config };
}

/**
 * Usage bump for the served result set: one batched call per store, only when
 * that store's usageTracking is on — the per-root config for root stores, the
 * home config for the home store — and rate-limited to once per half-life by
 * bumpUsage itself. Best-effort through and through: failures warn and never
 * fail the read.
 */
function bumpServed(
  served: Hit[],
  now: Date,
  halfLife: number,
  homeConfig: GlobalConfig,
): void {
  const byStore = new Map<string, { ref: RootRef; ids: string[] }>();
  for (const hit of served) {
    // Raw sources have no use_count/last_used_at — never bump them.
    if (hit.itemType !== "memory") continue;
    const file = storeFileFor(hit.store);
    const bucket = byStore.get(file) ?? { ref: hit.store, ids: [] };
    bucket.ids.push(hit.id);
    byStore.set(file, bucket);
  }
  for (const { ref, ids } of byStore.values()) {
    const tracking =
      ref.tier === "user"
        ? homeConfig.usageTracking
        : loadConfig(ref.dir).usageTracking;
    if (!tracking) continue;
    let db: Database;
    const storeFile = storeFileFor(ref);
    try {
      db = openRootStore(ref);
    } catch (e) {
      console.error(
        `warn: usage bump skipped: cannot open ${storeFile} (${e instanceof Error ? e.message : String(e)})`,
      );
      continue;
    }
    try {
      if (!bumpUsage(db, ids, { now, halfLife })) {
        console.error(
          `warn: usage bump failed for ${ids.length} hit(s) in ${ref.dir} — search continues`,
        );
      }
    } finally {
      db.close();
    }
  }
}

/** Provenance is served as the parsed JSON object, never the raw column
 * string. Unparseable or non-object values fall back to {} with a warn —
 * a read never fails over evidence metadata. */
function parseProvenance(id: string, raw: string): Record<string, unknown> {
  try {
    const p: unknown = JSON.parse(raw);
    if (p !== null && typeof p === "object" && !Array.isArray(p)) {
      return p as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  console.error(`warn: unparseable provenance on memory ${id} — returning {}`);
  return {};
}

function toItem(hit: Hit): SearchItem {
  const item: SearchItem = {
    id: hit.id,
    kind: hit.kind,
    tier: hit.tier,
    rank: hit.rank,
    excerpt: hit.body,
    provenance: parseProvenance(hit.id, hit.provenanceRaw),
  };
  if (hit.itemType === "raw_source") {
    // Only raw hits carry the discriminator: memory hits omit the key so the
    // serialized shape stays byte-stable (pinned by tests/mcp.test.ts).
    item.item_type = "raw_source";
    item.path = hit.path;
    item.sha256 = hit.sha256;
  }
  return item;
}

/**
 * Search the tier cascade: per-store bm25 max-normalization, global
 * decay, merge by rank DESC / id ASC, top-K served, usage bump on what was
 * served. Zero query terms return zero results without touching any store.
 */
export function search(opts: SearchOptions): SearchItem[] {
  const now = opts.now ?? new Date();
  const k = opts.k ?? DEFAULT_K;
  if (!Number.isInteger(k) || k < 1) {
    throw new TierkeepError(
      `invalid k '${opts.k}' (positive integer expected)`,
      2,
    );
  }
  const cascade = retrieve(opts, now.getTime());
  if (!cascade) return [];
  const served = cascade.hits.slice(0, k);
  if (opts.trackUsage !== false) {
    bumpServed(served, now, cascade.halfLife, cascade.config);
  }
  return served.map(toItem);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * excerpt: at most `allowance` bytes, cut on a UTF-8 boundary — never a
 * raw mid-buffer slice — with `…` appended when truncated. The ellipsis is
 * bought from the allowance so the 8 KB total cap holds absolute.
 */
function excerptOf(
  body: string,
  allowance: number,
): { excerpt: string; bytes: number } {
  const bytes = encoder.encode(body);
  if (bytes.length <= allowance) {
    return { excerpt: body, bytes: bytes.length };
  }
  let cut = allowance - ELLIPSIS_BYTES;
  // Back off to a UTF-8 start boundary: a continuation byte (0b10xxxxxx)
  // means the cut landed mid-sequence.
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--;
  return {
    excerpt: decoder.decode(bytes.subarray(0, cut)) + ELLIPSIS,
    bytes: cut + ELLIPSIS_BYTES,
  };
}

/**
 * Bundle the ranked hits under the caps: at most 3 memories per tier, a
 * per-tier byte quota of total/3, unused quota rolling forward repo → tree →
 * user only (never backward — a full repo tier must not starve the user
 * tier). Selection walks tier-by-tier in merged rank order, so a tier
 * contributes its strongest memories first.
 */
function bundleByQuota(hits: Hit[]): { hit: Hit; excerpt: string }[] {
  const selected: { hit: Hit; excerpt: string }[] = [];
  let budget = 0;
  let spent = 0;
  for (const tier of TIERS) {
    budget += CONTEXT_TIER_BYTES; // own quota; earlier tiers' leftovers ride along
    let taken = 0;
    for (const hit of hits) {
      if (taken >= CONTEXT_PER_TIER) break;
      if (hit.tier !== tier) continue;
      const allowance = budget - spent;
      // Cannot fit even one body byte plus the ellipsis.
      if (allowance <= ELLIPSIS_BYTES) break;
      const { excerpt, bytes } = excerptOf(hit.body, allowance);
      selected.push({ hit, excerpt });
      spent += bytes;
      taken++;
    }
  }
  return selected;
}

/**
 * Serve a ranked bundle under the caps: bundle, read best-first, usage bump
 * on what was served. Shared by context and wake.
 */
function serveBundle(
  hits: Hit[],
  now: Date,
  halfLife: number,
  config: GlobalConfig,
  trackUsage = true,
): ContextItem[] {
  const selected = bundleByQuota(hits);
  // The bundle reads best-first, like search's top-K.
  selected.sort((a, b) => mergeOrder(a.hit, b.hit));
  if (trackUsage) {
    bumpServed(
      selected.map((s) => s.hit),
      now,
      halfLife,
      config,
    );
  }
  return selected.map(({ hit, excerpt }) => ({
    id: hit.id,
    kind: hit.kind,
    tier: hit.tier,
    excerpt,
    provenance: parseProvenance(hit.id, hit.provenanceRaw),
  }));
}

/**
 * The bounded evidence bundle: same ranking as search, but bundled per
 * its own caps — not K. Every item is tier-tagged untrusted evidence.
 */
export function context(opts: ReadOptions): ContextItem[] {
  const now = opts.now ?? new Date();
  const cascade = retrieve(opts, now.getTime());
  if (!cascade) return [];
  return serveBundle(
    cascade.hits,
    now,
    cascade.halfLife,
    cascade.config,
    opts.trackUsage,
  );
}

/** A wake row carries its timestamps until the merged recency order is fixed. */
type WakeHit = Hit & { lastUsedAt: string | null; createdAt: string };

/**
 * The standing session-start bundle: no query — the user tier's
 * preference+question memories plus recent decision memories across the whole
 * cascade, ordered by recency (coalesce(last_used_at, created_at) DESC, id ASC
 * tiebreak). rank = 1/(i+1) over that merged order so mergeOrder preserves it,
 * then the same caps and usage bump as context.
 */
export function wake(opts: WakeOptions): ContextItem[] {
  const now = opts.now ?? new Date();
  const config = globalReadConfig(opts.noHome);
  const hits: WakeHit[] = [];
  for (const ref of collectRoots(opts.cwd, { noHome: opts.noHome })) {
    const kinds = WAKE_KINDS[ref.tier];
    const db = openForSearch(ref);
    if (!db) continue;
    try {
      // A store can contribute at most one tier's quota. Bound the rows
      // before materializing bodies or provenance in the runtime.
      const rows = db
        .query(
          `SELECT m.id AS id, m.kind AS kind, m.body AS body, m.provenance AS provenance,
                  m.last_used_at AS lastUsedAt, m.created_at AS createdAt
             FROM memories m
            WHERE m.kind IN (${kinds.map(() => "?").join(", ")})
              AND (m.kind <> 'question' OR m.question_status IS NOT 'answered')
            ORDER BY coalesce(julianday(coalesce(m.last_used_at,m.created_at)),2440587.5) DESC, m.id
            LIMIT ?`,
        )
        .all(...kinds, CONTEXT_PER_TIER) as {
        id: string;
        kind: string;
        body: string;
        provenance: string;
        lastUsedAt: string | null;
        createdAt: string;
      }[];
      for (const r of rows) {
        hits.push({
          id: r.id,
          itemType: "memory",
          kind: r.kind,
          tier: ref.tier,
          body: r.body,
          provenanceRaw: r.provenance,
          rank: 0,
          store: ref,
          lastUsedAt: r.lastUsedAt,
          createdAt: r.createdAt,
        });
      }
    } finally {
      db.close();
    }
  }
  // Merge across stores by recency DESC, id ASC; an unparseable timestamp
  // counts as epoch (0) — deterministic, and schema-valid data never hits it.
  hits.sort((a, b) => {
    const ta = Date.parse(a.lastUsedAt ?? a.createdAt);
    const tb = Date.parse(b.lastUsedAt ?? b.createdAt);
    return (
      (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  });
  hits.forEach((hit, i) => {
    hit.rank = 1 / (i + 1);
  });
  return serveBundle(hits, now, config.decayHalfLifeDays, config);
}
