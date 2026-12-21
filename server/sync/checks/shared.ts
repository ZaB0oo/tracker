/**
 * What the country #1 checks and the global position checks have in common.
 *
 * A check stamp (`country_checked_at` / `global_checked_at`) doubles as the
 * queue: NULL means "to check". Each side then works in three steps, run in
 * this order by the scheduler:
 *
 *  1. REQUEUE: null the stamps that deserve a new look (held states older
 *     than the configured delay, checks made too soon after a fresh score).
 *  2. FAST LANE: check the data holes directly, at high priority, capped.
 *     The sweep would reach them too, but behind tens of thousands of
 *     queued re-checks: a hole must fill within the minute, not tomorrow.
 *     Only ranked/approved/loved maps: a stray row outside the pool has no
 *     leaderboard and would read as an eternal hole.
 *  3. SWEEP: everything else that is queued, at low priority.
 *
 * A new catch-up rule extends a fast-lane query or adds a requeue. It never
 * adds another direct-check pass.
 */
import { getDb } from "../../db/db.js";
import { getStartedRulesets, sqlIn } from "../../db/trackedRulesets.js";

/**
 * The /beatmaps/{id}/scores endpoints have their OWN, much stricter
 * Cloudflare rule (~15-20 req/min tolerated in practice, on an hour-scale
 * bucket): running the sweeps at the full API rate tripped it every minute,
 * and each 429 slowed every other task through the global penalty. The
 * background sweeps therefore space their leaderboard checks, a shared gate,
 * as the country and global sweeps hit the same endpoint class. 12/min is
 * plenty: re-checking 20k held #1s every 48 h needs ~7/min on average.
 * Immediate post-score checks (1-2 maps) stay unspaced.
 */
const LB_SWEEP_SPACING_MS = 5000;

let lastLbSweepAt = 0;

export async function lbSweepGate(): Promise<void> {
  const wait = lastLbSweepAt + LB_SWEEP_SPACING_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastLbSweepAt = Date.now();
}

/**
 * Age (hours) before a held country #1 / held global top-100 is re-checked:
 * the time it takes to go through all of them at `perHour`, between 3 and 30
 * days. The re-checks are ~90 % of the app's API traffic (one leaderboard
 * request per held map per cycle, tens of thousands of maps for a
 * completionist), and osu! counts the TOTAL number of requests, not the rate:
 * the daily total is what must stay bounded, so this is not a user setting.
 * Own new bests are still checked immediately; only snipes by others wait up
 * to the delay.
 */
export function recheckHours(held: number, perHour: number): number {
  return Math.min(30 * 24, Math.max(3 * 24, Math.ceil(held / perHour)));
}

/** REQUEUE rule shared by both sides: held states older than recheckHours(). */
export function requeueStaleHeld(
  column: "country_checked_at" | "global_checked_at",
  heldSql: string,
  perHour: number
): void {
  const held = `ruleset IN (${sqlIn(getStartedRulesets())}) AND ${heldSql}`;
  const { n } = getDb()
    .prepare(`SELECT COUNT(*) n FROM beatmap_user WHERE ${held}`)
    .get() as { n: number };
  getDb()
    .prepare(
      `UPDATE beatmap_user SET ${column} = NULL
       WHERE ${held} AND ${column} < datetime('now', '-' || ? || ' hours')`
    )
    .run(recheckHours(n, perHour));
}

// Belt counter shared by both check functions: a leaderboard answer without me
// on a held state requeues the map, until the BELT_MAX-th consecutive such
// answer, which parks it: the check is stamped with the held state kept (no false loss, no
// phantom snipe) and the stale-held requeue retries after the configured
// delay. ponytail: in-memory, resets on restart; a durably delisted map
// keeps its held state until then, a "delisted" event would be the upgrade.
export const BELT_MAX = 5;

export const beltHits = new Map<string, number>();

/** true = requeue again, false = give up for now */
export function beltHit(key: string): boolean {
  const n = (beltHits.get(key) ?? 0) + 1;
  if (n < BELT_MAX) {
    beltHits.set(key, n);
    return true;
  }
  beltHits.delete(key);
  return false;
}

/**
 * REQUEUE rule shared by both sides: a check stamped within 15 min of a score
 * under 2 days old may predate the leaderboard update, and the deferred
 * confirmation timer does not survive a restart.
 */
export function requeueChecksStampedNearScore(
  column: "country_checked_at" | "global_checked_at"
): void {
  getDb().exec(
    `UPDATE beatmap_user SET ${column} = NULL
     WHERE ruleset IN (${sqlIn(getStartedRulesets())})
       AND ${column} IS NOT NULL AND EXISTS (
       SELECT 1 FROM scores s
       WHERE s.beatmap_id = beatmap_user.beatmap_id
         AND s.ruleset = beatmap_user.ruleset
         AND datetime(s.ended_at) >= datetime('now', '-2 days')
         AND datetime(beatmap_user.${column}) <= datetime(s.ended_at, '+15 minutes'))`
  );
}
