/**
 * What the sync is doing right now: the status shown in the sync bar, the
 * activity feed, the error list and the "is X running" flags. Every background
 * task writes here; nothing here knows about the tasks.
 */
import { config } from "../config.js";
import { getDb, getState } from "../db/db.js";
import { limiter } from "../osu/http.js";

type Phase =
  | "idle"
  | "catalog"
  | "enrich"
  | "backfill"
  | "done"
  | "error";

interface ActivityEntry {
  at: string;
  source: string;
  text: string;
}

export interface DaemonStatus {
  phase: Phase;
  message: string;
  messageAt: string | null; // timestamp of the last message (UI freshness)
  backfill: { fetched: number; total: number; running: boolean };
  enrich: { done: number; total: number };
  lastPollAt: string | null;
  lastPollNewScores: number;
  lastDeltaAt: string | null;
  lastDeltaNewMaps: number;
  queue: { high: number; low: number };
  errors: string[];
  activity: ActivityEntry[];
}

const statusData: DaemonStatus = {
  phase: "idle",
  message: "",
  messageAt: null,
  backfill: { fetched: 0, total: 0, running: false },
  enrich: { done: 0, total: 0 },
  lastPollAt: null,
  lastPollNewScores: 0,
  lastDeltaAt: null,
  lastDeltaNewMaps: 0,
  queue: { high: 0, low: 0 },
  errors: [],
  activity: [],
};

// Every write to `status.message` is timestamped automatically: the UI can
// hide stale messages.
export const status = new Proxy(statusData, {
  set(target, prop, value) {
    if (prop === "message") target.messageAt = new Date().toISOString();
    (target as unknown as Record<string | symbol, unknown>)[prop] = value;
    return true;
  },
}) as DaemonStatus;

/**
 * Background tasks running right now. Each flag is set by the task it names;
 * the others only read it, to stay out of its way or to show it in the sync bar.
 */
export const running = {
  catalog: false,
  delta: false,
  enrichCatchup: false,
  statusRecheck: false,
  seed: false,
  packsDelta: false,
  country: false,
  global: false,
};

/** Current score import pass ("score import (catch converts)", ...) for the sync bar. */
export const backfillPass: { label: string; ruleset: number | null } = {
  label: "score import",
  ruleset: null,
};

/** Manual repair of mega-collabs (>100 diffs) + backfill of the new ones. */
// Busy labels for the sync bar during manual maintenance. A Set, not one
// slot: two overlapping actions must not clear each other's label.
export const maintenanceTasks = new Set<string>();

/** Modes whose enumeration is waiting for the running one (sync-bar visibility). */
export const queuedEnumModes = new Set<number>();

// Activity feed for the UI (scrollable area of the syncbar + dedicated
// window): latest actions of the background tasks. No throttle: at the API
// rate limit pace (~1 map/s max), the rate stays readable. Circular buffer.
const ACTIVITY_MAX = 300;

export function logActivity(source: string, text: string | (() => string)): void {
  statusData.activity = [
    ...statusData.activity.slice(-(ACTIVITY_MAX - 1)),
    {
      at: new Date().toISOString(),
      source,
      text: typeof text === "function" ? text() : text,
    },
  ];
}

export function logError(e: unknown, ctx?: string) {
  const raw = e instanceof Error ? e.message : String(e);
  const msg = ctx ? `[${ctx}] ${raw}` : raw;
  status.errors = [...status.errors.slice(-9), `${new Date().toISOString()} ${msg}`];
  console.error("[sync]", msg);
}

export function clearSyncErrors(): void {
  status.errors = [];
}

/** "Artist - Title [Diff]" for the activity feed. */
// prepared once: this runs for every backfilled/swept/polled map, one SQL
// parse per API call adds up over hours-long passes
let mapLabelStmt: ReturnType<DatabaseLike["prepare"]> | null = null;

type DatabaseLike = ReturnType<typeof getDb>;

export function mapLabel(beatmapId: number): string {
  mapLabelStmt ??= getDb().prepare(
    `SELECT st.artist || ' - ' || st.title || ' [' || b.version || ']' AS label
     FROM beatmaps b JOIN beatmapsets st ON st.id = b.beatmapset_id
     WHERE b.id = ?`
  );
  const r = mapLabelStmt.get(beatmapId) as { label: string } | undefined;
  return r?.label ?? `map ${beatmapId}`;
}

/** Persistent per-mode backfill pause: those passes are skipped. */
export function isBackfillModePaused(r: number): boolean {
  return getState(`backfill_paused_m${r}`) === "1";
}

export function isGlobalTrackingEnabled(): boolean {
  return getState("global_tracking") === "1";
}

// API backoffs surfaced in the sync bar: during a Cloudflare block (error
// 1015) every request silently sits out 30 s+ penalties and the whole app
// looked dead, now it says so.
limiter.onBackoff = (ms, reason) => {
  // keep the throttled endpoint visible: an API-wide block and a rule on one
  // endpoint (oauth!) are different problems
  const short = reason.replace(/\s+/g, " ").slice(0, 90);
  const wait =
    ms >= 120_000 ? `${Math.ceil(ms / 60_000)} min` : `${Math.ceil(ms / 1000)} s`;
  // only mention the adaptive slowdown when it actually kicked in: with an
  // explicit long Retry-After the pace is untouched and "slowing to..."
  // was just noise on top of the honest wait
  const slow =
    limiter.effectiveRpm < config.apiRpm
      ? `, slowing to ~${limiter.effectiveRpm} req/min until it clears`
      : "";
  status.message = `osu! API throttled (${short}): waiting ${wait}${slow}`;
  logActivity("api", status.message);
};
