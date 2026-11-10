import type { PoolMode } from "../types";
import { keysQ } from "./scope";

export interface OverlayStats {
  totalMaps: number;
  clears: number;
  grades: Record<string, number>; // XH, X, SH, S, A, B, C, D
  fc: number;
  country: number;
  globalTops: {
    top1: number; top8: number; top15: number;
    top25: number; top50: number; top100: number;
  };
  rankedClassic: number;
  rankedWither: number;
  /** last play of THIS ruleset (null if none yet) */
  lastPlay: {
    artist: string;
    title: string;
    version: string;
    rank: string;
    at: string;
  } | null;
}

export async function fetchOverlayStats(
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = []
): Promise<OverlayStats> {
  const res = await fetch(
    `/api/overlay?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}`
  );
  if (!res.ok) throw new Error(`overlay: HTTP ${res.status}`);
  return res.json();
}

export interface OverlayMetric {
  id: number;
  name: string;
  kind: "count" | "ranked_score" | "std_score" | "pp" | "total_pp";
  /** countdown metric: a DECREASE is the progress (colored accordingly) */
  descending?: boolean;
  count: number;
  total: number; // maps matching the metric's map filters (0 for ranked_score/pp)
  /** final goal of the metric (0 = none set) */
  goal: number;
}

export async function fetchOverlayMetrics(ids: number[]): Promise<{ metrics: OverlayMetric[] }> {
  const res = await fetch(`/api/overlay-metrics?ids=${ids.join(",")}`);
  if (!res.ok) throw new Error(`overlay-metrics: HTTP ${res.status}`);
  return res.json();
}
