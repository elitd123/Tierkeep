import { forceX, forceY } from "d3-force-3d";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import ForceGraph2D, {
  type ForceGraphMethods,
  type LinkObject,
  type NodeObject,
} from "react-force-graph-2d";
import { api, type GraphData, type GraphLink, type GraphNode } from "../api";
import { DetailPanel } from "../components/DetailPanel";
import { ErrorState } from "../components/EmptyState";
import { ViewTitle } from "../components/ViewTitle";
import { useApi, useShortcut, useTheme } from "../hooks";
import {
  LINK_TYPES,
  linkColor,
  linkColors,
  shortId,
  TIER_ORDER,
  tierColors,
} from "../theme";

const HIT_RADIUS = 15;
// Smallest screen radius drawNode ever paints (its max(2, …) floor).
const MIN_DOT_SCREEN = 2;
const HIT_GRAPH_CAP = 20;

/**
 * Hit radius in graph units for a zoom level. The screen-space HIT_RADIUS
 * keeps targets comfortable when zoomed in; the graph-unit cap keeps an
 * invisible hit area from reaching far past its visible dot when zoomed
 * out — otherwise empty space near a cluster lights nodes nowhere near
 * the cursor. The floor keeps the reverse true as well: at extreme zoom
 * the cap would shrink inside the two-pixel dot, and clicking the visible
 * edge of a memory would read as empty space. Hover and click share this test. Dragging pans the whole canvas.
 */
function hitRadiusGraph(zoom: number): number {
  return Math.max(
    MIN_DOT_SCREEN / zoom,
    Math.min(HIT_RADIUS / zoom, HIT_GRAPH_CAP),
  );
}

type FGNode = NodeObject<GraphNode>;
type FGLink = LinkObject<GraphNode, GraphLink>;
type FGMethods = ForceGraphMethods<FGNode, FGLink>;

/** Link endpoints may be ids (before the lib mutates them) or node objects. */
function linkEnds(l: FGLink): [string, string] {
  const s = l.source as unknown;
  const t = l.target as unknown;
  return [
    typeof s === "object" && s !== null
      ? String((s as FGNode).id ?? "")
      : String(s ?? ""),
    typeof t === "object" && t !== null
      ? String((t as FGNode).id ?? "")
      : String(t ?? ""),
  ];
}

export default function Graph() {
  const { data, error, loading, reload } = useApi<GraphData>(
    () => api.graph(),
    [],
  );
  const fgRef = useRef<FGMethods | undefined>(undefined);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [selected, setSelected] = useState<GraphNode | null>(null);
  const initialFit = useRef(true);
  const [focusQuery, setFocusQuery] = useState("");
  const [focusMsg, setFocusMsg] = useState<string | null>(null);
  const { theme } = useTheme();
  const tcolors = tierColors(theme);
  const lcolors = linkColors(theme);
  const counts = useMemo(() => {
    const tiers = new Map<string, number>();
    const links = new Map<string, number>();
    for (const node of data?.nodes ?? [])
      tiers.set(node.tier, (tiers.get(node.tier) ?? 0) + 1);
    for (const link of data?.links ?? [])
      links.set(link.type, (links.get(link.type) ?? 0) + 1);
    return { tiers, links };
  }, [data]);
  const activeId = hoverId ?? selected?.id;
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width > 0 && r.height > 0)
        setSize({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Spread the layout like Obsidian's: labels are ~150px wide, so nodes
  // squeezed 20px apart by the default forces can never be read. Strong
  // repulsion plus longer links gives every memory room for its caption.
  useEffect(() => {
    const graph = fgRef.current;
    // The graph only mounts once the wrapper has a size — depending on
    // size.w keeps this from no-op'ing before the ref exists.
    if (!graph || !data || size.w === 0) return;
    // Center gravity is what makes the layout compact: memories with no
    // links have nothing holding them, so charge repulsion alone flings
    // them far past every cluster and the fit zoom collapses. forceX/forceY
    // pull singletons back toward the mass like Obsidian's center force.
    graph.d3Force("x", forceX(0).strength(0.09));
    graph.d3Force("y", forceY(0).strength(0.09));
    graph.d3Force("charge")?.strength(-160);
    graph.d3Force("link")?.distance(65);
    graph.d3ReheatSimulation();
  }, [data, size.w]);

  const neighbors = useMemo(() => {
    const set = new Set<string>();
    if (!activeId || !data) return set;
    for (const link of data.links) {
      if (link.source === activeId) set.add(link.target);
      if (link.target === activeId) set.add(link.source);
    }
    return set;
  }, [activeId, data]);

  // Copies: the force-graph lib mutates node/link objects in place.
  const graphData = useMemo(() => {
    if (!data) return { nodes: [] as FGNode[], links: [] as FGLink[] };
    return {
      nodes: data.nodes.map((n) => {
        const title = n.body.trim().replace(/\s+/g, " ") || shortId(n.id);
        return {
          ...n,
          caption: title.length > 24 ? `${title.slice(0, 23)}…` : title,
        };
      }),
      links: data.links.map((l) => ({ ...l })) as FGLink[],
    };
  }, [data]);

  // Fitting everything only felt cramped because repulsion without
  // gravity inflated the layout extent far beyond neighbor spacing. With
  // the compact layout the spacing-to-extent ratio is healthy at any
  // zoom, so the initial view can simply frame the whole graph — what
  // fits determines the zoom, and label density self-balances with it.
  const MAX_FIT_ZOOM = 3.5;
  function fit(duration: number) {
    const graph = fgRef.current;
    const bounds = graph?.getGraphBbox();
    if (!graph || !bounds) return;
    const { x, y } = bounds;
    const scale = Math.min(
      MAX_FIT_ZOOM,
      (size.w - 96) / (x[1] - x[0]),
      (size.h - 96) / (y[1] - y[0]),
    );
    graph.centerAt((x[0] + x[1]) / 2, (y[0] + y[1]) / 2, duration);
    graph.zoom(Math.max(0.05, scale), duration);
  }

  function inspectNode(node: FGNode) {
    initialFit.current = false;
    setSelected(node);
    setFocusMsg(null);
    fgRef.current?.centerAt(node.x, node.y, 300);
  }

  // One hit test for hover and clicks alike: the library's own hover
  // detection uses different timing and areas than the paint pass, which is
  // why hovering felt off — the tooltip, the cursor, and the click target
  // could all disagree. Everything below reads the same painted hit areas.
  function hitNodeAt(clientX: number, clientY: number): FGNode | null {
    const graph = fgRef.current;
    const wrap = wrapRef.current;
    if (!graph || !wrap) return null;
    const rect = wrap.getBoundingClientRect();
    const point = graph.screen2GraphCoords(
      clientX - rect.left,
      clientY - rect.top,
    );
    const radius = hitRadiusGraph(graph.zoom());
    // Nearest center wins any overlap: a pointer aimed at a visible dot
    // is almost always closest to that dot's center, while paint order is
    // arbitrary by data position.
    let best: FGNode | null = null;
    let bestDist = Infinity;
    for (const node of graphData.nodes) {
      if (node.x == null || node.y == null) continue;
      const dist = (point.x - node.x) ** 2 + (point.y - node.y) ** 2;
      if (dist <= radius * radius && dist < bestDist) {
        best = node;
        bestDist = dist;
      }
    }
    return best;
  }

  const press = useRef<{
    id: number;
    x: number;
    y: number;
    node: FGNode | null;
  } | null>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  function startPress(event: React.PointerEvent<HTMLDivElement>) {
    press.current = null;
    if (!fgRef.current || !event.isPrimary || event.button !== 0) return;
    initialFit.current = false;
    press.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      node: hitNodeAt(event.clientX, event.clientY),
    };
  }

  function cancelDrag(event: React.PointerEvent<HTMLDivElement>) {
    const start = press.current;
    if (!start) return;
    const tolerance = event.pointerType === "mouse" ? 0 : 4;
    if (
      event.pointerId !== start.id ||
      Math.hypot(event.clientX - start.x, event.clientY - start.y) > tolerance
    )
      press.current = null;
  }

  function isActiveLink(link: FGLink) {
    return activeId && linkEnds(link).includes(activeId);
  }

  // Labels paint in a second pass on an overlay canvas above the graph —
  // Obsidian's z-order — because drawing them inside nodeCanvasObject lets
  // every later-drawn node scribble its dot and edges over an earlier
  // node's caption. The node pass only collects candidates; the overlay
  // pass owns collision and painting. Reservations are in screen pixels.
  interface LabelCandidate {
    caption: string;
    color: string;
    active: boolean;
    neighbor: boolean;
    x: number;
    y: number;
    radius: number;
  }
  const frameLabels: LabelCandidate[] = [];
  const labelCanvasRef = useRef<HTMLCanvasElement>(null);

  function resetFrameLabels() {
    frameLabels.length = 0;
  }

  function paintLabels() {
    const canvas = labelCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || size.w === 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== size.w * dpr || canvas.height !== size.h * dpr) {
      canvas.width = size.w * dpr;
      canvas.height = size.h * dpr;
      canvas.style.width = `${size.w}px`;
      canvas.style.height = `${size.h}px`;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.w, size.h);
    const reserved: { x: number; y: number; width: number }[] = [];
    // Active first, then neighbors, then the rest: the one label the user
    // is actually reading must win its spot against every other candidate.
    const ordered = [...frameLabels].sort(
      (a, b) =>
        (a.active ? 0 : a.neighbor ? 1 : 2) -
        (b.active ? 0 : b.neighbor ? 1 : 2),
    );
    for (const cand of ordered) {
      const width = cand.caption.length * 7.3 + 8;
      const point = fgRef.current?.graph2ScreenCoords(cand.x, cand.y);
      if (
        !point ||
        point.x < 0 ||
        point.y < 0 ||
        point.x > size.w ||
        point.y > size.h
      ) {
        continue;
      }
      const left = Math.max(
        4,
        Math.min(point.x - width / 2, size.w - width - 4),
      );
      const baseline =
        point.y + cand.radius + 20 > size.h - 5
          ? -cand.radius - 12
          : cand.radius + 20;
      const top = point.y + baseline;
      if (
        !cand.active &&
        reserved.some(
          (label) =>
            Math.abs(top - label.y) < 17 &&
            left < label.x + label.width + 8 &&
            left + width + 8 > label.x,
        )
      ) {
        continue;
      }
      reserved.push({ x: left, y: top, width });
      ctx.font = '12px "JetBrains Mono", monospace';
      ctx.textAlign = "center";
      ctx.lineWidth = 3;
      ctx.strokeStyle = theme === "light" ? "#fff" : "#0d1420";
      ctx.fillStyle = cand.active
        ? cand.color
        : theme === "light"
          ? "#263850"
          : "#c7d4e6";
      const cx = left + width / 2;
      ctx.strokeText(cand.caption, cx, top);
      ctx.fillText(cand.caption, cx, top);
    }
  }
  function drawNode(
    node: FGNode,
    ctx: CanvasRenderingContext2D,
    scale: number,
  ) {
    const { x = 0, y = 0 } = node;
    const active = node.id === activeId;
    const neighbor = neighbors.has(node.id);
    const color = tcolors[node.tier];
    const radius = Math.min(
      12,
      Math.max(2, (3 + Math.log1p(node.useCount) * 0.55) * Math.sqrt(scale)),
    );
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1 / scale, 1 / scale);
    if (activeId && !active && !neighbor) ctx.globalAlpha = 0.25;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, 2 * Math.PI);
    ctx.fill();
    if (active || node.id === selected?.id) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(0, 0, radius + 4, 0, 2 * Math.PI);
      ctx.stroke();
    }
    // Obsidian's rule: hover reveals the neighborhood's labels; with no
    // hover, labels appear once zoomed in enough to read them. The fit
    // zoom makes this self-balancing — small graphs open labeled, large
    // ones open clean and reveal detail as you zoom in. Painting happens
    // in the overlay pass so nothing draws over the text.
    if (active || neighbor || (!activeId && scale >= 1)) {
      frameLabels.push({
        caption: node.caption,
        color,
        active,
        neighbor,
        x,
        y,
        radius,
      });
    }
    ctx.restore();
  }

  const onFocusSubmit = (e: FormEvent) => {
    e.preventDefault();
    const q = focusQuery.trim().toLowerCase();
    if (!q) return;
    const hit = graphData.nodes.find(
      (n) =>
        (q.length >= 4 && String(n.id).toLowerCase().startsWith(q)) ||
        n.body.toLowerCase().includes(q),
    );
    if (hit) {
      search.current?.blur();
      inspectNode(hit);
      setHoverId(null);
      const graph = fgRef.current;
      if (graph && graph.zoom() < 2) graph.zoom(2, 300);
      setFocusMsg(`focused ${shortId(String(hit.id))}`);
    } else {
      setFocusMsg("no node matched");
    }
  };

  // The readout replaces the floating tooltip: a stable terminal-style line
  // anchored to the graph frame, so hovering never janks or occludes nodes.
  const readoutNode = useMemo(() => {
    if (!data) return null;
    const id = hoverId ?? selected?.id;
    if (!id) return null;
    return data.nodes.find((n) => n.id === id) ?? null;
  }, [data, hoverId, selected]);

  const search = useRef<HTMLInputElement>(null);
  function closeDetail() {
    setSelected(null);
    setHoverId(null);
    setFocusMsg(null);
  }
  useShortcut((key, event) => {
    if (key === "escape") closeDetail();
    if (key === "/" && search.current) {
      event.preventDefault();
      search.current.focus();
    }
  });

  function zoom(scale: number) {
    const fg = fgRef.current;
    if (!fg) return;
    initialFit.current = false;
    fg.zoom(fg.zoom() * scale, 200);
  }

  const header = (
    <header className="view-head">
      <ViewTitle>Graph</ViewTitle>
      {data && (
        <span>
          {data.nodes.length.toLocaleString()} nodes /{" "}
          {data.links.length.toLocaleString()} connections
        </span>
      )}
    </header>
  );

  return (
    <>
      {header}

      <div className="workspace">
        <section className="panel">
          <div className="panel-head">
            <h2>Connection graph</h2>
            {data && data.nodes.length > 0 && (
              <form
                onSubmit={onFocusSubmit}
                className="flex flex-wrap items-center gap-2"
              >
                <span role="status">{focusMsg}</span>
                <label className="flex items-center gap-2">
                  [/]
                  <input
                    aria-label="Focus node by ID or text"
                    ref={search}
                    value={focusQuery}
                    onChange={(e) => {
                      setFocusQuery(e.target.value);
                      setFocusMsg(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") e.currentTarget.blur();
                    }}
                    placeholder="Focus by ID or text"
                    className="w-44 text-ink placeholder:text-dim"
                  />
                </label>
              </form>
            )}
          </div>
          <div
            ref={wrapRef}
            className="relative h-[clamp(360px,60dvh,740px)] overflow-hidden"
            style={{ cursor: hoverId ? "pointer" : "grab" }}
            onPointerDownCapture={startPress}
            onPointerMoveCapture={(event) => {
              cancelDrag(event);
              if (event.isPrimary) {
                lastPointer.current = { x: event.clientX, y: event.clientY };
                setHoverId(hitNodeAt(event.clientX, event.clientY)?.id ?? null);
              }
            }}
            onPointerLeave={() => {
              press.current = null;
              lastPointer.current = null;
              setHoverId(null);
            }}
            onPointerCancel={() => {
              press.current = null;
            }}
            onPointerUpCapture={(event) => {
              cancelDrag(event);
              const start = press.current;
              press.current = null;
              if (!start || event.button !== 0) return;
              if (start.node) inspectNode(start.node);
              else closeDetail();
            }}
            onWheelCapture={() => {
              initialFit.current = false;
              // Wheel zoom moves every node while the pointer stays put, so
              // the hover state computed before the zoom is stale: the
              // readout could name a memory the cursor no longer touches,
              // and the next click would close it seemingly at random.
              // Re-test once the library has applied the new transform.
              const pos = lastPointer.current;
              if (!pos) return;
              requestAnimationFrame(() => {
                setHoverId(hitNodeAt(pos.x, pos.y)?.id ?? null);
              });
            }}
          >
            {data && data.nodes.length > 0 && size.w > 0 && (
              <>
                <ForceGraph2D<GraphNode, GraphLink>
                  ref={fgRef}
                  width={size.w}
                  height={size.h}
                  graphData={graphData}
                  warmupTicks={50}
                  cooldownTicks={160}
                  minZoom={0.05}
                  maxZoom={16}
                  onEngineStop={() => {
                    if (initialFit.current) {
                      initialFit.current = false;
                      fit(250);
                    }
                  }}
                  onRenderFramePre={resetFrameLabels}
                  onRenderFramePost={paintLabels}
                  nodeCanvasObject={drawNode}
                  enableNodeDrag={false}
                  enablePointerInteraction={false}
                  linkColor={(link) => {
                    if (!activeId || isActiveLink(link))
                      return linkColor(link.type, theme);
                    return theme === "light" ? "#17273820" : "#94a3b826";
                  }}
                  linkWidth={(link) => (isActiveLink(link) ? 2.5 : 1)}
                />
                <canvas
                  ref={labelCanvasRef}
                  className="pointer-events-none absolute inset-0"
                />
              </>
            )}

            {loading && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-bg/60 backdrop-blur-sm">
                <div className="h-8 w-8 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
                <div className="text-xs text-dim">loading graph…</div>
              </div>
            )}

            {error !== null && !loading && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-bg/60 p-6 backdrop-blur-sm">
                <ErrorState message={error} onRetry={reload} />
              </div>
            )}

            {data && !data.nodes.length && (
              <p className="absolute inset-0 grid place-items-center text-dim">
                No memories to graph.
              </p>
            )}

            {data !== null && data.nodes.length > 0 && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 truncate px-3 py-1.5 font-mono text-xs">
                {readoutNode ? (
                  <>
                    <span style={{ color: tcolors[readoutNode.tier] }}>●</span>{" "}
                    {readoutNode.tier} · {readoutNode.kind} ·{" "}
                    {shortId(String(readoutNode.id))} · uses{" "}
                    {readoutNode.useCount}
                    <span className="text-dim"> ─ </span>
                    {readoutNode.body.replace(/\s+/g, " ").trim()}
                  </>
                ) : (
                  <span className="text-dim">
                    hover inspects a memory · click pins it · drag pans · scroll
                    zooms
                  </span>
                )}
              </div>
            )}
          </div>
          {data && (
            <div className="flex flex-wrap items-center gap-4 border-t border-line p-4 text-xs">
              {TIER_ORDER.map((t) => (
                <span key={t} style={{ color: tcolors[t] }}>
                  ■ {t} {counts.tiers.get(t) ?? 0}
                </span>
              ))}
              <details className="relative text-dim">
                <summary className="cursor-pointer">Links</summary>
                <div className="panel absolute bottom-full z-10 p-3">
                  {LINK_TYPES.map((type) => (
                    <div key={type} className="whitespace-nowrap">
                      <span style={{ color: lcolors[type] }}>━━</span> {type}{" "}
                      {counts.links.get(type) ?? 0}
                    </div>
                  ))}
                </div>
              </details>
              {data.nodes.length > 0 && (
                <div className="ml-auto flex gap-4 text-dim">
                  <button
                    type="button"
                    aria-label="Zoom out"
                    onClick={() => zoom(0.8)}
                  >
                    [−]
                  </button>
                  <button
                    type="button"
                    aria-label="Zoom in"
                    onClick={() => zoom(1.25)}
                  >
                    [+]
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      closeDetail();
                      fit(300);
                    }}
                  >
                    [Reset]
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
        {selected && (
          <DetailPanel
            key={`${selected.tier}:${selected.id}`}
            title="Selected node"
            memory={selected}
            onClose={closeDetail}
          />
        )}
      </div>
    </>
  );
}
