/**
 * Typed client for the `tkeep serve` JSON API. All requests are same-origin;
 * the dev server proxies /api -> http://127.0.0.1:4377 (see vite.config.ts).
 *
 * The backend serializes rows in camelCase; the normalizers below also accept
 * the raw snake_case column names so the UI keeps working if the payload shape
 * shifts. Memory bodies are untrusted: they are only ever rendered as React
 * text nodes, never as HTML.
 */

export type Tier = "repo" | "tree" | "user";
export const TIERS: readonly Tier[] = ["repo", "tree", "user"];

export const KINDS: readonly string[] = [
  "decision",
  "question",
  "interest",
  "fact",
  "solution",
  "preference",
];

export interface Memory {
  id: string;
  tier: Tier;
  kind: string;
  body: string;
  useCount: number;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  reviewState: string;
  origin: string;
  questionStatus: string | null;
  answerRef: string | null;
  supersedes: string | null;
  requestedTier: string | null;
  /** Parsed provenance JSON (object) when the backend sends an object, the raw
   * string when it sends text, or the parsed value of a JSON string. */
  provenance: unknown;
  sources: unknown;
}

export interface SearchHit extends Memory {
  itemType: "memory" | "raw_source";
  path?: string;
  rank: number;
  excerpt: string;
}

export interface SearchResponse {
  query: string;
  k: number;
  results: SearchHit[];
}

export interface PlacementStats {
  decided: number;
  mismatched: number;
  rate: number | null;
}

export interface NearDupStats {
  threshold: number;
  pairs: number;
  duplicates: number;
  rate: number | null;
}

export interface Stats {
  total: number;
  byTier: Record<string, number>;
  byKind: Record<string, number>;
  neverUsed: number;
  questionsOpen: number;
  placement: PlacementStats;
  nearDup: NearDupStats;
}

export interface GraphNode extends Memory {
  x?: number;
  y?: number;
  z?: number;
}

export type GraphEdgeType =
  | "near-dup"
  | "related"
  | "session"
  | "answer"
  | "link";

export interface GraphLink {
  source: string;
  target: string;
  type: GraphEdgeType;
}

export interface GraphData {
  nodes: GraphNode[];
  links: GraphLink[];
}

export interface RootTierInfo {
  tier: Tier;
  dir: string;
  storeFile?: string;
  count?: number;
}

export interface RootInfo {
  root: string;
  cwd: string | null;
  tiers: RootTierInfo[];
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, path: string, detail: string) {
    super(`GET ${path} -> ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "ApiError";
    this.status = status;
  }
}

// Tolerant normalizer over untrusted API JSON: accept camelCase or snake_case.
// biome-ignore lint/suspicious/noExplicitAny: callers cast the picked value to its field type
type Raw = Record<string, any>;

// biome-ignore lint/suspicious/noExplicitAny: see Raw above
function pick(raw: Raw, camel: string, snake: string): any {
  return raw[camel] ?? raw[snake];
}

function parseJsonMaybe(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function asMemory(raw: Raw): Memory {
  // /api/search items carry the full body in `excerpt`; /api/memories and
  // /api/graph nodes carry a sanitized excerpt only — fall back to it.
  const body: string = String(raw.body ?? raw.excerpt ?? "");
  return {
    id: String(raw.id ?? ""),
    tier: (pick(raw, "tier", "tier") ?? "repo") as Tier,
    kind: String(raw.kind ?? "fact"),
    body,
    useCount: Number(pick(raw, "useCount", "use_count") ?? 0),
    createdAt: String(pick(raw, "createdAt", "created_at") ?? ""),
    updatedAt: String(pick(raw, "updatedAt", "updated_at") ?? ""),
    lastUsedAt: pick(raw, "lastUsedAt", "last_used_at") ?? null,
    reviewState: String(
      pick(raw, "reviewState", "review_state") ?? "candidate",
    ),
    origin: String(raw.origin ?? "cli"),
    questionStatus: pick(raw, "questionStatus", "question_status") ?? null,
    answerRef: pick(raw, "answerRef", "answer_ref") ?? null,
    supersedes: raw.supersedes ?? null,
    requestedTier: pick(raw, "requestedTier", "requested_tier") ?? null,
    provenance: parseJsonMaybe(pick(raw, "provenance", "provenance")),
    sources: parseJsonMaybe(raw.sources ?? null),
  };
}

function asRate(n: unknown, d: unknown): number | null {
  const num = Number(n);
  const den = Number(d);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return num / den;
}

export function asStats(raw: Raw): Stats {
  const placementRaw: Raw = raw.placement ?? {};
  const nearRaw: Raw = raw.nearDup ?? raw.cross_tier_near_duplicates ?? {};
  const byTierRaw: Raw = pick(raw, "byTier", "by_tier") ?? {};
  const byKindRaw: Raw = pick(raw, "byKind", "by_kind") ?? {};
  const byTier: Record<string, number> = {};
  for (const t of TIERS) byTier[t] = Number(byTierRaw[t] ?? 0);
  for (const [k, v] of Object.entries(byTierRaw)) {
    if (!(k in byTier)) byTier[k] = Number(v);
  }
  const byKind: Record<string, number> = {};
  for (const [k, v] of Object.entries(byKindRaw)) byKind[k] = Number(v);
  const decided = Number(raw.decided ?? placementRaw.decided ?? 0);
  const mismatched = Number(raw.mismatched ?? placementRaw.mismatched ?? 0);
  const pairs = Number(raw.crossPairs ?? nearRaw.pairs ?? 0);
  const duplicates = Number(raw.crossDupes ?? nearRaw.duplicates ?? 0);
  return {
    total: Number(raw.total ?? 0),
    byTier,
    byKind,
    neverUsed: Number(pick(raw, "neverUsed", "never_used") ?? 0),
    questionsOpen: Number(pick(raw, "questionsOpen", "questions_open") ?? 0),
    placement: {
      decided,
      mismatched,
      rate:
        placementRaw.rate !== undefined && placementRaw.rate !== null
          ? Number(placementRaw.rate)
          : asRate(mismatched, decided),
    },
    nearDup: {
      threshold: Number(nearRaw.threshold ?? 0.8),
      pairs,
      duplicates,
      rate:
        nearRaw.rate !== undefined && nearRaw.rate !== null
          ? Number(nearRaw.rate)
          : asRate(duplicates, pairs),
    },
  };
}

export function asSearch(raw: Raw, query: string, k: number): SearchResponse {
  const list: Raw[] = Array.isArray(raw)
    ? raw
    : (raw.results ?? raw.items ?? []);
  const results: SearchHit[] = list.map((item) => {
    const mem = asMemory(item);
    const body = mem.body;
    const rawSource = item.item_type === "raw_source";
    return {
      ...mem,
      kind: rawSource ? "source" : mem.kind,
      itemType: rawSource ? "raw_source" : "memory",
      path: typeof item.path === "string" ? item.path : undefined,
      rank: Number(item.rank ?? 0),
      excerpt: String(item.excerpt ?? body.slice(0, 220)),
    };
  });
  return { query, k, results };
}

export function asGraph(raw: Raw): GraphData {
  const nodes: GraphNode[] = (Array.isArray(raw) ? raw : (raw.nodes ?? [])).map(
    (n: Raw) => asMemory(n) as GraphNode,
  );
  const links: GraphLink[] = (raw.links ?? raw.edges ?? []).map((l: Raw) => ({
    source: String(typeof l.source === "object" ? l.source.id : l.source),
    target: String(typeof l.target === "object" ? l.target.id : l.target),
    type: String(l.type ?? l.kind ?? "session") as GraphEdgeType,
  }));
  return { nodes, links };
}

export function asRoot(raw: Raw): RootInfo {
  const tiers: RootTierInfo[] = (raw.tiers ?? []).map((t: Raw) => ({
    tier: (t.tier ?? "repo") as Tier,
    dir: String(t.dir ?? ""),
    ...((t.storeFile ?? t.store_file)
      ? { storeFile: String(t.storeFile ?? t.store_file) }
      : {}),
    ...(t.count !== undefined ? { count: Number(t.count) } : {}),
  }));
  return {
    root: String(raw.root ?? raw.dir ?? raw.cwd ?? ""),
    cwd: raw.cwd ?? null,
    tiers,
  };
}

async function get<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { headers: { Accept: "application/json" } });
  } catch (err) {
    throw new ApiError(
      0,
      path,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.text()).slice(0, 300);
    } catch {
      /* keep empty */
    }
    throw new ApiError(res.status, path, detail);
  }
  return (await res.json()) as T;
}

export interface UpdateInfo {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  error: string | null;
}

export const api = {
  root: () => get<Raw>("/api/root").then(asRoot),
  update: () => get<UpdateInfo>("/api/update"),
  memories: () =>
    get<Raw>("/api/memories").then((raw): Memory[] => {
      const list: Raw[] = Array.isArray(raw)
        ? raw
        : (raw.memories ?? raw.items ?? []);
      return list.map((r) => asMemory(r));
    }),
  search: (q: string, k = 50) =>
    get<Raw>(`/api/search?q=${encodeURIComponent(q)}&k=${k}`).then((raw) =>
      asSearch(raw, q, k),
    ),
  context: (q: string) => get<Raw>(`/api/context?q=${encodeURIComponent(q)}`),
  overview: async () => {
    const data = await get<{
      stats: Raw;
      updated: string;
      recent: Raw[];
      daily: { day: string; count: number }[];
    }>("/api/overview");
    return {
      stats: asStats(data.stats),
      updated: new Date(data.updated),
      recent: data.recent.map(asMemory),
      daily: data.daily,
    };
  },
  graph: () => get<Raw>("/api/graph").then(asGraph),
};
