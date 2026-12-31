import { type CSSProperties, lazy, Suspense, useState } from "react";
import { GREETING_ART } from "../../src/ui/brand";
import { VERSION } from "../../src/version";
import { api } from "./api";
import { useApi, useShortcut, useTheme } from "./hooks";
import Overview from "./pages/Overview";
import { tierColors } from "./theme";

const Graph = lazy(() => import("./pages/Graph"));
const Memories = lazy(() => import("./pages/Memories"));

const views = ["Overview", "Memories", "Graph"] as const;
type View = (typeof views)[number];
const hints = {
  Overview: "[R] Refresh    [1-3] Switch view",
  Memories: "[/] Search    [J/K] Move    [Enter] Inspect    [Esc] Close",
  Graph: "Drag to pan    Scroll to zoom    Click to inspect",
};

export default function App() {
  const [page, setPage] = useState<View>("Overview");
  const { theme, toggle } = useTheme();
  const colors = tierColors(theme);
  const root = useApi(() => api.root(), []);
  const update = useApi(() => api.update(), []);
  const path = root.data?.root || root.data?.cwd || undefined;
  const navigate = (next: View) => {
    setPage(next);
    window.scrollTo(0, 0);
  };
  useShortcut((key, event) => {
    if (event.repeat) return;
    if (key === "d") toggle();
    if (["1", "2", "3"].includes(key)) navigate(views[Number(key) - 1]);
  });
  return (
    <div className="shell" style={{ "--accent": colors.repo } as CSSProperties}>
      <header className="border-b border-line">
        <div className="wrap command-bar">
          <button
            type="button"
            aria-label="Tierkeep overview"
            onClick={() => navigate("Overview")}
          >
            <pre aria-hidden="true" className="wordmark">
              {GREETING_ART.join("\n")}
            </pre>
          </button>
          <nav aria-label="Dashboard">
            {views.map((view, i) => (
              <button
                type="button"
                key={view}
                aria-current={view === page ? "page" : undefined}
                onClick={() => navigate(view)}
              >
                <span>[{i + 1}]</span> {view}
              </button>
            ))}
          </nav>
          <div className="ml-auto flex min-w-0 items-center gap-5 text-dim">
            <span className="hidden truncate lg:block" title={path}>
              {path}
            </span>
            {update.data?.updateAvailable && (
              <span
                className="update-chip"
                title={`update ${update.data.current} → ${update.data.latest} — run: tierkeep update`}
              >
                ↑ {update.data.latest}
              </span>
            )}
            <span
              className="local"
              title={root.data?.tiers
                .map((t) => `${t.tier} ${t.dir}`)
                .join("\n")}
            >
              LOCAL
            </span>
            <button
              type="button"
              className="border-l border-line pl-4 text-base"
              onClick={toggle}
              aria-label={theme === "dark" ? "Light mode" : "Dark mode"}
              title="Toggle theme"
            >
              [D]
            </button>
          </div>
        </div>
      </header>
      <main className="wrap">
        {page === "Overview" && (
          <Overview browse={() => navigate("Memories")} />
        )}
        <Suspense
          fallback={
            <p role="status" className="py-6 text-dim">
              Loading {page}…
            </p>
          }
        >
          {page === "Memories" && <Memories />}
          {page === "Graph" && <Graph />}
        </Suspense>
      </main>
      <footer className="border-t border-line bg-panel text-dim">
        <div className="wrap flex flex-wrap items-center gap-x-8 gap-y-2 py-4 text-xs sm:text-[13px]">
          <span className="mr-auto whitespace-pre-wrap">{hints[page]}</span>
          <button type="button" onClick={toggle}>
            [D] Toggle theme
          </button>
          <span className="text-accent">tierkeep v{VERSION}</span>
        </div>
      </footer>
    </div>
  );
}
