import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { fetchStats } from "../api/dashboard";
import type { DashScope } from "../api/scope";
import { firstPlaceLabel, useCountryCode } from "../lib/country";
import { getLocal } from "../lib/storage";
import { useHidden } from "../lib/visibility";
import type { Filters, PoolMode } from "../types";
import { KeysChips } from "../ui/KeysChips";
import { PoolSeg } from "../ui/PoolSeg";
import { AccScatterPanel } from "./AccScatter";
import { completionBreakdowns, rateBreakdown } from "./breakdowns";
import { DistPanel } from "./CompletionBar";
import { GaugeLegend, GAUGES, GAUGES_HIDDEN_DEFAULT } from "./gauges";
import { HeatmapPanel } from "./Heatmap";
import { Hero } from "./Hero";
import { PacksPanel } from "./PacksPanel";
import { RateHistogram } from "./RateHistogram";
import { ScoreCurvePanel } from "./ScoreCurve";
import { SessionsPanel } from "./SessionsPanel";
import { TimeMachineBar } from "./TimeMachine";
import { useTimeMachine } from "./useTimeMachine";
import { YearCurvePanel } from "./YearCurve";

const DASH_TABS = [
  ["overview", "Overview"],
  ["sessions", "Sessions"],
  ["breakdowns", "Breakdowns"],
  ["charts", "Charts"],
  ["packs", "Packs"],
] as const;
type DashTab = (typeof DASH_TABS)[number][0];

const SCOPES: [DashScope, string, string?][] = [
  ["all", "All"],
  ["ranked", "Ranked", "Ranked/approved maps only, everywhere on this dashboard"],
  ["loved", "Loved", "Loved maps only, everywhere on this dashboard"],
];

/**
 * The dashboard: a scope (All / Ranked / Loved, pool, keys), five tabs, and a
 * time machine that steers whichever tab is open. Every bar, band and bucket
 * opens the Maps tab on double-click, carrying the scope.
 */
export function Dashboard({
  ruleset = 0,
  pool = "all",
  onPoolChange,
  keys = [],
  onKeysChange,
  onViewPack,
  onViewRate,
  onViewBucket,
}: {
  ruleset?: number;
  /** map pool of the viewed ruleset, same choice as the Maps view */
  pool?: PoolMode;
  onPoolChange?: (pool: PoolMode) => void;
  /** mania key-count filter, shared with the Maps view */
  keys?: string[];
  onKeysChange?: (keys: string[]) => void;
  /** opens the Maps tab filtered on a pack (search token pack=TAG) */
  onViewPack?: (tag: string, scope: DashScope) => void;
  /** opens the Maps tab filtered on a playback-rate range */
  onViewRate?: (min: number, max: number, scope: DashScope) => void;
  /** opens the Maps tab on a completion-bar bucket (star rating, year, …) */
  onViewBucket?: (f: Partial<Filters>, scope: DashScope) => void;
}) {
  const countryLabel = firstPlaceLabel(useCountryCode());
  const gaugeHidden = useHidden(
    "dashboard-gauges",
    GAUGES_HIDDEN_DEFAULT,
    GAUGES.map((g) => g.vis)
  );
  // the scope applies to the WHOLE dashboard (stats, breakdowns, snapshot,
  // score curve), persisted like the gauges
  const [scope, setScope] = useState<DashScope>(() => {
    const v = getLocal("dash-scope");
    return v === "ranked" || v === "loved" ? v : "all";
  });
  const setScopePersist = (v: DashScope) => {
    localStorage.setItem("dash-scope", v);
    setScope(v);
  };
  const [tab, setTab] = useState<DashTab>(() => {
    const v = getLocal("dash-tab");
    return DASH_TABS.some(([id]) => id === v) ? (v as DashTab) : "overview";
  });
  const setTabPersist = (v: DashTab) => {
    localStorage.setItem("dash-tab", v);
    setTab(v);
  };
  const { data, isLoading, error } = useQuery({
    queryKey: ["stats", ruleset, pool, keys, scope],
    queryFn: () => fetchStats(ruleset, pool, keys, scope),
    refetchInterval: 60_000,
  });
  const tm = useTimeMachine(ruleset, pool, keys, scope);
  // heatmap year selector, shared with the year curve below it
  const [hmYear, setHmYear] = useState(new Date().getUTCFullYear());

  // Memoized so the panels do NOT re-render on every slider tick: their rows
  // only change when the snapshot or the live stats do.
  const rateRows = useMemo(() => rateBreakdown(data, tm.snapshot), [data, tm.snapshot]);
  const dists = useMemo(
    () => (data ? completionBreakdowns(data, tm.snapshot, ruleset) : []),
    [data, tm.snapshot, ruleset]
  );

  // Every drill-down carries the dashboard's Ranked/Loved scope, so the Maps
  // list holds exactly what the panel counted. Wrapped in useCallback: the
  // panels below are memoized and a fresh arrow would re-render them all on
  // every slider tick.
  const viewRate = useCallback(
    (min: number, max: number) => onViewRate?.(min, max, scope),
    [onViewRate, scope]
  );
  const viewPack = useCallback(
    (tag: string) => onViewPack?.(tag, scope),
    [onViewPack, scope]
  );
  const viewBucket = useCallback(
    (f: Partial<Filters>) => onViewBucket?.(f, scope),
    [onViewBucket, scope]
  );

  if (isLoading)
    return (
      <div className="dashboard">
        <div className="panel">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="skeleton skeleton-line" />
          ))}
        </div>
      </div>
    );
  if (error || !data) return <div className="panel">Failed to load stats.</div>;

  const past = tm.past;
  return (
    <div className="dashboard">
      <div className="sticky-head">
      <div className="dash-pool">
        <div className="seg">
          {SCOPES.map(([id, label, title]) => (
            <button
              key={id}
              className={scope === id ? "active" : ""}
              title={title}
              onClick={() => setScopePersist(id)}
            >
              {label}
            </button>
          ))}
        </div>
        {ruleset !== 0 && onPoolChange && <PoolSeg value={pool} onChange={onPoolChange} />}
        {ruleset === 3 && onKeysChange && (
          <KeysChips value={keys} onChange={onKeysChange} />
        )}
        {/* The gauges are drawn in the hero, every histogram, the rate columns
            and all their tooltips, the legend belongs with the scope, not
            above one grid it only appeared to control. Pushed right so the
            two families stay told apart on the same line. */}
        <GaugeLegend
          isHidden={gaugeHidden.isHidden}
          onToggle={gaugeHidden.toggle}
          ruleset={ruleset}
          countryLabel={countryLabel}
        />
      </div>
      {/* tabs ABOVE the time machine: the slider hides on the sessions tab
          (all-time, nothing to steer), and were it first, its disappearance
          would shift the tab buttons right as they are being clicked */}
      <div className="dash-tabs">
        {DASH_TABS.map(([id, label]) => (
          <button
            key={id}
            className={tab === id ? "active" : ""}
            onClick={() => setTabPersist(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {tm.points.length > 1 && tab !== "sessions" && (
        <TimeMachineBar points={tm.points} idx={tm.idx} onChange={tm.setIdx} />
      )}
      </div>
      <div className="dash-tab-body fade-swap" key={tab}>
      {tab === "overview" && (
      <>
      <Hero
        data={data}
        past={past}
        snapshot={tm.snapshot}
        ruleset={ruleset}
        pool={pool}
        keys={keys}
        scope={scope}
        countryLabel={countryLabel}
        gaugeHidden={gaugeHidden.isHidden}
        onViewStatuses={onViewBucket && ((statuses) => viewBucket({ statuses }))}
      />

      <HeatmapPanel cutoffDay={past?.day ?? null} ruleset={ruleset} pool={pool} keys={keys} scope={scope} year={hmYear} onYear={setHmYear} />

      <YearCurvePanel points={tm.points} dimmed={past != null} year={hmYear} />
      </>
      )}

      {tab === "sessions" && (
      <SessionsPanel ruleset={ruleset} pool={pool} keys={keys} scope={scope} />
      )}

      {tab === "breakdowns" && (
      <>
      <div className="dist-grid">
        {dists.map((d) => (
          <DistPanel
            key={d.title}
            title={d.title}
            rows={d.rows}
            gaugeHidden={gaugeHidden.isHidden}
            countryLabel={countryLabel}
            onView={onViewBucket && viewBucket}
          />
        ))}
      </div>

      <RateHistogram
        rows={rateRows}
        gaugeHidden={gaugeHidden.isHidden}
        countryLabel={countryLabel}
        onViewRate={onViewRate && viewRate}
      />
      </>
      )}

      {tab === "charts" && (
      <>
      <ScoreCurvePanel
        ruleset={ruleset}
        pool={pool}
        keys={keys}
        scope={scope}
        pastBuckets={tm.snapshot ? tm.snapshot.curve : null}
        pastDay={tm.snapshot ? tm.snapshot.day : null}
        onViewMaps={onViewBucket && viewBucket}
      />
      <AccScatterPanel
        ruleset={ruleset}
        pool={pool}
        keys={keys}
        scope={scope}
        at={tm.dayDebounced}
      />
      </>
      )}

      {tab === "packs" && (
      <PacksPanel
        ruleset={ruleset}
        at={tm.dayDebounced}
        pool={pool}
        keys={keys}
        scope={scope}
        onViewPack={onViewPack && viewPack}
      />
      )}
      </div>
    </div>
  );
}
