/**
 * Country #1 tracking: is the user first of his country on a map. Needs a
 * connected osu!supporter account. Pipeline described in shared.ts.
 */
import { config } from "../../config.js";
import { getDb, getState, setState } from "../../db/db.js";
import { getStartedRulesets, sqlIn } from "../../db/trackedRulesets.js";
import { rulesetDef } from "../../logic/rulesets.js";
import { bumpScoresVersion } from "../../logic/scoreSql.js";
import { updateBestHonors } from "../../notify/bestPosts.js";
import { notifyCountryFirstLost } from "../../notify/lossPosts.js";
import { getCountryTopScores } from "../../osu/api.js";
import { isUserConnected } from "../../osu/auth.js";
import { getStoredCountryCode } from "../../osu/profile.js";
import type { SoloScore } from "../../osu/types.js";
import { logActivity, logError, mapLabel, running, status } from "../status.js";
import {
  BELT_MAX,
  beltHit,
  beltHits,
  DEFAULT_RECHECK_HOURS,
  lbSweepGate,
  requeueChecksStampedNearScore,
} from "./shared.js";

/**
 * Applies the result of a country leaderboard check and logs the transitions
 * (gained/lost) into country_events.
 * `recordInitial`: also logs taking a #1 on a never-checked map (the case of
 * the immediate check after a new score); the initial sweep, in contrast, sets
 * the state silently so as not to flood the history.
 */
export function applyCountryCheck(
  beatmapId: number,
  scores: SoloScore[],
  recordInitial: boolean,
  ruleset = 0
): void {
  const db = getDb();
  const prev = db
    .prepare(
      "SELECT country_first, country_checked_at FROM beatmap_user WHERE beatmap_id = ? AND ruleset = ?"
    )
    .get(beatmapId, ruleset) as
    | { country_first: number; country_checked_at: string | null }
    | undefined;
  const top = scores[0] ?? null;
  const isFirst = top && top.user_id === config.osuUserId ? 1 : 0;
  const wasChecked = prev?.country_checked_at != null;
  const prevFirst = prev?.country_first ?? 0;
  // A held #1 whose leaderboard does not list me AT ALL is never a real
  // snipe: a genuine one leaves my score right below the sniper's. osu!
  // sometimes answers with an empty board, or with everyone but me (the old
  // runner-up then reads as a sniper). Both are degraded fetches: keep the
  // held state, requeue the map for a retry, and record nothing (a false
  // "lost" would now notify a phantom snipe).
  if (prevFirst === 1 && !scores.some((s) => s.user_id === config.osuUserId)) {
    if (beltHit(`c${ruleset}:${beatmapId}`)) {
      db.prepare(
        "UPDATE beatmap_user SET country_checked_at = NULL WHERE beatmap_id = ? AND ruleset = ?"
      ).run(beatmapId, ruleset);
      logActivity(
        "country #1",
        () => `${mapLabel(beatmapId)} · my score is missing from the leaderboard of a held #1, retrying later`
      );
      return;
    }
    db.prepare(
      "UPDATE beatmap_user SET country_checked_at = datetime('now') WHERE beatmap_id = ? AND ruleset = ?"
    ).run(beatmapId, ruleset);
    logActivity(
      "country #1",
      () => `${mapLabel(beatmapId)} · my score is missing from the leaderboard of a held #1 ${BELT_MAX} times, parked until the stale re-check`
    );
    return;
  }
  beltHits.delete(`c${ruleset}:${beatmapId}`);

  // Losing a held #1 is ALWAYS logged (country_first=1 implies a check had
  // established it, even if country_checked_at was reset to NULL for the re-check).
  // Gains stay silent during the initial sweep.
  const shouldRecord = prevFirst === 1 || wasChecked || recordInitial;
  const falseLoss = isFirst === 1 && prevFirst === 0 ? findFalseLoss(beatmapId, scores, ruleset) : null;
  if (falseLoss != null) {
    db.prepare("DELETE FROM country_events WHERE id = ?").run(falseLoss);
    bumpScoresVersion();
    logActivity(
      "country #1",
      () => `${mapLabel(beatmapId)} · still #1 with the same score, false loss removed from the history`
    );
  } else if (shouldRecord && prevFirst !== isFirst) {
    db.prepare(
      `INSERT INTO country_events (beatmap_id, ruleset, event, at, score_at, by_user_id, by_username)
       VALUES (?, ?, ?, datetime('now'), ?, ?, ?)`
    ).run(
      beatmapId,
      ruleset,
      isFirst ? "gained" : "lost",
      // real date of the score that took the #1 (mine or the sniper's)
      top?.ended_at ?? null,
      isFirst ? null : top?.user_id ?? null,
      isFirst ? null : top?.user?.username ?? null
    );
    // Discord (opt-in per webhook): fires exactly when a "lost" event is
    // recorded, so it can never disagree with the history. The immediate
    // post-score check skips this function entirely on a lagging
    // leaderboard (see the poll), so false losses never get here.
    if (isFirst === 0) notifyCountryFirstLost(beatmapId, ruleset, top?.user?.username ?? null);
    // the timeline and the time machine count held #1s: invalidate their caches
    bumpScoresVersion();
  }
  db.prepare(
    `UPDATE beatmap_user
       SET country_first = ?, country_checked_at = datetime('now'),
           country_seen_at = datetime('now')
     WHERE beatmap_id = ? AND ruleset = ?`
  ).run(isFirst, beatmapId, ruleset);
  // a recently notified best may have missed this honor (leaderboard lag):
  // let the Discord module edit the posted message. No-op when unwatched.
  updateBestHonors(beatmapId, ruleset);
}

/**
 * I lead this board: id of the map's last event if it is a loss the board
 * disproves, i.e. the very score that "sniped" me sits below one I had already
 * set by then. A sniper who left the board (country change, restriction)
 * proves nothing: that loss was real and stays.
 */
function findFalseLoss(beatmapId: number, scores: SoloScore[], ruleset: number): number | null {
  const loss = getDb()
    .prepare(
      `SELECT id, score_at, by_user_id FROM country_events
       WHERE id = (SELECT MAX(id) FROM country_events WHERE beatmap_id = ? AND ruleset = ?)
         AND event = 'lost' AND datetime(at) >= datetime(?)`
    )
    .get(beatmapId, ruleset, scores[0].ended_at) as
    | { id: number; score_at: string | null; by_user_id: number | null }
    | undefined;
  return loss && scores.some((s) => s.user_id === loss.by_user_id && s.ended_at === loss.score_at)
    ? loss.id
    : null;
}

/** Delay (hours) before re-checking a held country #1, configurable in the UI. */
export function getCountryRecheckHours(): number {
  const v = Number(getState("country_recheck_hours"));
  return Number.isFinite(v) && v >= 1 ? Math.round(v) : DEFAULT_RECHECK_HOURS;
}

/** REQUEUE step: held #1s older than the configured delay, and checks made too soon after a score. */
export function requeueCountryChecks(): void {
  getDb()
    .prepare(
      `UPDATE beatmap_user SET country_checked_at = NULL
       WHERE ruleset IN (${sqlIn(getStartedRulesets())}) AND country_first = 1
         AND country_checked_at < datetime('now', '-' || ? || ' hours')`
    )
    .run(getCountryRecheckHours());
  requeueChecksStampedNearScore("country_checked_at");
}

/** Country holes: pending checks on maps with a score under 2 days (the
 * deferred confirm dies with a restart, the 15-min requeue feeds this). */
let countryLaneBusy = false;

export async function runCountryFastLane(): Promise<void> {
  if (countryLaneBusy || !isUserConnected()) return;
  countryLaneBusy = true;
  try {
  const modes = sqlIn(getStartedRulesets()); // sqlIn: "IN ()" is a syntax error
  const rows = getDb()
    .prepare(
      `SELECT u.beatmap_id AS id, u.ruleset AS r FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id
       WHERE u.played = 1 AND u.country_checked_at IS NULL
         AND u.ruleset IN (${modes})
         AND (b.ruleset = u.ruleset OR b.ruleset = 0)
         AND b.status IN (1, 2, 4)
         AND EXISTS (
           SELECT 1 FROM scores s
           WHERE s.beatmap_id = u.beatmap_id AND s.ruleset = u.ruleset
             AND datetime(s.ended_at) >= datetime('now', '-2 days'))
       LIMIT 100`
    )
    .all() as { id: number; r: number }[];
  for (const { id, r } of rows) {
    try {
      await lbSweepGate(); // same endpoint budget as the sweeps
      const scores = await getCountryTopScores(id, "high", rulesetDef(r).apiName);
      const top = scores[0];
      applyCountryCheck(id, scores, true, r);
      logActivity(
        "country #1",
        () =>
          `${mapLabel(id)} · fast-lane check: ${
            top && top.user_id === config.osuUserId ? "#1 ✓" : "not #1"
          } (${getStoredCountryCode() ?? "country"})`
      );
    } catch (e) {
      logError(e, `fast-lane country check map ${id}`);
      if (isCountryAuthError(e)) break;
    }
  }
  } finally {
    countryLaneBusy = false;
  }
}

// ---------- Country leaderboard sweep: my country #1s ----------

let countryWanted = false;

// Manual pause is sticky AND persistent (sync_state): automatic starts (poll
// auto-resume, 6 h tick, auth callback…) respect it across restarts; only a
// manual start (force) lifts it.
function isCountryPaused(): boolean {
  return getState("country_sweep_paused") === "1";
}

/**
 * Checks the country leaderboard of each played, not-yet-checked map
 * (country_checked_at NULL) and marks country_first if I hold the top.
 * Resumable, low priority, requires a connected account (+supporter).
 */
export async function runCountrySweep(force = false): Promise<void> {
  if (running.country) return;
  if (isCountryPaused() && !force) return;
  if (force) setState("country_sweep_paused", "0");
  // The full sweep and the backfill both consume the same 60 req/min budget:
  // interleaving them doubles the duration of BOTH. Automatic starts (periodic
  // tick, auth callback) are deferred while the backfill runs, the sweep is
  // launched as soon as the backfill completes. Manual starts (menu) force.
  if (!force && (status.backfill.running || running.catalog || status.phase === "catalog")) {
    logActivity(
      "country #1",
      "sweep deferred until the catalog/backfill completes (shared rate limit)"
    );
    return;
  }
  running.country = true;
  countryWanted = true;
  try {
    const db = getDb();
    // One shared queue across the active rulesets (specific maps + converts).
    // Priority: 1. maps NEVER checked (the only ones that can still teach us
    // anything, without this rule the 48h re-check rotation starves them);
    // 2. held #1s, oldest first (snipe detection); 3. the rest, oldest first.
    // country_seen_at survives the re-queue, country_checked_at does not.
    const nextBatch = db.prepare(
      `SELECT u.beatmap_id AS id, u.ruleset AS r FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id
       WHERE u.played = 1 AND u.country_checked_at IS NULL
         AND u.ruleset IN (${sqlIn(getStartedRulesets())})
         AND (b.ruleset = u.ruleset OR b.ruleset = 0)
       ORDER BY u.country_seen_at IS NOT NULL,
                u.country_first DESC,
                u.country_seen_at,
                u.ruleset, u.beatmap_id
       LIMIT 200`
    );
    let done = 0;
    let firstBatch = true;
    while (countryWanted) {
      const rows = nextBatch.all() as { id: number; r: number }[];
      if (rows.length === 0) {
        // A manual start with an empty queue used to do nothing at all, with no
        // trace anywhere: the button just flipped back. Say so.
        if (firstBatch && force) {
          const cc = getStoredCountryCode();
          logActivity(
            `${cc ? `#1 ${cc}` : "country #1"} sweep`,
            "nothing to do, every played map is already checked"
          );
        }
        break;
      }
      firstBatch = false;
      for (const { id, r } of rows) {
        if (!countryWanted) break;
        try {
          await lbSweepGate();
          const scores = await getCountryTopScores(id, "low", rulesetDef(r).apiName);
          const top = scores[0];
          const cc = getStoredCountryCode();
          applyCountryCheck(id, scores, false, r);
          done++;
          logActivity(
              `${cc ? `#1 ${cc}` : "country #1"} sweep`,
            () =>
              `${mapLabel(id)} · ${
                top && top.user_id === config.osuUserId
                  ? "#1 ✓"
                  : top
                    ? `#1: ${top.user?.username ?? "?"}`
                    : "no country score"
              } (${cc ?? "country"})`
          );
          if (done % 25 === 0)
            status.message = `${cc ? `#1 ${cc}` : "country #1"} sweep: ${done} maps checked...`;
        } catch (e) {
          logError(e, `country sweep map ${id}`);
          // no connected account or no supporter: no point insisting
          if (isCountryAuthError(e)) {
            countryWanted = false;
            break;
          }
        }
      }
    }
    if (done > 0) console.log(`[sync] country sweep: ${done} maps checked`);
  } finally {
    running.country = false;
  }
}

export function pauseCountrySweep(): void {
  countryWanted = false;
  setState("country_sweep_paused", "1");
}

/**
 * Deferred confirmation after a new score: osu!'s leaderboard can take a
 * moment to include a fresh submit, so an immediate "not #1" result may be
 * stale. One re-check ~2 min later catches the propagation lag (without it,
 * the map would be stamped as checked and never revisited, since the periodic
 * snipe re-check only targets maps where country_first = 1).
 */
const COUNTRY_CONFIRM_DELAY_MS = 2 * 60_000;

export function scheduleCountryConfirm(beatmapId: number, ruleset = 0): void {
  const t = setTimeout(() => {
    if (!isUserConnected()) return;
    getCountryTopScores(beatmapId, "high", rulesetDef(ruleset).apiName)
      .then((scores) => applyCountryCheck(beatmapId, scores, true, ruleset))
      .catch((e) => logError(e, `deferred country check map ${beatmapId}`));
  }, COUNTRY_CONFIRM_DELAY_MS);
  t.unref(); // never keeps the process alive
}

/** Country checks need a connected account with supporter: once that error
 * shows up, stop the pass instead of failing on every remaining map. */
export function isCountryAuthError(e: unknown): boolean {
  const msg = String(e);
  return (
    msg.includes("not connected") ||
    msg.includes("supporter") ||
    // oauth endpoint throttled or refresh cooling down: stop the pass, the
    // periodic tick will retry, iterating the queue would hammer oauth
    msg.includes("user oauth") ||
    msg.includes("backing off")
  );
}
