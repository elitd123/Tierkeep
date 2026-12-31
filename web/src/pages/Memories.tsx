import { useMemo, useRef, useState } from "react";
import {
  api,
  KINDS,
  type SearchHit,
  type SearchResponse,
  TIERS,
  type Tier,
} from "../api";
import { DetailPanel } from "../components/DetailPanel";
import { EmptyState, ErrorState } from "../components/EmptyState";
import { SkeletonList } from "../components/Skeletons";
import { ViewTitle } from "../components/ViewTitle";
import { useApi, useDebounced, useShortcut, useTheme } from "../hooks";
import { shortId, tierColors } from "../theme";

export default function Memories() {
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 300);
  const [tierFilter, setTierFilter] = useState<Tier | "all">("all");
  const [kindFilter, setKindFilter] = useState("all");
  const [selected, setSelected] = useState<SearchHit | null>(null);
  const { theme } = useTheme();
  const tcolors = tierColors(theme);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const searching = debounced.trim().length > 0;

  const { data, error, loading, reload } = useApi<SearchResponse>(() => {
    const q = debounced.trim();
    if (q) return api.search(q, 100);
    return api.memories().then((ms) => ({
      query: "",
      k: ms.length,
      results: [...ms]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((m) => ({
          ...m,
          itemType: "memory" as const,
          rank: 0,
          excerpt: m.body.slice(0, 220),
        })),
    }));
  }, [debounced]);

  const results = useMemo(() => data?.results ?? [], [data]);

  const kinds = useMemo(() => {
    const present = new Set(results.map((r) => r.kind));
    const ordered = [...KINDS];
    if (kindFilter !== "all") present.add(kindFilter);
    for (const k of present) if (!ordered.includes(k)) ordered.push(k);
    return ordered;
  }, [results, kindFilter]);

  const filtered = useMemo(
    () =>
      results.filter(
        (r) =>
          (tierFilter === "all" || r.tier === tierFilter) &&
          (kindFilter === "all" || r.kind === kindFilter),
      ),
    [results, tierFilter, kindFilter],
  );

  useShortcut((key, event) => {
    if (key === "/") {
      event.preventDefault();
      search.current?.focus();
    }
    if (key === "escape") setSelected(null);
    if (event.target instanceof Element && event.target.closest(".inspector"))
      return;
    const step = { j: 1, k: -1, arrowdown: 1, arrowup: -1 }[key];
    if (!step || !list.current) return;
    const rows = Array.from(list.current.querySelectorAll("button"));
    if (!rows.length) return;
    event.preventDefault();
    const index =
      document.activeElement instanceof HTMLButtonElement
        ? rows.indexOf(document.activeElement)
        : -1;
    const next =
      index < 0
        ? step > 0
          ? 0
          : rows.length - 1
        : Math.min(rows.length - 1, Math.max(0, index + step));
    rows[next].focus();
  });
  return (
    <>
      <header className="view-head">
        <ViewTitle>Memories</ViewTitle>
        <span aria-live="polite">
          {filtered.length.toLocaleString()} of{" "}
          {results.length.toLocaleString()} results /{" "}
          {tierFilter === "all" ? "All tiers" : tierFilter}
        </span>
      </header>
      <div className="workspace">
        <section className="panel">
          <div className="panel-head">
            <h2>Memory index</h2>
            {searching ? "Ranked results" : "Newest first"}
          </div>
          <div className="p-4">
            <label className="search">
              <span className="text-accent">/</span>
              <input
                aria-label="Search memories"
                type="search"
                ref={search}
                value={query}
                placeholder="Search memories…"
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSelected(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") e.currentTarget.blur();
                  if (e.key === "ArrowDown" || e.key === "Enter") {
                    e.preventDefault();
                    list.current?.querySelector("button")?.focus();
                  }
                }}
              />
            </label>
            <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2">
              {(["all", ...TIERS] as const).map((t) => {
                const label = t === "all" ? "all tiers" : t;
                return (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={tierFilter === t}
                    style={{ color: t === "all" ? tcolors.repo : tcolors[t] }}
                    onClick={() => {
                      setTierFilter(t);
                      setSelected(null);
                    }}
                  >
                    {tierFilter === t ? `[${label}]` : label}
                  </button>
                );
              })}
              <select
                aria-label="Filter by kind"
                className="ml-auto bg-panel text-dim"
                value={kindFilter}
                onChange={(e) => {
                  setKindFilter(e.target.value);
                  setSelected(null);
                }}
              >
                <option value="all">all kinds</option>
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="index-row text-xs uppercase text-dim">
            <span>ID</span>
            <span>Tier</span>
            <span>Kind</span>
            <span className="hidden min-[781px]:block">Memory</span>
            <span className="text-right">{searching ? "Rank" : "Uses"}</span>
          </div>
          <div ref={list} className="max-h-[60dvh] overflow-auto">
            {loading || (query.trim() !== data?.query && error === null) ? (
              <SkeletonList rows={8} />
            ) : error !== null ? (
              <ErrorState message={error} onRetry={reload} />
            ) : filtered.length === 0 ? (
              <EmptyState
                title="No matching memories"
                hint="Try a different query or clear the filters."
              />
            ) : (
              filtered.map((hit) => (
                <button
                  className="index-row"
                  type="button"
                  key={hit.tier + hit.id}
                  aria-pressed={selected === hit}
                  onClick={() => setSelected(hit)}
                >
                  <span
                    className={selected === hit ? "text-accent" : "text-dim"}
                  >
                    {shortId(hit.id)}
                  </span>
                  <span style={{ color: tcolors[hit.tier] }}>{hit.tier}</span>
                  <span className="truncate text-dim">{hit.kind}</span>
                  <span className="excerpt truncate">
                    {hit.excerpt || hit.body}
                  </span>
                  <span
                    className="text-right text-dim"
                    title={`Uses ${hit.useCount}`}
                  >
                    {searching ? hit.rank.toFixed(3) : hit.useCount}
                  </span>
                </button>
              ))
            )}
          </div>
        </section>
        {selected && (
          <DetailPanel
            key={`${selected.tier}:${selected.id}`}
            memory={selected}
            rank={searching ? selected.rank : undefined}
            onClose={() => setSelected(null)}
          />
        )}
      </div>
    </>
  );
}
