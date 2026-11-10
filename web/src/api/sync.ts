import type { SyncStatus } from "../types";

/** Manual import of one beatmapset by id (existing route, backfills right after). */
export async function postImportAny(input: string): Promise<{
  ok: boolean;
  error?: string;
  kind?: string;
  setId?: number;
  /** pool growth label from the server, e.g. "+3 osu! ranked" or "no new map" */
  added?: string;
  statuses?: Record<string, number>;
}> {
  const res = await fetch("/api/sync/import-any", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input }),
  });
  return res.json();
}

/**
 * Catalog verification against a local data.ppy.sh dump file. Not scoped to a
 * ruleset: one archive holds every mode's beatmaps, so a single pass (the
 * decompression is the slow part) checks them all.
 */
export async function postVerifyDump(
  path: string
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch("/api/sync/verify-dump", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  return res.json();
}

export async function fetchSyncStatus(): Promise<SyncStatus> {
  const res = await fetch("/api/sync/status");
  if (!res.ok) throw new Error(`sync: HTTP ${res.status}`);
  return res.json();
}

export async function postSync(
  action:
    | "start"
    | "pause"
    | "resume"
    | "poll-now"
    | "delta-now"
    | "country-sweep"
    | "country-pause"
    | "global-sweep"
    | "global-pause"
    | "global-recheck-all"
    | "recompute"
    | `start-ruleset/${number}`
    | `backfill-pause/${number}`
    | `backfill-resume/${number}`
    | "refresh-top-pp"
    | "repair-catalog"
    | "rebackfill"
    | "catalog-full?force=1"
    | `catalog-full?force=1&ruleset=${number}`
    | `refresh-top-pp?ruleset=${number}`
    | `global-recheck-all?ruleset=${number}`
    | `rebackfill?ruleset=${number}`
): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/sync/${action}`, { method: "POST" });
  return res.json().catch(() => ({}));
}

export async function postClearErrors(): Promise<void> {
  await fetch("/api/sync/clear-errors", { method: "POST" });
}

export interface VersionInfo {
  current: string;
  desktop?: boolean;
  update: { version: string; url: string } | null;
}

export async function fetchVersion(): Promise<VersionInfo> {
  const res = await fetch("/api/version");
  if (!res.ok) throw new Error(`version: HTTP ${res.status}`);
  return res.json();
}
