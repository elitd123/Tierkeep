import { NEAR_DUP_THRESHOLD, normalizeTokens } from "../db/dedupe";
import { sanitizeText } from "../ui/text";
import { type MemoryRow, readCascade, readCascadeLinks } from "./lookup";
import type { Tier } from "./remember";

/** Node cap: the graph serves a browse view, not a dump — newest first. */
export const GRAPH_NODE_CAP = 400;
/** Edge cap: near-dup + session + answer edges, in that collection order. */
export const GRAPH_EDGE_CAP = 800;

/** Excerpt cap in characters (sanitizeText + whitespace collapse first). */
export const EXCERPT_CHARS = 200;

export interface GraphNode {
  id: string;
  kind: string;
  tier: Tier;
  excerpt: string;
  createdAt: string;
  lastUsedAt: string | null;
  useCount: number;
  origin: string;
}

export type GraphEdgeType =
  | "near-dup"
  | "related"
  | "session"
  | "answer"
  | "link";

/**
 * Strongest related neighbors kept per node. Raw token overlap almost never
 * fires between real memories — distinct notes share little vocabulary —
 * which is why the graph looked empty. "Related" instead means the pair
 * shares distinctive terms (project names, identifiers, file names): length
 * >= 4, not a function word, and not corpus-generic. Each node keeps only
 * its strongest few so the web stays readable instead of a hairball.
 */
export const RELATED_MAX_NEIGHBORS = 3;

/** Function words of length >= 4 — never distinctive, whatever the corpus. */
const STOPWORDS = new Set([
  "this",
  "that",
  "with",
  "from",
  "into",
  "your",
  "will",
  "would",
  "should",
  "could",
  "have",
  "been",
  "when",
  "then",
  "than",
  "them",
  "they",
  "using",
  "used",
  "uses",
  "over",
  "every",
  "where",
  "there",
  "here",
  "what",
  "about",
  "their",
  "also",
  "just",
  "like",
  "only",
  "some",
  "more",
  "most",
  "such",
  "because",
  "between",
  "through",
  "while",
  "before",
  "after",
  "under",
  "again",
  "once",
  "being",
  "does",
  "doing",
  "done",
  "make",
  "made",
]);

export interface GraphEdge {
  source: string;
  target: string;
  type: GraphEdgeType;
}

/**
 * Stored body to a one-line excerpt: escapes and control characters out
 * (a stored body is untrusted text), whitespace collapsed, clipped. Shared by
 * the graph nodes and the /api/memories rows.
 */
export function sanitizedExcerpt(body: string): string {
  return sanitizeText(body).replace(/\s+/g, " ").trim().slice(0, EXCERPT_CHARS);
}

/**
 * Provenance is metadata, never trusted structure: unparseable or non-object
 * values fall back to {} — a read never fails over evidence metadata (same
 * rule as the search bundle).
 */
export function parseProvenanceJson(raw: string): Record<string, unknown> {
  try {
    const p: unknown = JSON.parse(raw);
    if (p !== null && typeof p === "object" && !Array.isArray(p)) {
      return p as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}

/** Same merge order as the wake bundle: recency DESC, id ASC tiebreak. */
function recencyOf(lastUsedAt: string | null, createdAt: string): number {
  const ms = Date.parse(lastUsedAt ?? createdAt);
  return Number.isNaN(ms) ? 0 : ms;
}

/** provenance.session ?? provenance.source, when a non-empty string. */
function sessionKey(prov: Record<string, unknown>): string | null {
  const s = prov.session ?? prov.source;
  return typeof s === "string" && s.length > 0 ? s : null;
}

interface GraphItem {
  tier: Tier;
  row: MemoryRow;
  tokens: Set<string>;
  session: string | null;
}

/**
 * The memory graph for the web UI: nodes are the cascade's most recently
 * used/created memories (capped), edges are near-duplicate (token Jaccard
 * >= NEAR_DUP_THRESHOLD), related (shared distinctive terms), shared
 * capture session (provenance session/source), question -> answer_ref
 * links, and stored links from the links table (type 'link', migration 006).
 * Edges only ever reference nodes that are present, and are collected
 * in a fixed order — computed edges first, stored links last — before the
 * cap is applied.
 */
export function buildGraph(
  cwd: string,
  opts: { noHome?: boolean; readonly?: boolean } = {},
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const rows = readCascade(cwd, opts).flatMap(({ ref, rows }) =>
    rows.map((row) => ({ tier: ref.tier as Tier, row })),
  );
  rows.sort(
    (a, b) =>
      recencyOf(b.row.last_used_at, b.row.created_at) -
        recencyOf(a.row.last_used_at, a.row.created_at) ||
      (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0),
  );
  const items: GraphItem[] = rows.slice(0, GRAPH_NODE_CAP).map((r) => {
    const prov = parseProvenanceJson(r.row.provenance);
    return {
      tier: r.tier,
      row: r.row,
      tokens: new Set(normalizeTokens(r.row.body)),
      session: sessionKey(prov),
    };
  });
  const nodes: GraphNode[] = items.map(({ tier, row }) => ({
    id: row.id,
    kind: row.kind,
    tier,
    excerpt: sanitizedExcerpt(row.body),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    useCount: row.use_count,
    origin: row.origin,
  }));

  // Distinctive-term weights: a term shared by more than half the corpus
  // (and at least three memories) is glue, not signal — think the project
  // name in every note. Everything rarer counts, rarer counts more.
  const n = items.length;
  const df = new Map<string, number>();
  for (const it of items) {
    for (const t of it.tokens) {
      if (t.length >= 4 && !STOPWORDS.has(t)) {
        df.set(t, (df.get(t) ?? 0) + 1);
      }
    }
  }
  const weight = new Map<string, number>();
  for (const [t, count] of df) {
    if (count > 2 && count / n > 0.5) continue;
    weight.set(t, Math.log(1 + n / count));
  }

  const edges: GraphEdge[] = [];
  const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);
  const nearDupPairs = new Set<string>();
  // Per-node relatedness candidates: neighbor id -> shared-term weight.
  const relatedScore = items.map(() => new Map<string, number>());
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      let common = 0;
      let shared = 0;
      for (const t of a.tokens) {
        if (b.tokens.has(t)) {
          common++;
          shared += weight.get(t) ?? 0;
        }
      }
      const overlap = common
        ? common / (a.tokens.size + b.tokens.size - common)
        : 0;
      if (overlap >= NEAR_DUP_THRESHOLD) {
        edges.push({ source: a.row.id, target: b.row.id, type: "near-dup" });
        nearDupPairs.add(pairKey(a.row.id, b.row.id));
      }
      if (shared > 0) {
        relatedScore[i].set(b.row.id, shared);
        relatedScore[j].set(a.row.id, shared);
      }
      if (a.session !== null && a.session === b.session) {
        edges.push({ source: a.row.id, target: b.row.id, type: "session" });
      }
    }
  }
  // Keep each node's strongest few related neighbors. A pair either endpoint
  // elects survives — dropping only-unilateral edges would strand clusters.
  const kept = new Map<string, { source: string; target: string }>();
  items.forEach((it, i) => {
    // Near-duplicates never become related edges, so they must not spend
    // selection slots either — otherwise a memory whose strongest pairs
    // are all near-dups would discard every slot and keep no related
    // neighbor at all.
    const best = [...relatedScore[i].entries()]
      .filter(([other]) => !nearDupPairs.has(pairKey(it.row.id, other)))
      .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
      .slice(0, RELATED_MAX_NEIGHBORS);
    for (const [other] of best) {
      kept.set(pairKey(it.row.id, other), {
        source: it.row.id,
        target: other,
      });
    }
  });
  for (const { source, target } of kept.values()) {
    edges.push({ source, target, type: "related" });
  }
  const present = new Set(items.map((it) => it.row.id));
  for (const { row } of items) {
    if (row.answer_ref !== null && present.has(row.answer_ref)) {
      edges.push({ source: row.id, target: row.answer_ref, type: "answer" });
    }
  }
  // Stored links (006) last, inside the same edge cap; dangling endpoints
  // (NULL after FK SET NULL) and links to capped-out nodes are skipped.
  for (const { links } of readCascadeLinks(cwd, opts)) {
    for (const l of links) {
      if (
        l.fromId !== null &&
        l.toId !== null &&
        present.has(l.fromId) &&
        present.has(l.toId)
      ) {
        edges.push({ source: l.fromId, target: l.toId, type: "link" });
      }
    }
  }
  return { nodes, edges: edges.slice(0, GRAPH_EDGE_CAP) };
}
