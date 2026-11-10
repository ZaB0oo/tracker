import type { PoolMode } from "../types";
import { type DashScope, keysQ } from "./scope";

export interface ClearRow {
  id: number;
  ended_at: string;
  rank: string;
  accuracy: number;
  total_score: number;
  classic_total_score: number | null;
  mods: string;
  /** playback rate of the play (null/1 = normal speed) */
  rate: number | null;
  fc_state: number;
  pp: number | null;
  beatmap_id: number;
  version: string;
  star_rating: number | null;
  /** star rating of the mods played (null: nomod, or not computed yet) */
  sr_mods: number | null;
  artist: string;
  title: string;
  /** 1 when this score is the map's current best (counts on the leaderboard) */
  best: number;
}

export async function fetchClears(
  offset: number,
  limit: number,
  day?: string,
  ruleset = 0,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all"
): Promise<{ rows: ClearRow[]; total: number }> {
  const dayQ = day ? `&day=${day}` : "";
  const res = await fetch(
    `/api/clears?offset=${offset}&limit=${limit}&ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}${dayQ}`
  );
  if (!res.ok) throw new Error(`clears: HTTP ${res.status}`);
  return res.json();
}

export interface CountryEvent {
  id: number;
  event: "gained" | "lost";
  at: string;
  score_at: string | null;
  by_user_id: number | null;
  by_username: string | null;
  beatmap_id: number;
  version: string;
  star_rating: number | null;
  /** star rating of the mods played (null: nomod, or not computed yet) */
  sr_mods: number | null;
  artist: string;
  title: string;
  /** "lost" rows: date of the score that took the #1 back (null: not yet) */
  resniped_at: string | null;
}

/** country history filter: the two resnipe values refine "lost" */
export type CountryFilter = "gained" | "lost" | "resniped" | "notresniped";

export async function fetchCountryHistory(
  offset: number,
  limit: number,
  event?: CountryFilter,
  ruleset = 0
): Promise<{ rows: CountryEvent[]; total: number }> {
  const p = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
    ruleset: String(ruleset),
  });
  if (event) p.set("event", event);
  const res = await fetch(`/api/country-history?${p.toString()}`);
  if (!res.ok) throw new Error(`country-history: HTTP ${res.status}`);
  return res.json();
}

export interface GlobalEvent {
  id: number;
  at: string;
  old_rank: number | null;
  new_rank: number | null;
  beatmap_id: number;
  version: string;
  star_rating: number | null;
  /** star rating of the mods played (null: nomod, or not computed yet) */
  sr_mods: number | null;
  artist: string;
  title: string;
}

export async function fetchGlobalHistory(
  offset: number,
  limit: number,
  event?: "gained" | "lost",
  ruleset = 0
): Promise<{ rows: GlobalEvent[]; total: number }> {
  const p = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
    ruleset: String(ruleset),
  });
  if (event) p.set("event", event);
  const res = await fetch(`/api/global-history?${p.toString()}`);
  if (!res.ok) throw new Error(`global-history: HTTP ${res.status}`);
  return res.json();
}
