import type { ExtraGaugeKey, PoolMode, SkillCurveBucket, Stats } from "../types";
import { type DashScope, keysQ } from "./scope";

/** one all-time record: the map it happened on, its value and its date */
export interface RecordEntry {
  mapId: number;
  /** beatmapset id, for the card's cover background */
  setId: number;
  artist: string;
  title: string;
  diff: string;
  at: string;
  value: number | null;
  /** star records only: acronyms of the SR-affecting mods played */
  mods?: string[];
  /** star records only: playback rate of that play (1 = nomod speed) */
  rate?: number | null;
}

export interface Records {
  topClassic: RecordEntry | null;
  topPp: RecordEntry | null;
  bestFcSr: RecordEntry | null;
  bestSsSr: RecordEntry | null;
  peakCombo: RecordEntry | null;
  oldest: RecordEntry | null;
  averages: {
    acc: number | null;
    sr: number | null;
    len: number | null;
    fc: number;
    clears: number;
    classic: number | null;
  } | null;
  /** pool-wide aggregates over every pass, for the stat strip */
  stats: {
    scores: number;
    /** estimated seconds in-map: SUM(length / rate) over the passes */
    playtime: number | null;
    totalStd: number | null;
    totalClassic: number | null;
    /** nomod length of every cleared map, counted once (seconds) */
    clearTime: number | null;
    /** total runtime of the whole catalog in the pool/scope (seconds) */
    catalogTime: number | null;
    totalPp: number;
    /** official profile weighting: 0.95^i over the bests + bonus pp */
    weightedPp: number;
    /** same weighting from official pp only (no local estimates) */
    weightedPpOfficial: number;
    avgPp: number | null;
    /** mean global position over the scope's checked maps (live only) */
    avgGlobalRank: number | null;
  };
}

export async function fetchRecords(
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all",
  at: string | null = null
): Promise<Records> {
  const res = await fetch(
    `/api/records?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}${
      at ? `&day=${at}` : ""
    }`
  );
  if (!res.ok) throw new Error(`records: HTTP ${res.status}`);
  return res.json();
}

/** one best per map: [beatmap_id, stars, accuracy, fc_state, grade 0-7] */
export type ScatterPoint = [number, number, number, number, number];

/** names of a handful of maps (scatter tooltip), keyed by beatmap id */
export async function fetchMapNames(
  ids: number[]
): Promise<{ names: Record<number, string> }> {
  const res = await fetch(`/api/map-names?ids=${ids.join(",")}`);
  if (!res.ok) throw new Error(`map-names: HTTP ${res.status}`);
  return res.json();
}

export async function fetchScatter(
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all",
  day: string | null = null
): Promise<{ points: ScatterPoint[] }> {
  const res = await fetch(
    `/api/scatter?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}${
      day ? `&day=${day}` : ""
    }`
  );
  if (!res.ok) throw new Error(`scatter: HTTP ${res.status}`);
  return res.json();
}

export async function fetchSkillCurve(
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all"
): Promise<{ buckets: SkillCurveBucket[] }> {
  const res = await fetch(
    `/api/skill-curve?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}`
  );
  if (!res.ok) throw new Error(`skill-curve: HTTP ${res.status}`);
  return res.json();
}

export interface DailyStats {
  year: number;
  years: { min: number; max: number };
  days: { d: string; c: number }[];
  streak: { current: number; longest: number; best: { d: string; c: number } };
}

export async function fetchDaily(
  year?: number,
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all"
): Promise<DailyStats> {
  const res = await fetch(
    `/api/daily?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}${year ? `&year=${year}` : ""}`
  );
  if (!res.ok) throw new Error(`daily: HTTP ${res.status}`);
  return res.json();
}

export interface TimelinePoint {
  day: string;
  /** catalog size at that date (maps ranked/loved on or before it) */
  total: number;
  totalRanked: number;
  totalLoved: number;
  clears: number;
  clearsRanked: number;
  clearsLoved: number;
  fc: number;
  fcRanked: number;
  fcLoved: number;
  ranked: number;
  country: number;
  countryRanked: number;
  countryLoved: number;
  /** counts per tier, ordered D, C, B, A, S, SH, X, XH */
  grades: number[];
  gradesRanked: number[];
  gradesLoved: number[];
  /** cumulative global-top counts, ordered top 1, 8, 15, 25, 50, 100 */
  topsRanked: number[];
  topsLoved: number[];
  onemRanked: number;
  onemLoved: number;
}

export async function fetchTimeline(
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all"
): Promise<{
  tiers: string[];
  points: TimelinePoint[];
}> {
  const res = await fetch(
    `/api/timeline?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}`
  );
  if (!res.ok) throw new Error(`timeline: HTTP ${res.status}`);
  return res.json();
}

/** the extra gauges follow EXTRA_GAUGE_KEYS; the tops are replayed from the
 * global events (a position with no event is dated at the best score) */
export interface SnapshotBucket
  extends Partial<Record<ExtraGaugeKey, number>> {
  bucket: string | number;
  total: number;
  played: number;
  fc: number;
  country: number;
}

export interface Snapshot {
  day: string;
  /** per-status aggregates for the hero rows (bucket: "ranked" | "loved") */
  byStatus: SnapshotBucket[];
  bySr: SnapshotBucket[];
  byYear: SnapshotBucket[];
  byLen: SnapshotBucket[];
  byCombo: SnapshotBucket[];
  byAr: SnapshotBucket[];
  byOd: SnapshotBucket[];
  byCs: SnapshotBucket[];
  byHp: SnapshotBucket[];
  /** rate of the BEST at that date (bucket = rate * 10, 5..20) */
  byRate: SnapshotBucket[];
  /** FC state of the bests at that date (same shape as Stats.fc) */
  fc: { fc_state: number; c: number }[];
  globalTops: {
    top1: number; top8: number; top15: number;
    top25: number; top50: number; top100: number; checked: number;
  };
  /** ranked score at that date, same three units as the live hero */
  scoreSums: { lazer: number; classic: number; wither: number };
  /** realistic missing at that date, curve re-fitted on the bests of the day */
  missingSums: { missing: number; missingClassic: number; missingWither: number };
  /** that day's skill curve, same shape as /skill-curve's buckets */
  curve: SkillCurveBucket[];
}

export async function fetchSnapshot(
  day: string,
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all"
): Promise<Snapshot> {
  const res = await fetch(
    `/api/snapshot?day=${day}&ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}`
  );
  if (!res.ok) throw new Error(`snapshot: HTTP ${res.status}`);
  return res.json();
}

export async function fetchStats(
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all"
): Promise<Stats> {
  const res = await fetch(
    `/api/stats?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}`
  );
  if (!res.ok) throw new Error(`stats: HTTP ${res.status}`);
  return res.json();
}
