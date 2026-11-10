import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { deleteMetric, fetchMetrics, type Metric, reorderMetrics } from "../api/metrics";
import { mapUrl } from "../lib/rulesets";
import { MapModal } from "../maps/MapModal";
import type { PoolMode } from "../types";
import { type CtxMapInfo, ctxMenuStyle, type OnMapContext } from "../ui/ctxmenu";
import { MetricBuilder } from "./MetricBuilder";
import { MetricCard } from "./MetricCard";

/** Metrics tab: user-defined metrics as milestones + optional evolution. */
export function MetricsView({
  onMissingMaps,
  ruleset = 0,
}: {
  onMissingMaps: (
    /** one metric, or several (union of what is left for each) */
    ids: number[],
    name: string,
    matching: boolean,
    ruleset?: number,
    pool?: PoolMode
  ) => void;
  ruleset?: number;
}) {
  const qc = useQueryClient();
  const [gran, setGran] = useState<"month" | "day">("month");
  // metrics ticked for a combined list. Reset on ruleset change: the tab only
  // ever shows one mode's metrics, a leftover selection would be invisible.
  const [picked, setPicked] = useState<number[]>([]);
  useEffect(() => setPicked([]), [ruleset]);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [editing, setEditing] = useState<Metric | null>(null);
  const { data, isLoading, isFetching, error } = useQuery({
    queryKey: ["metrics", gran],
    queryFn: () => fetchMetrics(gran),
    refetchInterval: 60_000,
  });
  // A metric is evaluated server-side over the whole score history: after
  // saving one, the builder closes and the grid stays unchanged for a few
  // seconds. Without a placeholder it looks like the save did nothing.
  const [pendingCard, setPendingCard] = useState(false);
  useEffect(() => {
    if (!isFetching) setPendingCard(false);
  }, [isFetching]);
  const del = useMutation({
    mutationFn: deleteMetric,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["metrics"] }),
  });
  const reorder = useMutation({
    mutationFn: reorderMetrics,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["metrics"] }),
  });
  // drag & drop reorder: drag a card by its ⠿ handle onto another card
  const [dragId, setDragId] = useState<number | null>(null);
  const [overId, setOverId] = useState<number | null>(null);
  const endDrag = () => {
    setDragId(null);
    setOverId(null);
  };
  // Native HTML5 drag only auto-scrolls right at the container edges (and
  // fast). Gentle replacement over the REAL scroll container (the app scrolls
  // an inner div, not the page): small dead zone around the middle, speed
  // growing quadratically toward the edges.
  const gridRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (dragId == null) return;
    let scroller: HTMLElement | null = gridRef.current;
    while (scroller) {
      const st = getComputedStyle(scroller);
      if (/(auto|scroll)/.test(st.overflowY) && scroller.scrollHeight > scroller.clientHeight)
        break;
      scroller = scroller.parentElement;
    }
    if (!scroller) scroller = document.scrollingElement as HTMLElement | null;
    if (!scroller) return;
    const el = scroller;
    const box = el === document.scrollingElement
      ? { top: 0, bottom: window.innerHeight }
      : el.getBoundingClientRect();
    let y = -1;
    const onMove = (e: DragEvent) => {
      y = e.clientY;
    };
    window.addEventListener("dragover", onMove);
    const timer = setInterval(() => {
      if (y < 0) return;
      const h = box.bottom - box.top;
      const half = h / 2;
      const dead = h * 0.12;
      const d = y - (box.top + half);
      if (Math.abs(d) <= dead) return;
      const f = Math.min((Math.abs(d) - dead) / (half - dead), 1); // 0..1
      el.scrollTop += Math.sign(d) * Math.ceil(f * f * 10);
    }, 16);
    return () => {
      window.removeEventListener("dragover", onMove);
      clearInterval(timer);
    };
  }, [dragId]);
  const dropOn = (targetId: number) => {
    const ids = (data?.metrics ?? []).map((m) => m.id);
    const from = dragId != null ? ids.indexOf(dragId) : -1;
    const to = ids.indexOf(targetId);
    endDrag();
    if (dragId == null || from < 0 || to < 0 || from === to) return;
    ids.splice(from, 1);
    // forward: land after the target; backward: land before it
    ids.splice(ids.indexOf(targetId) + (from < to ? 1 : 0), 0, dragId);
    reorder.mutate(ids);
  };
  const [ctx, setCtx] = useState<{ x: number; y: number; row: CtxMapInfo } | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const onCtx: OnMapContext = (e, row) => {
    e.preventDefault();
    setCtx({ x: e.clientX, y: e.clientY, row });
  };

  if (isLoading)
    return (
      <div className="dashboard">
        <div className="metrics-grid">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="panel metric-card">
              <div className="skeleton skeleton-line" style={{ width: "45%" }} />
              <div className="skeleton skeleton-line" style={{ height: 30, width: "70%" }} />
              <div className="skeleton skeleton-line" style={{ height: 60 }} />
            </div>
          ))}
        </div>
      </div>
    );
  if (error || !data) return <div className="panel">Failed to load.</div>;

  return (
    <div className="dashboard">
      <div className="sticky-head">
      <div className="metrics-toolbar">
        <button className="primary" onClick={() => setBuilderOpen(true)}>
          + New metric
        </button>
        <div className="seg">
          <button className={gran === "month" ? "active" : ""} onClick={() => setGran("month")}>
            Months
          </button>
          <button className={gran === "day" ? "active" : ""} onClick={() => setGran("day")}>
            Days
          </button>
        </div>
        <small>evolution shown per metric · drag a chart to zoom</small>
        {isFetching && <span className="loading-chip">Computing…</span>}
      </div>

      {/* Combined list. Only appears once something is ticked, and spells out
          what the button will show, the word "union" is never used. */}
      {(() => {
        const sel = data.metrics.filter(
          (m) => (m.params.ruleset ?? 0) === ruleset && picked.includes(m.id)
        );
        if (sel.length === 0) return null;
        const names = sel.map((m) => m.name);
        const label =
          names.length <= 3
            ? names.join(" + ")
            : `${names.slice(0, 3).join(" + ")} +${names.length - 3}`;
        // each metric applies its own pool inside its own term; this one only
        // means something when they all happen to agree
        const pools = new Set(sel.map((m) => m.params.pool ?? "all"));
        return (
          <div className="metrics-picked">
            <span className="mp-count">
              {sel.length} selected: <b>{label}</b>
            </span>
            <button
              className="primary"
              onClick={() =>
                onMissingMaps(
                  sel.map((m) => m.id),
                  label,
                  false,
                  ruleset,
                  pools.size === 1 ? [...pools][0] : "all"
                )
              }
            >
              Show the maps left for {sel.length === 1 ? "it" : "them"}
            </button>
            <button onClick={() => setPicked([])}>Clear</button>
            <small className="dim">union of the selected metrics</small>
          </div>
        );
      })()}
      </div>
      {data.metrics.length === 0 && (
        <p className="goal-note">No metric yet: create one with “+ New metric”.</p>
      )}
      <div className="metrics-grid" ref={gridRef}>
        {data.metrics
          .filter((m) => (m.params.ruleset ?? 0) === ruleset)
          .map((m) => (
          <MetricCard
            key={m.id}
            m={m}
            gran={gran}
            dragging={dragId === m.id}
            dropTarget={overId === m.id && dragId !== m.id}
            onDragStart={() => setDragId(m.id)}
            onDragEnd={endDrag}
            onDragOverCard={() => setOverId(m.id)}
            onDrop={() => dropOn(m.id)}
            onDelete={(id) => del.mutate(id)}
            onEdit={(metric) => setEditing(metric)}
            picked={
              m.params.kind !== "count"
                ? null
                : picked.includes(m.id)
            }
            onPick={(on) =>
              setPicked((cur) =>
                on ? [...cur, m.id] : cur.filter((id) => id !== m.id)
              )
            }
            onMissing={(metric) =>
              onMissingMaps(
                [metric.id],
                metric.name,
                metric.params.kind === "count" && !!metric.params.descending,
                metric.params.ruleset ?? 0,
                metric.params.pool
              )
            }
            onCtx={onCtx}
          />
        ))}
        {pendingCard && (
          <div className="panel metric-card">
            <div className="skeleton skeleton-line" style={{ width: "45%" }} />
            <div className="skeleton skeleton-line" style={{ height: 30, width: "70%" }} />
            <div className="skeleton skeleton-line" style={{ height: 60 }} />
            <small className="dim">Evaluating the new metric…</small>
          </div>
        )}
      </div>

      {ctx && (
        <>
          <div
            className="ctx-overlay"
            onClick={() => setCtx(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setCtx(null);
            }}
          />
          <div className="ctx-menu" style={ctxMenuStyle(ctx.x, ctx.y)}>
            <div className="ctx-title">
              {ctx.row.artist} – {ctx.row.title} [{ctx.row.version}]
            </div>
            <button
              onClick={() => {
                setDetailId(ctx.row.beatmap_id);
                setCtx(null);
              }}
            >
              Map details
            </button>
            <button
              onClick={() => {
                window.open(mapUrl(ctx.row.beatmap_id, ruleset), "_blank");
                setCtx(null);
              }}
            >
              Open on osu.ppy.sh
            </button>
            <button
              onClick={() => {
                window.location.href = `osu://b/${ctx.row.beatmap_id}`;
                setCtx(null);
              }}
            >
              Open in osu! (osu!direct)
            </button>
            <button
              onClick={() => {
                void navigator.clipboard.writeText(String(ctx.row.beatmap_id));
                setCtx(null);
              }}
            >
              Copy beatmap id
            </button>
            <button
              onClick={() => {
                void navigator.clipboard.writeText(
                  `${ctx.row.artist} - ${ctx.row.title} [${ctx.row.version}]`
                );
                setCtx(null);
              }}
            >
              Copy « artist - title [diff] »
            </button>
          </div>
        </>
      )}
      {detailId != null && (
        <MapModal beatmapId={detailId} ruleset={ruleset} onClose={() => setDetailId(null)} />
      )}

      {(builderOpen || editing) && (
        <MetricBuilder ruleset={ruleset}
          edit={editing ? { id: editing.id, name: editing.name, params: editing.params } : undefined}
          onClose={() => {
            setBuilderOpen(false);
            setEditing(null);
          }}
          onSaved={() => {
            // placeholder only for a NEW metric: an edit updates a card that
            // is already on screen, a phantom extra card would be confusing
            setPendingCard(editing == null);
            setBuilderOpen(false);
            setEditing(null);
            void qc.invalidateQueries({ queryKey: ["metrics"] });
          }}
        />
      )}
    </div>
  );
}
