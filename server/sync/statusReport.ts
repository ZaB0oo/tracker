/** The payload of GET /api/sync/status: the live status plus the progress counters. */
import { getDb, getState } from "../db/db.js";
import { getActiveRulesets, getStartedRulesets, sqlIn } from "../db/trackedRulesets.js";
import { shortModeName } from "../logic/rulesets.js";
import { limiter } from "../osu/http.js";
import { getStoredCountryCode } from "../osu/profile.js";
import { bestFeed, type BestFeedEntry } from "./bestFeed.js";
import { currentEnumMode } from "./catalog.js";
import { isCountryPaused } from "./checks/country.js";
import {
  backfillPass,
  type DaemonStatus,
  isBackfillModePaused,
  isGlobalTrackingEnabled,
  maintenanceTasks,
  queuedEnumModes,
  running,
  status,
} from "./status.js";

interface RulesetProgress {
  ruleset: number;
  name: string;
  /** enabled in Settings (a disabled mode cannot be started) */
  active: boolean;
  started: boolean;
  backfillPaused: boolean;
  specificTotal: number;
  specificFetched: number;
  convertsTotal: number;
  convertsFetched: number;
}

// The UI polls the status every 2-5 s and the counters below are ~20
// aggregate scans over 150k+ row tables: memoized for 5 s. The staleness is
// invisible at that scale; the constant DB load competing with the sync
// writes was not.
let countersMemo: {
  at: number;
  total: number;
  fetched: number;
  country: { checked: number; pending: number };
  global: { checked: number; pending: number };
  rulesets: RulesetProgress[];
} | null = null;

export function getDaemonStatus(): DaemonStatus & {
  busy: string[];
  backfillPausedModes: number[];
  backfillPassRuleset: number | null;
  sweeps: {
    country: boolean;
    countryPaused: boolean;
    countryChecked: number;
    countryPending: number;
    global: boolean;
    globalTracking: boolean;
    globalChecked: number;
    globalPending: number;
  };
  rulesets: RulesetProgress[];
  bests: BestFeedEntry[];
} {
  const db = getDb();
  if (!countersMemo || Date.now() - countersMemo.at > 5000) {
    const total = (
      db.prepare("SELECT COUNT(*) c FROM beatmaps WHERE ruleset = 0").get() as {
        c: number;
      }
    ).c;
    const fetched = (
      db
        .prepare(
          `SELECT COUNT(*) c FROM beatmaps b
           JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = 0
           WHERE b.ruleset = 0 AND u.fetched_at IS NOT NULL`
        )
        .get() as { c: number }
    ).c;
    countersMemo = {
      at: Date.now(),
      total,
      fetched,
      ...computeSweepAndRulesetCounters(db),
    };
  }
  status.backfill.total = countersMemo.total;
  status.backfill.fetched = countersMemo.fetched;
  status.queue = limiter.queueSizes;
  status.lastDeltaAt = getState("catalog_delta_at");

  // What is running RIGHT NOW (the old "phase" only covered the pipeline)
  const busy: string[] = [];
  busy.push(...maintenanceTasks);
  if (running.packsDelta) busy.push("packs delta");
  if (status.phase === "catalog" || running.catalog) {
    const m = currentEnumMode();
    busy.push(
      m == null ? "catalog import" : `catalog import (${shortModeName(m)})`
    );
  }
  for (const m of queuedEnumModes)
    busy.push(`catalog import (${shortModeName(m)}) queued`);
  if (status.phase === "enrich" || running.enrichCatchup)
    busy.push("map details (all modes)");
  if (running.seed) busy.push("known-sets import (all modes)");
  if (status.backfill.running) busy.push(backfillPass.label);
  if (running.country) {
    const cc = getStoredCountryCode();
    busy.push(`${cc ? `#1 ${cc}` : "country #1"} sweep (all modes)`);
  }
  if (running.global) busy.push("global tops sweep (all modes)");
  if (running.delta) busy.push("new maps (all modes)");
  const { country, global: globalProg } = countersMemo;
  // Only the COUNTs are memoized: active/started/paused drive UI buttons and
  // are re-read live, otherwise clicking "Start" left the button visible for
  // 5 s (and a second click started a second pipeline).
  const activeNow = getActiveRulesets();
  const rulesets: RulesetProgress[] = countersMemo.rulesets.map((r) => {
    const active = activeNow.includes(r.ruleset);
    return {
      ...r,
      active,
      started: active && getState(`ruleset_started_${r.ruleset}`) === "1",
      backfillPaused: active && isBackfillModePaused(r.ruleset),
    };
  });
  // "error" only reflects a past pipeline failure: once the error list is
  // cleared (UI button), stop displaying it forever.
  const phase =
    status.phase === "error" && status.errors.length === 0 ? "idle" : status.phase;
  // Per-ruleset backfill pause flags stay live (they gate UI buttons).
  const backfillPausedModes = [0, 1, 2, 3].filter(isBackfillModePaused);
  return {
    ...status,
    phase,
    busy,
    backfillPausedModes,
    backfillPassRuleset: status.backfill.running ? backfillPass.ruleset : null,
    rulesets,
    bests: bestFeed,
    sweeps: {
      country: running.country,
      countryPaused: isCountryPaused(),
      global: running.global,
      globalTracking: isGlobalTrackingEnabled(),
      globalChecked: globalProg.checked,
      globalPending: globalProg.pending,
      countryChecked: country.checked,
      countryPending: country.pending,
    },
  };
}

/** The heavy, memoized part of getDaemonStatus (see countersMemo). */
function computeSweepAndRulesetCounters(db: ReturnType<typeof getDb>): {
  country: { checked: number; pending: number };
  global: { checked: number; pending: number };
  rulesets: RulesetProgress[];
} {
  // Same scope as the sweep queues (catalog maps only): a stray beatmap_user
  // row outside ranked/approved/loved must not inflate the totals.
  const sweepCount = (cond: string) =>
    (
      db
        .prepare(
          `SELECT COUNT(*) c FROM beatmap_user u
           JOIN beatmaps b ON b.id = u.beatmap_id
           WHERE u.played = 1 AND b.status IN (1, 2, 4)
             AND u.ruleset IN (${sqlIn(getStartedRulesets())})
             AND (b.ruleset = u.ruleset OR b.ruleset = 0)
             AND ${cond}`
        )
        .get() as { c: number }
    ).c;
  // In steady state only the held tops cycle (periodic re-checks), so the
  // button progress uses that scope: country #1s / global top-100s. When the
  // pending queue clearly exceeds it (initial sweep, "re-check all"), the
  // full played-maps scope is shown instead. Small overshoots (fresh-score
  // invalidations) don't flip the display.
  const BIG_SWEEP = 100;
  const progress = (checkedAtCol: string, scope: string) => {
    const pendingAll = sweepCount(`u.${checkedAtCol} IS NULL`);
    const pendingScoped = sweepCount(`u.${checkedAtCol} IS NULL AND ${scope}`);
    if (pendingAll - pendingScoped > BIG_SWEEP)
      return {
        checked: sweepCount(`u.${checkedAtCol} IS NOT NULL`),
        pending: pendingAll,
      };
    return {
      checked: sweepCount(`u.${checkedAtCol} IS NOT NULL AND ${scope}`),
      pending: pendingScoped,
    };
  };
  const country = progress("country_checked_at", "u.country_first = 1");
  const global = progress(
    "global_checked_at",
    "u.global_rank IS NOT NULL AND u.global_rank <= 100"
  );
  // All four modes, so the UI can offer (or grey out) each mode's start button.
  // Inactive modes report zeros instead of running four COUNTs for nothing.
  const active = getActiveRulesets();
  const rulesets: RulesetProgress[] = [0, 1, 2, 3].map((r) => {
    if (!active.includes(r))
      return {
        ruleset: r,
        name: shortModeName(r),
        active: false,
        started: false,
        backfillPaused: false,
        specificTotal: 0,
        specificFetched: 0,
        convertsTotal: 0,
        convertsFetched: 0,
      };
    const cnt = (mapMode: number, fetchedOnly: boolean) =>
      (
        db
          .prepare(
            `SELECT COUNT(*) c FROM beatmaps b
             ${fetchedOnly ? "JOIN" : "LEFT JOIN"} beatmap_user u
               ON u.beatmap_id = b.id AND u.ruleset = ${r}
             WHERE b.ruleset = ${mapMode}${fetchedOnly ? " AND u.fetched_at IS NOT NULL" : ""}`
          )
          .get() as { c: number }
      ).c;
    return {
      ruleset: r,
      name: shortModeName(r),
      active: true,
      started: getState(`ruleset_started_${r}`) === "1",
      backfillPaused: isBackfillModePaused(r),
      specificTotal: cnt(r, false),
      specificFetched: cnt(r, true),
      // a std map is not a convert of itself
      convertsTotal: r === 0 ? 0 : cnt(0, false),
      convertsFetched: r === 0 ? 0 : cnt(0, true),
    };
  });
  return { country, global, rulesets };
}
