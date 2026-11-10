import { memo, useState } from "react";
import { fmtNum } from "../lib/format";
import { useTipPlacement } from "../lib/useTipPlacement";
import type { Stats } from "../types";
import { GAUGES, zeroGauges } from "./gauges";

/** One column of the rate histogram: a VERTICAL completion bar. */
function RateColumn({
  b,
  heightPct,
  label,
  gaugeHidden,
  countryLabel,
  onView,
}: {
  b: Stats["byRate"][number];
  heightPct: number;
  label: string;
  gaugeHidden: (id: string) => boolean;
  countryLabel: string;
  onView?: () => void;
}) {
  const [hover, setHover] = useState(false);
  const { setWrap, tipRef, tipStyle, clearTip } = useTipPlacement(hover);
  // same rule as the completion bars: biggest layer first, the smaller ones
  // drawn on top of it, so every enabled gauge stays visible
  const layers = GAUGES.filter(
    (g) => !gaugeHidden(g.vis) && ((b as Record<string, number>)[g.id] ?? 0) > 0
  )
    .map((g) => ({ ...g, v: (b as Record<string, number>)[g.id] ?? 0 }))
    .sort((x, y) => y.v - x.v);
  const share = (v: number) => (b.played > 0 ? (v / b.played) * 100 : 0);
  return (
    <div
      ref={setWrap}
      className={`rate-col${hover ? " on" : ""}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        clearTip();
      }}
      onDoubleClick={onView}
    >
      <span className="rate-col-value">{b.played ? fmtNum(b.played) : ""}</span>
      <div className="rate-col-bar-wrap">
        {/* hovered: the bar unfolds to the full height of the chart. The
            layers below are shares of the BUCKET, not of the axis, so they
            stay exact, only the scale of the drawing changes. */}
        <div
          className="rate-col-bar"
          style={{ height: `${hover && b.played > 0 ? 100 : heightPct}%` }}
        >
          {layers.map((l) => (
            <div
              key={l.id}
              className="rate-col-layer"
              style={{ height: `${share(l.v)}%`, background: l.color }}
            />
          ))}
        </div>
      </div>
      <span className="rate-col-label">{label}x</span>
      {hover && b.played > 0 && (
        <div ref={tipRef} className="bar-tip" style={tipStyle}>
          <div className="bar-tip-row">
            <b className="bar-tip-title">{label}x</b>
            <b>{fmtNum(b.played)}</b>&nbsp;maps
          </div>
          {/* FIXED order (declaration order), independent from layer sizes */}
          {GAUGES.filter(
            (g) => !gaugeHidden(g.vis) && ((b as Record<string, number>)[g.id] ?? 0) > 0
          ).map((g) => {
            const v = (b as Record<string, number>)[g.id] ?? 0;
            return (
              <div key={g.id} className="bar-tip-row">
                <span className="gauge-dot" style={{ background: g.color }} />{" "}
                {g.id === "country" ? countryLabel : g.label} <b>{fmtNum(v)}</b>
                <span className="tip-dim"> ({share(v).toFixed(1)}%)</span>
                {g.id === "fc" && b.pfc > 0 && (
                  <span className="tip-dim"> · PFC {fmtNum(b.pfc)}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Playback-rate histogram: how many maps have their BEST score at each rate
 * (0.1 buckets over lazer's 0.5x-2.0x range, 2.0x on its own). A rate belongs
 * to the SCORE, not to the map, so there is no "available maps" denominator
 * here, the bar height is the map count and the gauge layers are shares OF
 * that count.
 */
export const RateHistogram = memo(function RateHistogram({
  rows,
  gaugeHidden,
  countryLabel = "#1",
  onViewRate,
}: {
  rows: Stats["byRate"];
  gaugeHidden: (id: string) => boolean;
  countryLabel?: string;
  onViewRate?: (min: number, max: number) => void;
}) {
  if (!rows.length) return null;
  // fixed 0.5x-2.0x axis: the empty buckets are information too (a gap at
  // 1.3x says something), and the axis stops moving between refreshes
  const LO = 5;
  const HI = 20;
  const byBucket = new Map(rows.map((r) => [r.bucket, r]));
  const empty = { played: 0, fc: 0, country: 0, ...zeroGauges() };
  const buckets: Stats["byRate"] = [];
  for (let b = LO; b <= HI; b++)
    buckets.push(byBucket.get(b) ?? { bucket: b, ...empty });
  const max = Math.max(...buckets.map((b) => b.played), 1);
  // Linear height, so the bars can be compared for what they are: the counts
  // span single digits to tens of thousands, which leaves the small buckets
  // as a sliver, hovering one grows it to full height (see RateColumn), and
  // that is where its gauge breakdown becomes readable.
  const height = (v: number) => (v <= 0 ? 0 : Math.max((v / max) * 100, 0.6));

  return (
    <div className="panel rate-panel">
      <h3>
        Maps by rate
        <span className="dim"> · hover a bar to unfold its gauges</span>
      </h3>
      <div className="rate-chart">
        {buckets.map((b) => (
          <RateColumn
            key={b.bucket}
            b={b}
            heightPct={height(b.played)}
            label={(b.bucket / 10).toFixed(1)}
            gaugeHidden={gaugeHidden}
            countryLabel={countryLabel}
            onView={() =>
              // [rate, rate+0.1), and the 2.0x bar is that exact rate. Rates
              // are stored rounded to 2 decimals, so the inclusive upper
              // bound of a bucket is simply x.x9, computed on INTEGERS, or
              // the float noise leaked into the filter (1.0990000000000002).
              onViewRate?.(
                b.bucket / 10,
                b.bucket >= 20 ? 2 : (b.bucket * 10 + 9) / 100
              )
            }
          />
        ))}
      </div>
    </div>
  );
});
