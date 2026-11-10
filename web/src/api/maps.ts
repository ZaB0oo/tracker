import type { Filters, MapDetail, TableResponse } from "../types";

export async function fetchMapDetail(id: number, ruleset = 0): Promise<MapDetail> {
  const res = await fetch(`/api/map/${id}?ruleset=${ruleset}`);
  if (!res.ok) throw new Error(`map: HTTP ${res.status}`);
  return res.json();
}

export function buildTableQuery(
  filters: Filters,
  sort: { id: string; desc: boolean }[],
  offset: number,
  limit: number
): string {
  const p = new URLSearchParams();
  p.set("mode", filters.mode);
  if (filters.ruleset) p.set("ruleset", String(filters.ruleset));
  if (filters.pool) p.set("pool", filters.pool);
  if (filters.keys.length) p.set("keys", filters.keys.join(","));
  if (filters.oneMillion) p.set("oneMillion", "1");
  p.set("offset", String(offset));
  p.set("limit", String(limit));
  if (sort.length)
    p.set("sort", sort.map((s) => `${s.id}:${s.desc ? "desc" : "asc"}`).join(","));
  if (filters.played) p.set("played", filters.played);
  if (filters.q) p.set("q", filters.q);
  if (filters.grades.length) p.set("grades", filters.grades.join(","));
  if (filters.fcState.length) p.set("fcState", filters.fcState.join(","));
  if (filters.statuses.length) p.set("statuses", filters.statuses.join(","));
  if (filters.mods) p.set("mods", filters.mods);
  if (filters.countryFirst === "yes") p.set("countryFirst", "1");
  if (filters.countryFirst === "no") p.set("countryFirst", "0");
  // one id or several (union). The direction (missing / to fix) is derived
  // per metric server-side, so nothing else needs to be sent.
  if (filters.metricMissing?.ids.length)
    p.set("metricMissing", filters.metricMissing.ids.join(","));
  if (filters.platform) p.set("platform", filters.platform);
  // hit counts: one JSON param, empty bounds dropped so the URL stays short
  // and an all-empty filter never reaches the server
  const hits = Object.fromEntries(
    Object.entries(filters.hits ?? {})
      .map(([k, r]) => [
        k,
        {
          ...(r.min !== "" ? { min: Number(r.min) } : {}),
          ...(r.max !== "" ? { max: Number(r.max) } : {}),
        },
      ])
      .filter(([, r]) => Object.keys(r as object).length > 0)
  );
  if (Object.keys(hits).length) p.set("hits", JSON.stringify(hits));
  for (const k of [
    "srMin", "srMax", "arMin", "arMax", "odMin", "odMax", "hpMin", "hpMax",
    "csMin", "csMax", "lenMin", "lenMax", "comboMin", "comboMax",
    "globalTopMin", "globalTopMax", "rateMin", "rateMax", "ppMin", "ppMax",
    "missingMin", "missingMax", "multMin", "multMax",
    "rankedFrom", "rankedTo", "playedFrom", "playedTo",
  ] as const) {
    if (filters[k] !== "") p.set(k, filters[k]);
  }
  // The score bounds are typed in the displayed unit; the server keeps one
  // param per unit, so the toggle decides which pair gets filled.
  const unit = filters.mode === "classic" ? "classic" : "std";
  if (filters.scoreMin !== "") p.set(`${unit}Min`, filters.scoreMin);
  if (filters.scoreMax !== "") p.set(`${unit}Max`, filters.scoreMax);
  return p.toString();
}

export async function fetchTable(
  filters: Filters,
  sort: { id: string; desc: boolean }[],
  offset: number,
  limit: number
): Promise<TableResponse> {
  const res = await fetch(`/api/table?${buildTableQuery(filters, sort, offset, limit)}`);
  if (!res.ok) throw new Error(`table: HTTP ${res.status}`);
  return res.json();
}

/** Download URL for a legacy collection.db built from the current filters. */
export function collectionExportUrl(filters: Filters, name: string): string {
  return `/api/export-collection?${buildTableQuery(filters, [], 0, 1)}&name=${encodeURIComponent(name)}`;
}

export interface LazerImportResult {
  mapCount: number;
  created: number;
  updated: number;
  hashes: number;
  invalid: number;
  /** hashes swapped for the locally-installed version of the same beatmap */
  remapped: number;
  /** maps not installed in lazer (kept; appear once downloaded) */
  notInstalled: number;
}

export async function fetchLazerImportStatus(): Promise<{ available: boolean }> {
  const res = await fetch("/api/lazer-import/status");
  if (!res.ok) return { available: false };
  return res.json();
}

export interface LazerCollection {
  name: string;
  count: number;
  /** YYYY-MM-DD */
  lastModified: string;
}

/**
 * Collections already in lazer. Never throws: an old importer or a locked
 * database just means "no list", and the import must stay usable.
 */
export async function fetchLazerCollections(): Promise<LazerCollection[]> {
  try {
    const res = await fetch("/api/lazer-import/collections");
    if (!res.ok) return [];
    const json = (await res.json()) as { collections?: LazerCollection[] };
    return json.collections ?? [];
  } catch {
    return [];
  }
}

/**
 * Imports the maps matching the filters straight into osu!lazer. Merge by
 * default; `replace` empties a same-name collection first.
 */
export async function lazerImport(
  filters: Filters,
  name: string,
  replace = false
): Promise<LazerImportResult> {
  const res = await fetch(
    `/api/lazer-import?${buildTableQuery(filters, [], 0, 1)}&name=${encodeURIComponent(name)}${replace ? "&replace=1" : ""}`,
    { method: "POST" }
  );
  const json = (await res.json()) as LazerImportResult & { ok: boolean; error?: string };
  if (!res.ok || !json.ok) throw new Error(json.error ?? `lazer import: HTTP ${res.status}`);
  return json;
}
