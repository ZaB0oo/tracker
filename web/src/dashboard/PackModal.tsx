import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { fetchPackDetail, type PackMapRow } from "../api/packs";
import type { DashScope } from "../api/scope";
import { fmtDate } from "../lib/format";
import { mapUrl } from "../lib/rulesets";
import { useEscape } from "../lib/useEscape";
import { MapModal } from "../maps/MapModal";
import { FC_LABELS, type PoolMode } from "../types";
import { ctxMenuStyle } from "../ui/ctxmenu";
import { GradeBadge } from "../ui/GradeBadge";

type SortKey = "map" | "sr" | "grade" | "acc" | "date";

const GRADE_RANK: Record<string, number> = {
  XH: 7, X: 6, SH: 5, S: 4, A: 3, B: 2, C: 1, D: 0,
};

export function PackModal({
  tag,
  ruleset,
  at,
  pool,
  keys,
  scope,
  onViewPack,
  onClose,
}: {
  tag: string;
  ruleset: number;
  at?: string | null;
  pool: PoolMode;
  keys: string[];
  scope: DashScope;
  onViewPack?: (tag: string) => void; // scope injected by the dashboard
  onClose: () => void;
}) {
  useEscape(onClose); // Esc closes the top-most modal
  const { data } = useQuery({
    queryKey: ["pack", tag, ruleset, at ?? null, pool, keys, scope],
    queryFn: () => fetchPackDetail(tag, ruleset, at, pool, keys, scope),
  });
  const [missingOnly, setMissingOnly] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>("map");
  const [sortDesc, setSortDesc] = useState(false);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [ctx, setCtx] = useState<{ x: number; y: number; map: PackMapRow } | null>(null);

  const rows = useMemo(() => {
    let r = data?.maps ?? [];
    if (missingOnly) r = r.filter((m) => !m.played);
    const sorted = [...r].sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case "map":
          cmp = `${a.artist} ${a.title} ${a.version}`.localeCompare(
            `${b.artist} ${b.title} ${b.version}`, undefined, { sensitivity: "base" });
          break;
        case "sr": cmp = (a.star_rating ?? -1) - (b.star_rating ?? -1); break;
        case "date":
          cmp = (a.ranked_date ?? "").localeCompare(b.ranked_date ?? "");
          break;
        case "grade":
          cmp = (a.grade ? GRADE_RANK[a.grade] ?? -1 : -1) - (b.grade ? GRADE_RANK[b.grade] ?? -1 : -1);
          break;
        case "acc": cmp = (a.accuracy ?? -1) - (b.accuracy ?? -1); break;
      }
      return sortDesc ? -cmp : cmp;
    });
    return sorted;
  }, [data, missingOnly, sortKey, sortDesc]);

  const setSort = (key: SortKey) => {
    if (key === sortKey) setSortDesc((d) => !d);
    else {
      setSortKey(key);
      setSortDesc(key === "sr" || key === "grade" || key === "acc" || key === "date");
    }
  };
  const arrow = (key: SortKey) => (sortKey === key ? (sortDesc ? " ▼" : " ▲") : "");

  const cleared = data?.maps.filter((m) => m.played).length ?? 0;
  const total = data?.maps.length ?? 0;
  return (
    <>
      <div className="menu-overlay modal-overlay" onClick={onClose} />
      <div className="adv-modal pack-modal">
        <div className="adv-head">
          <h2>
            ({tag}) {data?.name ?? "…"}
          </h2>
          <button className="mm-close" onClick={onClose}>✕</button>
        </div>
        {data && (
          <>
            <div className="pack-sub">
              {data.at && <span className="pack-asof">as of {fmtDate(data.at)} · </span>}
              {data.date && <span className="dim">Date: {fmtDate(data.date)} · </span>}
              <b>{cleared} / {total}</b> cleared
              {" "}({total ? ((cleared / total) * 100).toFixed(1) : 0}%)
              {data.url && (
                <a
                  className="pack-action"
                  href={data.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  Download ↗
                </a>
              )}
              {onViewPack && (
                <button
                  className="pack-action"
                  onClick={() => {
                    onViewPack(tag);
                    onClose();
                  }}
                  title={`Open the Maps tab filtered on this pack (search: pack=${tag})`}
                >
                  View in Maps
                </button>
              )}
              <label className="mb-check pack-missing-toggle">
                <input
                  type="checkbox"
                  checked={missingOnly}
                  onChange={(e) => setMissingOnly(e.target.checked)}
                />
                Missing only
              </label>
            </div>
            <div className="pack-progress">
              <div
                className="pack-progress-fill"
                style={{ width: `${total ? (cleared / total) * 100 : 0}%` }}
              />
            </div>
            <div className="pack-maps">
              <table className="pack-table">
                <thead>
                  <tr>
                    <th className="sortable" onClick={() => setSort("grade")}>
                      Grade{arrow("grade")}
                    </th>
                    <th>FC</th>
                    <th className="sortable th-left" onClick={() => setSort("map")}>
                      Map{arrow("map")}
                    </th>
                    <th className="sortable" onClick={() => setSort("date")}>
                      Ranked{arrow("date")}
                    </th>
                    <th className="sortable" onClick={() => setSort("acc")}>
                      Acc{arrow("acc")}
                    </th>
                    <th className="sortable" onClick={() => setSort("sr")}>
                      ★{arrow("sr")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((m) => (
                    <tr
                      key={m.id}
                      className={m.played ? "" : "pack-row-un"}
                      onDoubleClick={() => window.open(mapUrl(m.id, ruleset), "_blank")}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setCtx({ x: e.clientX, y: e.clientY, map: m });
                      }}
                      title="Double-click: open on osu.ppy.sh · right-click: actions"
                    >
                      <td className="pack-td-grade">
                        {m.grade ? <GradeBadge grade={m.grade} width={34} /> : <span className="dim">-</span>}
                      </td>
                      <td className="pack-td-fc">
                        {m.fc_state != null && m.fc_state <= 1 ? (
                          <b className={`fc fc-${m.fc_state}`}>{FC_LABELS[m.fc_state]}</b>
                        ) : null}
                      </td>
                      <td className="pack-td-map">
                        <span className="pack-map-title">
                          {m.artist} - {m.title}
                        </span>{" "}
                        <span className="pack-map-diff">[{m.version}]</span>
                        {m.status === 4 && <span className="pack-map-loved"> ♥</span>}
                      </td>
                      <td className="pack-td-date">
                        {m.ranked_date ? fmtDate(m.ranked_date) : "-"}
                      </td>
                      <td className="pack-td-acc">
                        {m.accuracy != null ? `${(m.accuracy * 100).toFixed(2)}%` : ""}
                      </td>
                      <td className="pack-td-sr">
                        {m.star_rating != null ? m.star_rating.toFixed(2) : "-"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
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
              {ctx.map.artist} – {ctx.map.title} [{ctx.map.version}]
            </div>
            <button
              onClick={() => {
                setDetailId(ctx.map.id);
                setCtx(null);
              }}
            >
              Map details
            </button>
            <button
              onClick={() => {
                window.open(mapUrl(ctx.map.id, ruleset), "_blank");
                setCtx(null);
              }}
            >
              Open on osu.ppy.sh
            </button>
            <button
              onClick={() => {
                window.location.href = `osu://b/${ctx.map.id}`;
                setCtx(null);
              }}
            >
              Open in osu! (osu!direct)
            </button>
          </div>
        </>
      )}
      {detailId != null && (
        <MapModal beatmapId={detailId} ruleset={ruleset} onClose={() => setDetailId(null)} />
      )}
    </>
  );
}
