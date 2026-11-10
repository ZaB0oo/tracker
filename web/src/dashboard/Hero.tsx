import { useMemo } from "react";
import type { Snapshot, TimelinePoint } from "../api/dashboard";
import type { DashScope } from "../api/scope";
import { displayGrade, fmtNum } from "../lib/format";
import { useDisplayPrefs } from "../lib/prefs";
import {
  EXTRA_GAUGE_KEYS,
  type ExtraGaugeKey,
  FC_LABELS,
  GRADE_ORDER,
  type PoolMode,
  type Stats,
} from "../types";
import { GradeBadge } from "../ui/GradeBadge";
import { Bar } from "./CompletionBar";
import { HeroRecords } from "./Records";
import { StatsStrip } from "./StatsStrip";

type Gauges = Partial<Record<ExtraGaugeKey, number | null>>;

// timeline tiers are ordered D..XH; the grid shows XH..D
const TIER_IDX: Record<string, number> = { D: 0, C: 1, B: 2, A: 3, S: 4, SH: 5, X: 6, XH: 7 };

/** The gauges of one status at a past day, rebuilt from its timeline point. */
function pastGauges(
  g: number[] | undefined,
  tops: number[] | undefined,
  clearsN: number,
  fcN: number,
  onem: number
): Gauges {
  return {
    nonfc: clearsN - fcN,
    ss: (g?.[6] ?? 0) + (g?.[7] ?? 0),
    gradeS: (g?.[4] ?? 0) + (g?.[5] ?? 0),
    gradeA: g?.[3] ?? 0,
    gradeB: g?.[2] ?? 0,
    gradeC: g?.[1] ?? 0,
    gradeD: g?.[0] ?? 0,
    onem,
    top1: tops?.[0] ?? 0,
    top8: tops?.[1] ?? 0,
    top15: tops?.[2] ?? 0,
    top25: tops?.[3] ?? 0,
    top50: tops?.[4] ?? 0,
    top100: tops?.[5] ?? 0,
  };
}

/**
 * The essentials at a glance: completion, country #1s and global tops, ranked
 * and missing score, grades, then the records and the stat tiles.
 *
 * Under the time machine the counters come from the timeline point of the
 * selected day (instant, the whole card moves with the slider), and the
 * sums that need a replay (score, missing, FC split, tops) from its snapshot.
 */
export function Hero({
  data,
  past,
  snapshot,
  ruleset,
  pool,
  keys,
  scope,
  countryLabel,
  gaugeHidden,
  onViewStatuses,
}: {
  data: Stats;
  past: TimelinePoint | null;
  snapshot: Snapshot | null;
  ruleset: number;
  pool: PoolMode;
  keys: string[];
  scope: DashScope;
  countryLabel: string;
  gaugeHidden: (key: string) => boolean;
  /** double-click a completion bar: open the Maps tab on these statuses */
  onViewStatuses?: (statuses: string[]) => void;
}) {
  const prefs = useDisplayPrefs();
  // witherscore is an osu!std-only proposal
  const isStd = ruleset === 0;
  const t = data.totals;
  // StatsStrip is memoized: an inline object literal re-rendered the whole
  // strip (glow and count-up included) on every time-machine tick
  const completion = useMemo(
    () =>
      scope === "ranked"
        ? { done: t.ranked_played ?? 0, total: t.ranked_total }
        : scope === "loved"
          ? { done: t.loved_played ?? 0, total: t.loved_total }
          : { done: t.played, total: t.total },
    [t, scope]
  );
  const eff = {
    total: past ? past.total : t.total,
    totalRanked: past ? past.totalRanked : t.ranked_total,
    totalLoved: past ? past.totalLoved : t.loved_total,
    played: past ? past.clears : t.played ?? 0,
    rankedPlayed: past ? past.clearsRanked : t.ranked_played ?? 0,
    lovedPlayed: past ? past.clearsLoved : t.loved_played ?? 0,
    fc: past ? past.fc : t.fc ?? 0,
    fcRanked: past ? past.fcRanked : t.fc_ranked ?? 0,
    fcLoved: past ? past.fcLoved : t.fc_loved ?? 0,
    country: past ? past.country : t.country_firsts ?? 0,
    countryRanked: past ? past.countryRanked : t.country_ranked ?? 0,
    countryLoved: past ? past.countryLoved : t.country_loved ?? 0,
    rankedClassic: past ? past.ranked : data.scoreSums.classic,
  };
  const missingNow = snapshot ? snapshot.missingSums : data.scoreSums;
  const scoreNow = snapshot ? snapshot.scoreSums : data.scoreSums;
  const fcNow = snapshot ? snapshot.fc : data.fc;
  const topsNow = snapshot ? snapshot.globalTops : data.globalTops;

  // Gauge rows of the completion bars. In the past everything comes from the
  // timeline point: exact grades from the per-status tier counts (silvers
  // folded in), non-FC derived from clears - FC, tops replayed from the rank
  // events.
  const stRanked: Gauges | undefined = past
    ? pastGauges(past.gradesRanked, past.topsRanked, past.clearsRanked, past.fcRanked, past.onemRanked ?? 0)
    : data.byStatus?.find((b) => b.bucket === "ranked");
  const stLoved: Gauges | undefined = past
    ? pastGauges(past.gradesLoved, past.topsLoved, past.clearsLoved, past.fcLoved, past.onemLoved ?? 0)
    : data.byStatus?.find((b) => b.bucket === "loved");
  const barRow = (played: number, country: number, fc: number, st: Gauges | undefined) => ({
    played, country, fc,
    ...(Object.fromEntries(EXTRA_GAUGE_KEYS.map((k) => [k, st?.[k]])) as Gauges),
  });
  const rows: [which: DashScope, label: string, row: ReturnType<typeof barRow>, total: number][] = [
    [
      "all",
      "Global",
      barRow(
        eff.played, eff.country, eff.fc,
        Object.fromEntries(
          EXTRA_GAUGE_KEYS.map((k) => [k, (stRanked?.[k] ?? 0) + (stLoved?.[k] ?? 0)])
        ) as Record<ExtraGaugeKey, number>
      ),
      eff.total,
    ],
    ["ranked", "Ranked", barRow(eff.rankedPlayed, eff.countryRanked, eff.fcRanked, stRanked), eff.totalRanked],
    ["loved", "Loved", barRow(eff.lovedPlayed, eff.countryLoved, eff.fcLoved, stLoved), eff.totalLoved],
  ];
  // the scope narrows the bars: Global only under All, never the other status
  const shown = rows.filter(([which]) =>
    which === "all" ? scope === "all" : which === "ranked" ? scope !== "loved" : scope !== "ranked"
  );
  const statusesOf = (which: DashScope) =>
    which === "ranked" ? ["1", "2"] : which === "loved" ? ["4"] : [];

  // all grades, zeros included (fixed 2x4 grid like the share card)
  const grades = GRADE_ORDER.map((g) => ({
    g,
    c: past ? past.grades[TIER_IDX[g]] ?? 0 : data.grades.find((x) => x.grade === g)?.c ?? 0,
  }));
  const scoreUnit = ruleset === 3 ? "Score" : "Classic Score";

  return (
    <div className="card hero">
      <div className="hero-bars">
        <h3>Completion</h3>
        {shown.map(([which, label, row, total]) => (
          <div
            key={which}
            className={`dist-row${onViewStatuses ? " dist-row-view" : ""}`}
            onDoubleClick={onViewStatuses ? () => onViewStatuses(statusesOf(which)) : undefined}
          >
            <span className="dist-label">{label}</span>
            <Bar row={row} total={total} gaugeHidden={gaugeHidden} countryLabel={countryLabel} label={label} />
          </div>
        ))}
      </div>
      <div className="hero-stat hero-country">
        <h3>{countryLabel}</h3>
        <div className="hero-mid gold-text">{fmtNum(eff.country)}</div>
        {topsNow.checked > 0 && (
          <>
            <h3 className="hero-sub">Global tops</h3>
            <div className="global-tops">
              {(
                [
                  ["Top 1", topsNow.top1],
                  ["Top 8", topsNow.top8],
                  ["Top 15", topsNow.top15],
                  ["Top 25", topsNow.top25],
                  ["Top 50", topsNow.top50],
                  ["Top 100", topsNow.top100],
                ] as const
              ).map(([label, v]) => (
                <div key={label} className="grade-pill" title="Global leaderboard positions (cumulative)">
                  <b className="gt-label">{label}</b> {fmtNum(v)}
                </div>
              ))}
            </div>
          </>
        )}
        <small>out of {fmtNum(eff.played)} maps played</small>
      </div>
      <div className="hero-stat">
        <h3>Ranked score</h3>
        <div className="big">
          {fmtNum(snapshot ? scoreNow.classic : eff.rankedClassic)}{" "}
          <span className="big-unit">{scoreUnit}</span>
        </div>
        {prefs.wither && isStd && (
          <div className="big">
            {fmtNum(scoreNow.wither)} <span className="big-unit">Wither Score</span>
          </div>
        )}
        {ruleset !== 3 && <small>Standardised: {fmtNum(scoreNow.lazer)}</small>}
      </div>
      <div className="hero-stat">
        <h3>Missing score (estimate)</h3>
        <div className="big accent">
          {fmtNum(missingNow.missingClassic)}{" "}
          <span className="big-unit">{scoreUnit}</span>
        </div>
        {prefs.wither && isStd && (
          <div className="big accent">
            {fmtNum(missingNow.missingWither)}{" "}
            <span className="big-unit">Wither Score</span>
          </div>
        )}
        {ruleset !== 3 && <small>Standardised: {fmtNum(missingNow.missing)}</small>}
      </div>
      <div className="hero-stat hero-grades">
        <h3>Grades</h3>
        <div className="grade-grid">
          {grades.map(({ g, c }) => (
            <div key={g} className="grade-cell2">
              <GradeBadge grade={g} width={48} title={displayGrade(g)} />
              <span>{fmtNum(c)}</span>
            </div>
          ))}
        </div>
        <div className="grade-dist">
          {fcNow.map((f) => (
            <div key={f.fc_state} className="grade-pill">
              <b className={`fc fc-${f.fc_state}`}>{FC_LABELS[f.fc_state]}</b>{" "}
              {fmtNum(f.c)}
            </div>
          ))}
          {ruleset === 3 && (
            <div className="grade-pill" title="Maps with a perfect 1,000,000 play">
              <b className="fc fc-0">1M</b>{" "}
              {fmtNum(
                past
                  ? scope === "loved"
                    ? past.onemLoved
                    : scope === "ranked"
                      ? past.onemRanked
                      : past.onemRanked + past.onemLoved
                  : data.oneMillions
              )}
            </div>
          )}
        </div>
      </div>
      <HeroRecords ruleset={ruleset} pool={pool} keys={keys} scope={scope} dimmed={past != null} />
      <StatsStrip
        ruleset={ruleset}
        pool={pool}
        keys={keys}
        scope={scope}
        dimmed={past != null}
        completion={completion}
        grades={data.grades}
        rankedClassic={data.scoreSums.classic}
      />
    </div>
  );
}
