import { useMemo } from "react";
import { api } from "../api";
import { ActivityChart } from "../components/ActivityChart";
import { ErrorState } from "../components/EmptyState";
import { SkeletonChart } from "../components/Skeletons";
import { ViewTitle } from "../components/ViewTitle";
import { useApi, useShortcut, useTheme } from "../hooks";
import { formatTs, pct, shortId, TIER_ORDER, tierColors } from "../theme";

function Meter({ value, max }: { value: number; max: number }) {
  return (
    <div className="meter" aria-hidden="true">
      <span style={{ width: max ? `${(value / max) * 100}%` : "0%" }} />
    </div>
  );
}

function age(created: string, now: Date) {
  const minutes = Math.max(
    0,
    Math.floor((now.getTime() - Date.parse(created)) / 60000),
  );
  if (!Number.isFinite(minutes)) return "—";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

export default function Overview({ browse }: { browse: () => void }) {
  const { theme } = useTheme();
  const colors = tierColors(theme);
  const { data, error, loading, reload } = useApi(api.overview, []);
  const stats = data?.stats;
  const recent = data?.recent ?? [];

  const kindData = useMemo(
    () =>
      Object.entries(stats?.byKind ?? {})
        .map(([kind, count]) => ({ kind, count }))
        .sort((a, b) => b.count - a.count),
    [stats],
  );

  useShortcut((key, event) => {
    if (key === "r" && !event.repeat) reload();
  });
  const top = kindData[0];
  const metrics = stats
    ? [
        [
          "Total memories",
          stats.total.toLocaleString(),
          TIER_ORDER.filter((t) => stats.byTier[t] > 0).length +
            " tiers with data",
        ],
        [
          "Never used",
          stats.neverUsed,
          stats.total
            ? `${pct(stats.neverUsed / stats.total)} of total`
            : "No memories",
        ],
        [
          "Open questions",
          stats.questionsOpen,
          `of ${stats.byKind.question ?? 0} questions`,
        ],
        [
          "Scope mismatch",
          pct(stats.placement.rate),
          stats.placement.mismatched +
            " / " +
            stats.placement.decided +
            " scoped",
        ],
        [
          "Near duplicates",
          pct(stats.nearDup.rate),
          `${stats.nearDup.duplicates} / ${stats.nearDup.pairs} pairs`,
        ],
        ["Top kind", top?.count ?? 0, top?.kind ?? "None"],
      ]
    : [];
  return (
    <>
      <header className="view-head">
        <ViewTitle>Overview</ViewTitle>
        <div className="flex flex-wrap gap-x-6">
          {data && (
            <span>
              Last updated {data.updated.toISOString().slice(11, 19)} UTC
            </span>
          )}
          <button type="button" onClick={reload} disabled={loading}>
            [R] Refresh
          </button>
        </div>
      </header>
      {loading ? (
        <SkeletonChart />
      ) : error !== null ? (
        <ErrorState message={error} onRetry={reload} />
      ) : (
        stats &&
        data && (
          <>
            <dl className="metrics">
              {metrics.map(([label, value, sub]) => (
                <div
                  className="metric"
                  key={label}
                  title={
                    label === "Near duplicates"
                      ? `Jaccard threshold ${stats.nearDup.threshold}`
                      : undefined
                  }
                >
                  <dt>{label}</dt>
                  <dd>
                    {value}
                    <span>{sub}</span>
                  </dd>
                </div>
              ))}
            </dl>
            <div className="summary-row">
              <section className="panel">
                <div className="panel-head">
                  <h2>Capture activity</h2>Last 30 days / UTC
                </div>
                <div className="px-4 pt-5 pb-3">
                  <ActivityChart days={data.daily} />
                </div>
              </section>
              <section className="panel">
                <div className="panel-head">
                  <h2>Tier cascade</h2>
                  {stats.total.toLocaleString()} memories
                </div>
                <div className="grid gap-4 px-5 py-4">
                  {TIER_ORDER.map((t) => {
                    const count = stats.byTier[t] ?? 0;
                    return (
                      <div key={t} style={{ color: colors[t] }}>
                        <div className="mb-2 flex gap-4">
                          <strong className="mr-auto">{t}</strong>
                          <span className="text-ink">{count}</span>
                          <span className="w-10 text-right text-dim">
                            {stats.total
                              ? Math.round((count / stats.total) * 100)
                              : 0}
                            %
                          </span>
                        </div>
                        <Meter value={count} max={stats.total} />
                      </div>
                    );
                  })}
                </div>
              </section>
            </div>
            <div className="summary-row reverse">
              <section className="panel">
                <div className="panel-head">
                  <h2>Memory kinds</h2>
                  {kindData.length} kinds
                </div>
                <div className="grid gap-3 p-5">
                  {!top && <p className="text-dim">No memories yet.</p>}
                  {kindData.map(({ kind, count }) => (
                    <div
                      key={kind}
                      className="grid grid-cols-[11ch_1fr_auto] items-center gap-3 text-accent"
                    >
                      <span className="text-ink">{kind}</span>
                      <Meter value={count} max={top.count} />
                      <span className="min-w-[4ch] text-right text-dim">
                        {count}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
              <section className="panel">
                <div className="panel-head">
                  <h2>Recent memories</h2>
                  <button type="button" onClick={browse}>
                    [2] Browse all
                  </button>
                </div>
                <div className="px-4">
                  {!recent.length && (
                    <p className="py-5 text-dim">No recent memories.</p>
                  )}
                  {recent.map((m) => (
                    <div className="recent" key={m.tier + m.id}>
                      <span className="id text-dim">{shortId(m.id)}</span>
                      <span style={{ color: colors[m.tier] }}>{m.tier}</span>
                      <span className="kind text-dim">{m.kind}</span>
                      <span className="truncate" title={m.body}>
                        {m.body}
                      </span>
                      <time
                        className="text-right text-xs text-dim"
                        title={formatTs(m.createdAt)}
                      >
                        {age(m.createdAt, data.updated)}
                      </time>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          </>
        )
      )}
    </>
  );
}
