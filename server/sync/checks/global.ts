/**
 * Global position tracking: the user's rank on each map's global leaderboard,
 * with an event whenever it crosses a tier (top 1/8/15/25/50/100).
 * Pipeline described in shared.ts.
 */
import { config } from "../../config.js";
import { getDb, getState } from "../../db/db.js";
import { getStartedRulesets, sqlIn } from "../../db/trackedRulesets.js";
import { rulesetDef } from "../../logic/rulesets.js";
import { bumpScoresVersion } from "../../logic/scoreSql.js";
import { updateBestHonors } from "../../notify/bestPosts.js";
import { notifyGlobalTopLost } from "../../notify/lossPosts.js";
import { getUserBeatmapPosition } from "../../osu/api.js";
import { logActivity, logError, mapLabel, running, status } from "../status.js";
import {
  BELT_MAX,
  beltHit,
  beltHits,
  DEFAULT_RECHECK_HOURS,
  lbSweepGate,
  requeueChecksStampedNearScore,
} from "./shared.js";

const GLOBAL_TIERS = [1, 8, 15, 25, 50, 100];

/** Smallest tracked tier containing the rank (8 for #5), null beyond top 100. */
function globalTier(rank: number | null): number | null {
  if (rank == null) return null;
  for (const t of GLOBAL_TIERS) if (rank <= t) return t;
  return null;
}

/**
 * Stores a global position check and logs a history event when the map
 * changes TIER (top 1/8/15/25/50/100), rank moves inside a tier are not
 * events. First-ever checks stay silent (initial sweep) unless
 * `recordInitial` is set (immediate check after a NEW score: entering a tier
 * on a never-checked map is a real gain, same rule as the country checks).
 */
export function applyGlobalCheck(
  beatmapId: number,
  pos: number | null,
  recordInitial = false,
  ruleset = 0
): void {
  const db = getDb();
  const prev = db
    .prepare(
      "SELECT global_rank, global_checked_at, global_seen FROM beatmap_user WHERE beatmap_id = ? AND ruleset = ?"
    )
    .get(beatmapId, ruleset) as
    | {
        global_rank: number | null;
        global_checked_at: string | null;
        global_seen: number;
      }
    | undefined;
  const prevRank = prev?.global_rank ?? null;
  // Belt matching the API-side guard: the position endpoint reports the
  // ABSOLUTE rank, so a real drop below 100 arrives as a number (#4523),
  // never as null. A null landing on a map with a KNOWN rank means the
  // check could not see the leaderboard (or the score vanished, which is
  // extraordinary): keep the known state and requeue instead of recording
  // a false "outside top 100".
  if (pos == null && prevRank != null) {
    if (beltHit(`g${ruleset}:${beatmapId}`)) {
      db.prepare(
        "UPDATE beatmap_user SET global_checked_at = NULL WHERE beatmap_id = ? AND ruleset = ?"
      ).run(beatmapId, ruleset);
      logActivity(
        "global tops",
        () => `${mapLabel(beatmapId)} · no position on a ranked map (held #${prevRank}), retrying later`
      );
      return;
    }
    db.prepare(
      "UPDATE beatmap_user SET global_checked_at = datetime('now') WHERE beatmap_id = ? AND ruleset = ?"
    ).run(beatmapId, ruleset);
    logActivity(
      "global tops",
      () => `${mapLabel(beatmapId)} · no position ${BELT_MAX} times (held #${prevRank}), parked until the stale re-check`
    );
    return;
  }
  beltHits.delete(`g${ruleset}:${beatmapId}`);
  // "known" = a previous check happened, global_seen survives the re-queues
  // that reset global_checked_at, so re-check transitions are always logged
  const wasKnown =
    prevRank != null || prev?.global_checked_at != null || prev?.global_seen === 1;
  const oldTier = globalTier(prevRank);
  const newTier = globalTier(pos);
  if ((wasKnown || recordInitial) && oldTier !== newTier) {
    db.prepare(
      "INSERT INTO global_events (beatmap_id, ruleset, at, old_rank, new_rank) VALUES (?, ?, datetime('now'), ?, ?)"
    ).run(beatmapId, ruleset, prevRank, pos);
    logActivity(
      "global tops",
      () =>
        `${mapLabel(beatmapId)} · ${oldTier ? `top ${oldTier}` : "outside top 100"} → ${
          newTier ? `top ${newTier}` : "outside top 100"
        } (${prevRank != null ? `#${prevRank}` : "-"} → ${pos != null ? `#${pos}` : "-"}) (global)`
    );
    // Discord (opt-in per webhook): only downward tier moves; the notifier
    // re-derives the tiers and ignores gains by itself
    if (oldTier != null && (newTier == null || newTier > oldTier))
      notifyGlobalTopLost(beatmapId, ruleset, prevRank, pos);
    // tier counts feed the timeline and the time machine: invalidate caches
    bumpScoresVersion();
  }
  db.prepare(
    "UPDATE beatmap_user SET global_rank = ?, global_checked_at = datetime('now'), global_seen = 1 WHERE beatmap_id = ? AND ruleset = ?"
  ).run(pos, beatmapId, ruleset);
  // same late-honors hook as the country check (see applyCountryCheck)
  updateBestHonors(beatmapId, ruleset);
}

/** Delay (hours) before re-checking a held top-100 position. */
export function getGlobalRecheckHours(): number {
  const v = Number(getState("global_recheck_hours"));
  return Number.isFinite(v) && v >= 1 ? Math.round(v) : DEFAULT_RECHECK_HOURS;
}

/** REQUEUE step: held top-100 positions older than the configured delay, and checks made too soon after a score. */
export function requeueGlobalChecks(): void {
  getDb()
    .prepare(
      `UPDATE beatmap_user SET global_checked_at = NULL
       WHERE ruleset IN (${sqlIn(getStartedRulesets())})
         AND global_rank IS NOT NULL AND global_rank <= 100
         AND global_checked_at < datetime('now', '-' || ? || ' hours')`
    )
    .run(getGlobalRecheckHours());
  requeueChecksStampedNearScore("global_checked_at");
}

/** Global holes: any played best whose rank is UNKNOWN (null, stamped or
 * pending, whatever the history: a rank that fell to null, a check that
 * failed, a "no position" answer on a map where none was held), plus
 * pending checks on maps with a score under 2 days. A map that durably
 * answers "no position" is retried at worst once per tick, capped. */
let globalLaneBusy = false;

export async function runGlobalFastLane(fullHoles = true): Promise<void> {
  if (globalLaneBusy || !config.hasCredentials) return;
  globalLaneBusy = true;
  try {
  const modes = sqlIn(getStartedRulesets());
  // `fullHoles` false (the half-hour timer): only the pending checks with a
  // recent score, i.e. the play the user is waiting for. The stale unknown
  // ranks stay on the 6 h tick: a map durably answering "no position"
  // retried every 30 min was three wasted calls a pass, 48 passes a day.
  const HOLES = fullHoles
    ? `u.global_rank IS NULL
           OR (u.global_checked_at IS NULL AND EXISTS (
             SELECT 1 FROM scores s
             WHERE s.beatmap_id = u.beatmap_id AND s.ruleset = u.ruleset
               AND datetime(s.ended_at) >= datetime('now', '-2 days')))`
    : `u.global_checked_at IS NULL AND EXISTS (
             SELECT 1 FROM scores s
             WHERE s.beatmap_id = u.beatmap_id AND s.ruleset = u.ruleset
               AND datetime(s.ended_at) >= datetime('now', '-2 days'))`;
  const rows = getDb()
    .prepare(
      `SELECT u.beatmap_id AS id, u.ruleset AS r FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id
       WHERE u.played = 1 AND u.best_lazer_score_id IS NOT NULL
         AND u.ruleset IN (${modes})
         AND (b.ruleset = u.ruleset OR b.ruleset = 0)
         AND b.status IN (1, 2, 4)
         AND (${HOLES})
       LIMIT 100`
    )
    .all() as { id: number; r: number }[];
  for (const { id, r } of rows) {
    try {
      await lbSweepGate();
      const pos = await getUserBeatmapPosition(
        id,
        config.osuUserId,
        "high",
        rulesetDef(r).apiName
      );
      applyGlobalCheck(id, pos, true, r);
      logActivity(
        "global tops",
        () =>
          `${mapLabel(id)} · fast-lane check: ${pos != null ? `#${pos}` : "outside top 100"}`
      );
    } catch (e) {
      logError(e, `fast-lane global check map ${id}`);
    }
  }
  } finally {
    globalLaneBusy = false;
  }
}

// ---------- Global leaderboard sweep: my top 1/8/15/25/50/100 positions ----------

let globalWanted = false;

/**
 * Checks my global leaderboard position on each played, not-yet-checked map
 * (global_checked_at NULL). Same architecture as the country sweep: resumable,
 * low priority, deferred while the backfill runs. Uses the client-credentials
 * API (no connected account required). Previously-ranked maps (re-checks) go
 * first, losing a top spot matters more than discovering a new #4000.
 */
export async function runGlobalSweep(force = false): Promise<void> {
  if (running.global) return;
  if (!force && (status.backfill.running || running.catalog || status.phase === "catalog")) {
    logActivity(
      "global tops",
      "sweep deferred until the catalog/backfill completes (shared rate limit)"
    );
    return;
  }
  running.global = true;
  globalWanted = true;
  try {
    const db = getDb();
    // shared queue across active rulesets (specific + converts); held ranks
    // first (losing a top spot matters more than discovering a new #4000)
    const nextBatch = db.prepare(
      `SELECT u.beatmap_id AS id, u.ruleset AS r FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id
       WHERE u.played = 1 AND u.global_checked_at IS NULL
         AND u.ruleset IN (${sqlIn(getStartedRulesets())})
         AND (b.ruleset = u.ruleset OR b.ruleset = 0)
       ORDER BY (u.global_rank IS NOT NULL) DESC, u.global_rank, u.ruleset, u.beatmap_id
       LIMIT 200`
    );
    let done = 0;
    let failures = 0;
    let firstBatch = true;
    while (globalWanted) {
      const rows = nextBatch.all() as { id: number; r: number }[];
      if (rows.length === 0) {
        if (firstBatch && force)
          logActivity("global tops sweep", "nothing to do, every played map is already checked");
        break;
      }
      firstBatch = false;
      for (const { id, r } of rows) {
        if (!globalWanted) break;
        try {
          await lbSweepGate();
          const pos = await getUserBeatmapPosition(
            id,
            config.osuUserId,
            "low",
            rulesetDef(r).apiName
          );
          applyGlobalCheck(id, pos, false, r);
          done++;
          failures = 0;
          logActivity(
            "global tops sweep",
            () => `${mapLabel(id)} · ${pos != null ? `#${pos}` : "not on leaderboard"} (global)`
          );
          if (done % 25 === 0)
            status.message = `global tops sweep: ${done} maps checked...`;
        } catch (e) {
          logError(e, `global sweep map ${id}`);
          if (++failures >= 10) {
            // API down: stop, the periodic tick will resume the sweep
            globalWanted = false;
            break;
          }
        }
      }
    }
    if (done > 0) console.log(`[sync] global tops sweep: ${done} maps checked`);
  } finally {
    running.global = false;
  }
}

export function pauseGlobalSweep(): void {
  globalWanted = false;
}

/**
 * Deferred confirmation after a new best: like the country leaderboard, the
 * global one can lag behind a fresh submit, the immediate check may return
 * the OLD position (or none) and, when it lands outside the top 100, nothing
 * would ever re-check it. One re-check a few minutes later catches it.
 */
const GLOBAL_CONFIRM_DELAY_MS = 3 * 60_000;

export function scheduleGlobalConfirm(beatmapId: number, ruleset = 0): void {
  const t = setTimeout(() => {
    if (!config.hasCredentials) return;
    getUserBeatmapPosition(
      beatmapId,
      config.osuUserId,
      "high",
      rulesetDef(ruleset).apiName
    )
      .then((pos) => applyGlobalCheck(beatmapId, pos, true, ruleset))
      .catch((e) => logError(e, `deferred global check map ${beatmapId}`));
  }, GLOBAL_CONFIRM_DELAY_MS);
  t.unref(); // never keeps the process alive
}
