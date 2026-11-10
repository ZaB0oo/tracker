import type { PoolMode } from "../types";
import { type DashScope, keysQ } from "./scope";

/** Whether direct import into osu!lazer is configured on the server. */
export interface PackRow {
  tag: string;
  name: string;
  type: string;
  date: string | null;
  total: number;
  played: number;
  fced: number;
}

export interface PacksResponse {
  synced: number;
  pending: number;
  categories: { type: string; packs: PackRow[] }[];
}

export async function fetchPacks(
  ruleset = 0,
  at?: string | null,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all"
): Promise<PacksResponse> {
  const res = await fetch(
    `/api/packs?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}${at ? `&at=${at}` : ""}`
  );
  if (!res.ok) throw new Error(`packs: HTTP ${res.status}`);
  return res.json();
}

export interface PackMapRow {
  id: number;
  artist: string;
  title: string;
  version: string;
  status: number;
  ranked_date: string | null;
  star_rating: number | null;
  played: number;
  grade: string | null;
  fc_state: number | null;
  accuracy: number | null;
}

export interface PackDetail {
  tag: string;
  name: string;
  type: string;
  date: string | null;
  url: string | null;
  /** time-machine day the state was replayed at (null = live) */
  at?: string | null;
  maps: PackMapRow[];
}

export async function fetchPackDetail(
  tag: string,
  ruleset = 0,
  at?: string | null,
  pool: PoolMode = "all",
  keys: string[] = [],
  scope: DashScope = "all"
): Promise<PackDetail> {
  const res = await fetch(
    `/api/packs/${encodeURIComponent(tag)}?ruleset=${ruleset}&pool=${pool}${keysQ(keys)}&scope=${scope}${at ? `&at=${at}` : ""}`
  );
  if (!res.ok) throw new Error(`pack: HTTP ${res.status}`);
  return res.json();
}

export async function postPacksImport(): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch("/api/packs/import", { method: "POST" });
  return res.json();
}
