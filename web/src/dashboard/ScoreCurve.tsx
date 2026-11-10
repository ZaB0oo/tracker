import { useQuery } from "@tanstack/react-query";
import { memo, useState } from "react";
import { fetchSkillCurve } from "../api/dashboard";
import type { DashScope } from "../api/scope";
import { tipPos } from "../lib/chart";
import { fmtNum } from "../lib/format";
import { useDisplayPrefs } from "../lib/prefs";
import type { Filters, PoolMode, SkillCurveBucket } from "../types";

const fmtK = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : `${Math.round(n / 1000)}k`;

/** One band is 0.1★ wide; the last one (10★) is open-ended. */
const LAST_BAND = 100;
const bandLabel = (q: number) =>
  q >= LAST_BAND ? "10★+" : `${(q / 10).toFixed(1)}–${((q + 1) / 10).toFixed(1)}★`;
/** Maps-tab filters selecting exactly one band. */
const bandFilters = (q: number): Partial<Filters> => ({
  srMin: String(q / 10),
  srMax: q >= LAST_BAND ? "" : String(Math.round((q / 10 + 0.09999) * 100000) / 100000),
});

/**
 * Score curve: one step per 0.1★ band, y = median of the standardised bests
 * in the band. The realistic missing score of a map is measured against it.
 */
export const ScoreCurvePanel = memo(function ScoreCurvePanel({
  ruleset = 0,
  pool = "all",
  keys = [],
  scope = "all",
  pastBuckets = null,
  pastDay = null,
  onViewMaps,
}: {
  ruleset?: number;
  pool?: PoolMode;
  keys?: string[];
  scope?: DashScope;
  /** time machine: the curve RE-FITTED on the bests of that day (the live
   * curve would compare today's level against past scores) */
  pastBuckets?: SkillCurveBucket[] | null;
  pastDay?: string | null;
  /** double-click a band: open the Maps tab on it */
  onViewMaps?: (f: Partial<Filters>) => void;
}) {
  const prefs = useDisplayPrefs();
  const showWither = prefs.wither && ruleset === 0;
  const { data } = useQuery({
    queryKey: ["skill-curve", ruleset, pool, keys, scope],
    queryFn: () => fetchSkillCurve(ruleset, pool, keys, scope),
    refetchInterval: 60_000,
    enabled: pastBuckets == null, // the past comes from the snapshot
  });
  const [hover, setHover] = useState<SkillCurveBucket | null>(null);
  const buckets = pastBuckets ?? data?.buckets;
  const title = (
    <h3>
      Median score by star rating
      {pastDay && <span className="dim"> · as of {pastDay}</span>}
    </h3>
  );
  if (!buckets?.length)
    return (
      <div className="panel curve-panel">
        {title}
        {/* still loading: shimmer like the other dashboard panels */}
        {pastBuckets == null && data == null &&
          [...Array(6)].map((_, i) => (
            <div key={i} className="skeleton skeleton-line" />
          ))}
      </div>
    );
  // cumulative missing = sum of missing across all bands <= this one
  const cumByQ = new Map<number, { classic: number; wither: number }>();
  let accC = 0;
  let accW = 0;
  for (const b of buckets) {
    accC += b.missingClassic;
    accW += b.missingWither;
    cumByQ.set(b.q, { classic: accC, wither: accW });
  }

  const W = 1000, H = 300, ML = 62, MR = 16, MT = 12, MB = 28;
  // A point is not a measure AT q, it is the value of the whole band
  // [q, q+1). The chart is drawn as steps for that reason.
  const xMin = buckets[0].q;
  const xMax = buckets[buckets.length - 1].q + 1;
  const x = (q: number) =>
    ML + ((q - xMin) / (xMax - xMin || 1)) * (W - ML - MR);

  // Hybrid scale: linear up to 1M std, then LOGARITHMIC above (modded bests
  // > 1M), otherwise the modded plateau crushes the rest of the curve.
  const SPLIT = 1_000_000;
  const plotBot = H - MB;
  const plotH = plotBot - MT;
  const yDataMax = Math.max(...buckets.map((b) => b.predicted));
  const hasLog = yDataMax > SPLIT;
  const logMax = yDataMax * 1.03;
  const linFrac = hasLog ? 0.72 : 1; // height share for the 0..1M zone
  const y = (v: number) => {
    if (!hasLog || v <= SPLIT)
      return plotBot - (Math.min(v, SPLIT) / SPLIT) * plotH * linFrac;
    const t = Math.log(v / SPLIT) / Math.log(logMax / SPLIT);
    return plotBot - plotH * linFrac - t * plotH * (1 - linFrac);
  };

  // <path> instead of <polyline>: a path's `d` is a CSS property, so the
  // browser can TRANSITION it, the curve glides when the time machine moves
  // (bands appearing or vanishing still snap: the shapes are not congruent)
  const pts = buckets.flatMap((b) => {
    const yy = y(b.predicted).toFixed(1);
    return [`${x(b.q).toFixed(1)} ${yy}`, `${x(b.q + 1).toFixed(1)} ${yy}`];
  });
  const lineD = pts.length ? `M${pts.join("L")}` : "";
  const areaD = pts.length
    ? `M${x(xMin).toFixed(1)} ${plotBot}L${pts.join("L")}L${x(xMax).toFixed(1)} ${plotBot}Z`
    : "";
  const yTicks = [0, 250_000, 500_000, 750_000, SPLIT];
  if (hasLog) yTicks.push(Math.round(yDataMax));
  // a labelled line per star, a light one per band
  const xTicks: number[] = [];
  const xMinor: number[] = [];
  for (let q = xMin; q <= xMax; q++) (q % 10 === 0 ? xTicks : xMinor).push(q);
  const bandW = (W - ML - MR) / (xMax - xMin || 1);

  return (
    <div className="panel curve-panel">
      {title}
      <div className="curve-chart">
        <svg className="fade-swap" viewBox={`0 0 ${W} ${H}`} onMouseLeave={() => setHover(null)}>
          <defs>
            <linearGradient id="curve-fade" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.35" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          {xMinor.map((q) => (
            <line
              key={`m${q}`}
              x1={x(q)} x2={x(q)} y1={MT} y2={plotBot}
              stroke="var(--border)" strokeOpacity="0.3"
            />
          ))}
          {yTicks.map((v) => (
            <g key={`y${v}`}>
              <line
                x1={ML} x2={W - MR} y1={y(v)} y2={y(v)}
                stroke={v === SPLIT ? "var(--fg-dim)" : "var(--border)"}
                strokeOpacity={v === SPLIT ? 0.5 : 1}
                strokeDasharray={v === SPLIT ? undefined : "3 4"}
              />
              <text
                x={ML - 8} y={y(v) + 3} textAnchor="end"
                fill="var(--fg-dim)" fontSize="10"
              >
                {fmtK(v)}
              </text>
            </g>
          ))}
          {xTicks.map((q) => (
            <g key={`x${q}`}>
              <line
                x1={x(q)} x2={x(q)} y1={MT} y2={plotBot}
                stroke="var(--border)" strokeDasharray="3 4"
              />
              <text
                x={x(q)} y={H - 8} textAnchor="middle"
                fill="var(--fg-dim)" fontSize="10"
              >
                {q / 10}{"★"}
              </text>
            </g>
          ))}
          <path className="curve-area" d={areaD} fill="url(#curve-fade)" />
          <path className="curve-line" d={lineD} fill="none" stroke="var(--accent)" strokeWidth="2" />
          {/* hover by vertical band, aligned with the REAL band [q, q+1) */}
          {hover && (
            <rect
              x={x(hover.q)} y={MT}
              width={bandW} height={plotBot - MT}
              fill="var(--accent)" fillOpacity="0.09"
              pointerEvents="none"
            />
          )}
          {buckets.map((b) => (
            <rect
              key={`h${b.q}`}
              x={x(b.q)} y={MT}
              width={bandW} height={plotBot - MT}
              fill="transparent"
              style={onViewMaps ? { cursor: "pointer" } : undefined}
              onMouseEnter={() => setHover(b)}
              onDoubleClick={() => onViewMaps?.(bandFilters(b.q))}
            />
          ))}
        </svg>
        {hover && (
          <div
            className="curve-tip"
            style={tipPos(x(hover.q) / W, y(hover.predicted) / H)}
          >
            <b>{bandLabel(hover.q)}</b>{" "}
            Median: {fmtNum(hover.predicted)}
            {hover.raw == null ? " (carried over)" : ""}
            <br />
            {fmtNum(hover.played)}/{fmtNum(hover.total)}{" "}
            maps played
            <br />
            Missing:
            <br />
            - {fmtNum(hover.missingClassic)} Classic Score
            {showWither && (
              <>
                <br />- {fmtNum(hover.missingWither)} Wither Score
              </>
            )}
            <br />
            Cumulative missing (
            {hover.q >= LAST_BAND ? "all" : `< ${((hover.q + 1) / 10).toFixed(1)}★`}):
            <br />
            - {fmtNum(cumByQ.get(hover.q)?.classic ?? 0)} Classic Score
            {showWither && (
              <>
                <br />- {fmtNum(cumByQ.get(hover.q)?.wither ?? 0)} Wither Score
              </>
            )}
          </div>
        )}
      </div>
      <small>
        one step per 0.1★ band = median of your standardised bests there ·
        linear up to 1M, log above
      </small>
    </div>
  );
});
