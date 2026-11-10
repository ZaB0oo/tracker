import type { PoolMode } from "../types";

// ---------- Profile pp ----------

export interface PpTopRow {
  beatmap_id: number;
  pp: number;
  rank: string;
  accuracy: number;
  ended_at: string;
  version: string;
  star_rating: number | null;
  artist: string;
  title: string;
  /** playback rate of the play (1 or null = nomod speed) */
  rate: number | null;
  /** mod acronyms (CL included, it affects pp) */
  mods_list: string[];
  /** star rating with the play's mods (cached; null until fetched) */
  sr_mods: number | null;
}

/** Top pp plays of a pp metric, cumulative up to the end of the period. */
export async function fetchMetricPpTop(
  id: number,
  period: string
): Promise<{ rows: PpTopRow[] }> {
  const res = await fetch(
    `/api/metrics/${id}/pp-top?period=${encodeURIComponent(period)}`
  );
  if (!res.ok) throw new Error(`pp-top: HTTP ${res.status}`);
  return res.json();
}

// ---------- Custom metrics ----------

export interface Range {
  min: number | null;
  max: number | null;
}

export interface MetricScoreConds {
  fc: "none" | "any" | "pfc" | "nonfc";
  minGrade: string | null;
  /** exact grades the score must have (subset of XH X SH S A B C D) */
  grades?: string[] | null;
  minScore: number | null;
  /** upper bound on standardized score */
  maxScore?: number | null;
  minClassic: number | null;
  acc?: Range;
  /** playback rate of the score (lazer 0.5x-2.0x; 1 = nomod speed) */
  rate?: Range;
  /** score pp range (loved/unranked scores have none and never match a bound) */
  pp?: Range;
  allowedMods: string[] | null;
  requiredMods: string[] | null;
  /** must include AT LEAST ONE of these; "NM" also accepts nomod scores */
  anyMods?: string[] | null;
  counts: {
    n100: Range;
    n50: Range;
    nMiss: Range;
    nSliderEnd: Range;
    imperfections: Range;
  };
  /** generic per-statistic bounds (non-std hit results, osu-web keys) */
  hits?: Record<string, Range>;
}

export interface MetricMapConds {
  srMin: number | null; srMax: number | null;
  yearMin: number | null; yearMax: number | null;
  lenMin: number | null; lenMax: number | null;
  arMin: number | null; arMax: number | null;
  odMin: number | null; odMax: number | null;
  csMin: number | null; csMax: number | null;
  hpMin: number | null; hpMax: number | null;
  comboMin: number | null; comboMax: number | null;
  bpmMin: number | null; bpmMax: number | null;
  statuses: number[];
  country1: boolean;
  /** my global leaderboard position range (needs the global tops sweep) */
  globalTopMin?: number | null;
  globalTopMax?: number | null;
  ids?: number[] | null;
  query?: string | null;
}

export type MetricBreakdown =
  | "sr" | "year" | "length" | "combo" | "ar" | "od" | "cs" | "hp";

export interface MetricParams {
  kind: "count" | "ranked_score" | "std_score" | "pp" | "total_pp";
  /** ruleset the metric lives in (default 0 = osu!std) */
  ruleset?: number;
  /** map pool for non-std rulesets (converts included by default) */
  pool?: PoolMode;
  /** mania only: key-count restriction ("4", "7", "other") */
  keys?: string[];
  score: MetricScoreConds;
  map: MetricMapConds;
  /** dimension of the per-bucket completion on the card (default sr) */
  breakdown?: MetricBreakdown;
  /** count kind (countdown): the conditions select the maps still TO FIX;
   * the count heads to 0, with downward milestones */
  descending?: boolean;
  /** countdown only: conditions describe the GOAL, counts the played maps
   * whose best does not meet it yet (exact complement of the goal count) */
  invert?: boolean;
  /** optional FINAL goal for the metric's value (e.g. 1T ranked score):
   * second progress line on the card and the overlay. Ascending only. */
  goal?: number;
  progressMode: "milestone" | "total";
  step: number;
  /** count metrics: `step` is a PERCENTAGE of the map total, not a map count */
  stepPct?: boolean;
  showEvolution: boolean;
}

export interface Metric {
  id: number;
  name: string;
  params: MetricParams;
  count: number;
  total: number;
  step: number;
  milestones: { threshold: number; at: string }[];
  evolution: { period: string; value: number }[] | null;
  byBucket: { bucket: number | string; value: number; total: number }[];
  /** weighted-pp extras (kind "pp" only) */
  pp?: { bonus: number; scoreCount: number };
}

export async function fetchMetrics(
  granularity: "month" | "day"
): Promise<{ metrics: Metric[] }> {
  const res = await fetch(`/api/metrics?granularity=${granularity}`);
  if (!res.ok) throw new Error(`metrics: HTTP ${res.status}`);
  return res.json();
}

export async function previewMetric(
  params: MetricParams
): Promise<{
  count: number;
  byBucket: { bucket: number | string; value: number; total: number }[];
}> {
  const res = await fetch("/api/metrics/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!res.ok) throw new Error(`preview: HTTP ${res.status}`);
  return res.json();
}

export async function postMetric(payload: {
  name: string;
  params: MetricParams;
}): Promise<void> {
  const res = await fetch("/api/metrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const j = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(j?.error ?? `metrics: HTTP ${res.status}`);
  }
}

export async function putMetric(payload: {
  id: number;
  name: string;
  params: MetricParams;
}): Promise<void> {
  const res = await fetch(`/api/metrics/${payload.id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: payload.name, params: payload.params }),
  });
  if (!res.ok) {
    const j = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(j?.error ?? `metrics: HTTP ${res.status}`);
  }
}

/** Persists the display order (full id list, in order). */
export async function reorderMetrics(ids: number[]): Promise<void> {
  const res = await fetch("/api/metrics/reorder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
  if (!res.ok) throw new Error(`metrics: HTTP ${res.status}`);
}

export async function deleteMetric(id: number): Promise<void> {
  const res = await fetch(`/api/metrics/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`metrics: HTTP ${res.status}`);
}

/** posts the metric's progress to the Discord webhook (server-side cooldown) */
export async function postMetricDiscord(id: number, conds?: string): Promise<void> {
  const res = await fetch(`/api/metrics/${id}/discord`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conds }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `metrics: HTTP ${res.status}`);
  }
}

export const DEFAULT_METRIC_PARAMS: MetricParams = {
  keys: [],
  kind: "count",
  score: {
    fc: "none",
    minGrade: null,
    grades: null,
    minScore: null,
    maxScore: null,
    minClassic: null,
    acc: { min: null, max: null },
    rate: { min: null, max: null },
    pp: { min: null, max: null },
    allowedMods: null,
    requiredMods: null,
    anyMods: null,
    counts: {
      n100: { min: null, max: null },
      n50: { min: null, max: null },
      nMiss: { min: null, max: null },
      nSliderEnd: { min: null, max: null },
      imperfections: { min: null, max: null },
    },
  },
  map: {
    srMin: null, srMax: null, yearMin: null, yearMax: null,
    lenMin: null, lenMax: null, arMin: null, arMax: null,
    odMin: null, odMax: null, csMin: null, csMax: null,
    hpMin: null, hpMax: null, comboMin: null, comboMax: null,
    bpmMin: null, bpmMax: null, statuses: [], country1: false,
    globalTopMin: null, globalTopMax: null, ids: null,
    query: null,
  },
  breakdown: "sr",
  descending: false,
  progressMode: "milestone",
  step: 1000,
  showEvolution: true,
};

/** Real catalog maxima, used as slider bounds in the metric builder. */
export interface FilterBounds {
  sr: number | null;
  len: number | null;
  combo: number | null;
  bpm: number | null;
  yearMin: number | null;
  globalMax: number | null;
  /** highest pp among my scores */
  pp: number | null;
  /** highest standardized score (mod multipliers push it past 1M) */
  stdMax: number | null;
}

export async function fetchFilterBounds(ruleset = 0): Promise<FilterBounds> {
  const res = await fetch(`/api/metrics/filter-bounds?ruleset=${ruleset}`);
  if (!res.ok) throw new Error(`filter-bounds: HTTP ${res.status}`);
  return res.json();
}
