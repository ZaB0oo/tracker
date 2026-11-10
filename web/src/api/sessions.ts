import type { PoolMode } from "../types";
import { type DashScope, keysQ } from "./scope";

/** one play session: consecutive plays less than an hour apart */
export interface SessionEntry {
  start: string;
  end: string;
  sec: number;
  plays: number;
  /** scores of the session that are the map's current best */
  bests: number;
  /** first-ever clears earned in the session */
  newClears: number;
  /** the session's best pp is a local estimate */
  maxPpEst: number;
  classic: number;
  maxPp: number | null;
}

export interface Sessions {
  gapMin: number;
  summary: {
    count: number;
    longestSec: number;
    avgSec: number;
    avgPlays: number;
    /** wall-clock seconds across the sessions (short pauses included) */
    totalSec: number;
    /** real seconds spent in maps (each pass at its rate) */
    playSec: number;
  };
  /** every session, latest first (compact: sort/filter/page client-side) */
  sessions: SessionEntry[];
}

export async function fetchSessions(
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all",
  gapMin = 60
): Promise<Sessions> {
  const res = await fetch(
    `/api/sessions?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}&gap=${gapMin}`
  );
  if (!res.ok) throw new Error(`sessions: HTTP ${res.status}`);
  return res.json();
}

/** one score of a session, map identity included (detail panel) */
export interface SessionScore {
  id: number;
  mapId: number;
  at: string;
  rank: string;
  accuracy: number;
  std: number;
  classic: number | null;
  pp: number | null;
  mods: string;
  rate: number | null;
  fc_state: number;
  passed: number;
  combo: number;
  len: number | null;
  sr: number | null;
  /** star rating of the mods played (null: nomod, or not computed yet) */
  sr_mods: number | null;
  /** the map's max combo (converts: their own), for the combo/max display */
  map_max_combo: number | null;
  artist: string;
  title: string;
  diff: string;
  /** 1 when this score is the map's current best (counts on the leaderboard) */
  best: number;
  /** 1 when pp is a local estimate (unranked mods: the API gave none) */
  pp_est: number;
  /** beatmap status (1 ranked, 2 approved, 4 loved) */
  map_status: number;
  /** best classic score on the map BEFORE this play (null: first clear) */
  prev_best: number | null;
  /** grade of that previous best (null: first clear) */
  prev_grade: string | null;
  /** standardised score of that previous best (null: first clear) */
  prev_best_std: number | null;
  /** 1 when that previous best was an FC (null: first clear) */
  prev_best_fc: number | null;
}

export async function fetchSessionScores(
  start: string,
  end: string,
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all"
): Promise<{ scores: SessionScore[] }> {
  const res = await fetch(
    `/api/sessions/scores?start=${encodeURIComponent(start)}&end=${encodeURIComponent(
      end
    )}&ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}`
  );
  if (!res.ok) throw new Error(`session scores: HTTP ${res.status}`);
  return res.json();
}
