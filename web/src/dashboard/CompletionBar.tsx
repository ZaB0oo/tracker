import { memo, useState } from "react";
import { fmtNum } from "../lib/format";
import { useTipPlacement } from "../lib/useTipPlacement";
import type { ExtraGaugeKey, Filters } from "../types";
import { type GaugeId, GAUGES } from "./gauges";

export function Bar({
  row,
  total,
  gaugeHidden,
  label,
  countryLabel = "#1",
}: {
  row: Partial<Record<GaugeId | "pfc", number | null>> & { played?: number | null };
  total: number;
  gaugeHidden: (id: string) => boolean;
  /** hovered-row name shown in the tooltip header ("2008", "4★–5★", "Ranked") */
  label?: string;
  /** "#1 FR", tells the country first apart from the global Top 1 */
  countryLabel?: string;
}) {
  const played = row.played ?? 0;
  const pct = total > 0 ? (played / total) * 100 : 0;
  // visible layers, biggest first: each smaller gauge is drawn on top of the
  // previous one, so every enabled gauge stays visible whatever its value
  const layers = GAUGES.filter(
    (g) => !gaugeHidden(g.vis) && (row[g.id] ?? 0) > 0
  )
    .map((g) => ({ ...g, v: row[g.id] ?? 0 }))
    .sort((a, b) => b.v - a.v);
  // The bar itself only carries the main ratio, consistent whatever the
  // width (gauge counts used to overflow and vanish on narrow bars). The
  // full detail lives in a hover tooltip, one line per visible gauge.
  const [hover, setHover] = useState(false);
  const { setWrap, tipRef, tipStyle, clearTip } = useTipPlacement(hover);
  return (
    <div
      ref={setWrap}
      className="bar-wrap"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        clearTip();
      }}
    >
      <div className="bar">
        <div className="bar-fill" style={{ width: `${pct}%` }} />
        {layers.map((l) => (
          <div
            key={l.id}
            className={`bar-fill ${l.cls}`}
            style={{ width: `${total > 0 ? (l.v / total) * 100 : 0}%` }}
          />
        ))}
        <span className="bar-label">
          {fmtNum(played)} / {fmtNum(total)} ({pct.toFixed(1)}%)
        </span>
      </div>
      {hover && (
        <div ref={tipRef} className="bar-tip" style={tipStyle}>
          <div className="bar-tip-row">
            {label && <b className="bar-tip-title">{label}</b>}
            <b>{fmtNum(played)} / {fmtNum(total)}</b>&nbsp;({pct.toFixed(1)}%)
          </div>
          {/* FIXED order (declaration order), independent from layer sizes */}
          {GAUGES.filter((g) => !gaugeHidden(g.vis) && (row[g.id] ?? 0) > 0).map((g) => (
            <div key={g.id} className="bar-tip-row">
              <span className="gauge-dot" style={{ background: g.color }} />{" "}
              {g.id === "country" ? countryLabel : g.label}{" "}
              <b>{fmtNum(row[g.id] ?? 0)}</b>
              {g.id === "fc" && (row.pfc ?? 0) > 0 && (
                <span className="tip-dim"> (PFC {fmtNum(row.pfc ?? 0)})</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface DistRow extends Partial<Record<ExtraGaugeKey, number | null>> {
  label: string;
  /** double-click: the Maps filters that select exactly this bucket */
  view?: Partial<Filters>;
  total: number;
  played: number | null;
  country?: number | null;
  fc?: number | null;
}

export const DistPanel = memo(function DistPanel({
  title,
  rows,
  gaugeHidden,
  countryLabel,
  onView,
}: {
  title: string;
  rows: DistRow[];
  gaugeHidden: (id: string) => boolean;
  countryLabel?: string;
  /** double-click a bar: list that bucket in the Maps tab */
  onView?: (f: Partial<Filters>) => void;
}) {
  return (
    <div className="panel">
      <h3>Completion by {title}</h3>
      {rows.map((r) => (
        <div
          key={r.label}
          className={`dist-row${r.view && onView ? " dist-row-view" : ""}`}
          onDoubleClick={r.view && onView ? () => onView(r.view!) : undefined}
        >
          <span className="dist-label">{r.label}</span>
          <Bar row={r} total={r.total} gaugeHidden={gaugeHidden} label={`${title} ${r.label}`} countryLabel={countryLabel} />
        </div>
      ))}
    </div>
  );
});
