/**
 * Score import: fetches every score of the user map by map. A map is done once
 * its `fetched_at` is stamped, so the import resumes where it stopped.
 *
 * osu! has no way to get my scores on several maps at once, so the import
 * avoids asking maps I never passed: a big import first lists the maps I
 * played (step 1) and fetches them (step 2), then checks every other map set
 * by set with beatmaps-passed and fetches only the passed ones (step 3).
 * most_played alone would miss plays (old accounts, lazer plays sent too fast
 * to be counted), step 3 is what makes the import complete.
 */
import { config } from "../config.js";
import { getDb, getState, setState } from "../db/db.js";
import { getStartedRulesets, sqlIn } from "../db/trackedRulesets.js";
import { findStaleMultipliers } from "../logic/modMultiplier.js";
import { markFetchedEmpty, recomputeFcForMap, refreshBest, saveScores } from "../logic/repo.js";
import { rulesetDef, shortModeName } from "../logic/rulesets.js";
import { bumpScoresVersion } from "../logic/scoreSql.js";
import {
  getBeatmapsPassed,
  getConvertAttrs,
  getMostPlayed,
  getScoreById,
  getUserBeatmapScores,
} from "../osu/api.js";
import { isUserConnected } from "../osu/auth.js";
import type { SoloScore } from "../osu/types.js";
import { runCountrySweep } from "./checks/country.js";
import { runGlobalSweep } from "./checks/global.js";
import {
  backfillPass,
  isBackfillModePaused,
  isGlobalTrackingEnabled,
  logActivity,
  logError,
  mapLabel,
  status,
} from "./status.js";

/**
 * Fetch and store my full score list for one map. Errors are logged and
 * swallowed: the map keeps fetched_at NULL and will be retried later.
 * Returns the fetched scores, or null on failure.
 */
async function backfillMap(
  beatmapId: number,
  priority: "high" | "low",
  errCtx: string,
  ruleset = 0
): Promise<SoloScore[] | null> {
  try {
    const scores = await getUserBeatmapScores(
      beatmapId,
      config.osuUserId,
      priority,
      rulesetDef(ruleset).apiName
    );
    if (scores.length === 0) markFetchedEmpty(beatmapId, ruleset);
    else saveScores(beatmapId, scores, { ruleset });
    return scores;
  } catch (e) {
    logError(e, errCtx);
    return null;
  }
}

/**
 * Backfills one diff for EVERY started ruleset that can play it (its native
 * mode, plus the converts of a std map), a single-mode fetch would miss the
 * other modes' scores on it.
 */
export async function backfillMapAllModes(
  beatmapId: number,
  priority: "high" | "low",
  errCtx: string
): Promise<void> {
  const b = getDb()
    .prepare("SELECT ruleset FROM beatmaps WHERE id = ?")
    .get(beatmapId) as { ruleset: number } | undefined;
  if (!b) return;
  for (const r of getStartedRulesets())
    if (b.ruleset === r || b.ruleset === 0)
      await backfillMap(beatmapId, priority, errCtx, r);
}

/** The played-maps list of a big import (step 1), JSON array of beatmap ids. */
const PLAYED_KEY = "backfill_played";
/** Backlog from which step 1 pays off: a heavy player's list is ~1,000 pages. */
const PLAYED_LIST_MIN_PENDING = 10_000;
/** Sets per beatmaps-passed call. Billed one request per set, so a batch of
 * 10 holds the next request (the 1-minute score poll included) ~12 s at most. */
const PASSED_BATCH = 10;

/** Maps not fetched yet in the native passes (map mode = ruleset) of these rulesets. */
function nativePending(rulesets: number[]): number {
  if (rulesets.length === 0) return 0;
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM beatmaps b
       LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = b.ruleset
       WHERE b.ruleset IN (${sqlIn(rulesets)}) AND u.fetched_at IS NULL`
    )
    .get() as { n: number };
  return row.n;
}

/**
 * STEP 1: the maps I played, from most_played (100 per request). Kept in
 * sync_state so a restart does not list them again.
 */
async function listPlayedMaps(): Promise<void> {
  backfillPass.label = "score import · listing played maps";
  const ids: number[] = [];
  try {
    for (let offset = 0; ; offset += 100) {
      // every mode paused: nothing kept, listed again on resume
      if (getStartedRulesets().every(isBackfillModePaused)) return;
      const page = await getMostPlayed(config.osuUserId, offset);
      if (page.length === 0) break;
      for (const p of page) ids.push(p.beatmap_id);
    }
  } catch (e) {
    // the list only sets the order: step 3 still checks every map
    logError(e, "listing played maps");
  }
  // the catalog's maps only: the list also holds graveyard and unranked plays
  const kept = getDb()
    .prepare(
      `SELECT json_group_array(id) AS ids, COUNT(*) AS n FROM beatmaps
       WHERE id IN (SELECT value FROM json_each(?))`
    )
    .get(JSON.stringify(ids)) as { ids: string; n: number };
  setState(PLAYED_KEY, kept.ids);
  logActivity("scores", `${kept.n} played maps found, imported first`);
}

/** One import pass. Through resumeBackfill only: never two at once. */
async function startBackfill(): Promise<void> {
  const db = getDb();
  status.backfill.running = true;
  status.message = "Score backfill in progress (resumable)...";
  try {
    const active = getStartedRulesets().filter((r) => !isBackfillModePaused(r));
    if (getState(PLAYED_KEY) == null && nativePending(active) >= PLAYED_LIST_MIN_PENDING)
      await listPlayedMaps();

    // Queue order: std first, then each active ruleset's SPECIFIC maps, then
    // the CONVERTS of each active ruleset (std maps played in that mode),
    // the cheap high-value passes go before the huge convert grind. Each pass
    // is resumable independently (fetched_at NULL per (map, ruleset) row).
    const passes: { ruleset: number; mapMode: number; label: string }[] = [];
    for (const r of getStartedRulesets())
      passes.push({
        ruleset: r,
        mapMode: r,
        label: r === 0 ? "score import" : `score import (${shortModeName(r)})`,
      });
    for (const r of getStartedRulesets())
      if (r !== 0)
        passes.push({
          ruleset: r,
          mapMode: 0,
          label: `score import (${shortModeName(r)} converts)`,
        });

    const skippedPaused = new Set<string>();
    nextPass: for (const pass of passes) {
      if (isBackfillModePaused(pass.ruleset)) {
        skippedPaused.add(shortModeName(pass.ruleset));
        continue; // paused mode: skip
      }
      const name = pass.label === "score import" ? "score import (standard)" : pass.label;
      backfillPass.ruleset = pass.ruleset;
      const native = pass.mapMode === pass.ruleset;
      const unfetched = `FROM beatmaps b
         LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${pass.ruleset}
         WHERE b.ruleset = ${pass.mapMode} AND u.fetched_at IS NULL`;
      const fetchOne = async (id: number) => {
        const scores = await backfillMap(id, "low", `${pass.label} map ${id}`, pass.ruleset);
        if (scores)
          logActivity(
            pass.label,
            () => `${mapLabel(id)}${scores.length ? ` · ${scores.length} score(s)` : ""}`
          );
      };

      // STEP 2: the maps I played first. Native passes only: most_played does
      // not say which mode a std map was played in, converts go to step 3.
      if (native && getState(PLAYED_KEY) != null) {
        backfillPass.label = `${name} · played maps`;
        const nextPlayed = db.prepare(
          `SELECT b.id ${unfetched}
             AND b.id IN (SELECT value FROM json_each(
               (SELECT value FROM sync_state WHERE key = '${PLAYED_KEY}')))
           ORDER BY b.id LIMIT 200`
        );
        for (;;) {
          if (isBackfillModePaused(pass.ruleset)) continue nextPass; // paused mid-pass
          const ids = (nextPlayed.all() as { id: number }[]).map((r) => r.id);
          if (ids.length === 0) break;
          for (const id of ids) {
            if (isBackfillModePaused(pass.ruleset)) continue nextPass;
            await fetchOne(id);
          }
        }
      }

      // STEP 3: every other map, checked set by set; only the passed ones are
      // fetched. Failed scores are never stored, so a map I never passed has
      // nothing to import.
      backfillPass.label = `${name} · other maps`;
      const nextSets = db.prepare(
        `SELECT DISTINCT b.beatmapset_id AS id ${unfetched}
         ORDER BY b.beatmapset_id LIMIT ${PASSED_BATCH}`
      );
      const inSets = db.prepare(
        `SELECT b.id ${unfetched} AND b.beatmapset_id IN (SELECT value FROM json_each(?))
         ORDER BY b.id`
      );
      for (;;) {
        if (isBackfillModePaused(pass.ruleset)) continue nextPass;
        const sets = (nextSets.all() as { id: number }[]).map((r) => r.id);
        if (sets.length === 0) break; // pass done, next one
        const ids = (inSets.all(JSON.stringify(sets)) as { id: number }[]).map((r) => r.id);
        let passed: Set<number> | null = null;
        try {
          passed = new Set(
            await getBeatmapsPassed(config.osuUserId, sets, pass.ruleset, native)
          );
        } catch (e) {
          logError(e, `${pass.label} passed check`); // null: every map is asked
        }
        for (const id of ids) {
          if (isBackfillModePaused(pass.ruleset)) continue nextPass;
          if (passed && !passed.has(id)) markFetchedEmpty(id, pass.ruleset);
          else await fetchOne(id);
        }
      }
    }
    // the list only orders a big import: dropped once it is done
    if (nativePending(getStartedRulesets()) === 0)
      db.prepare("DELETE FROM sync_state WHERE key = ?").run(PLAYED_KEY);
    // Paused modes were skipped: say it loudly, otherwise "the backfill does
    // nothing" with no clue why (the flag survives restarts on purpose)
    if (skippedPaused.size > 0)
      logActivity(
        "scores",
        `${[...skippedPaused].join(" + ")} paused, resume it from that mode's tab`
      );
    // Backfill done => run the leaderboard passes that were deferred while it
    // held the rate budget: country sweep first (needs the connected
    // account), then the global tops sweep. Initial sync therefore chains
    // catalog -> scores -> country -> global tops.
    status.backfill.running = false;
    void (async () => {
      if (isUserConnected()) await runCountrySweep();
      if (isGlobalTrackingEnabled()) await runGlobalSweep();
      await fillConvertAttrs();
    })().catch((e) => logError(e, "post-backfill sweeps"));
  } finally {
    status.backfill.running = false;
  }
}

/** A started, unpaused mode still has maps to fetch: an import cut short. */
export function importUnfinished(): boolean {
  const pending = getDb().prepare(
    `SELECT EXISTS (SELECT 1 FROM beatmaps b
       LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ?
       WHERE b.ruleset IN (?, 0) AND u.fetched_at IS NULL) AS p`
  );
  return getStartedRulesets().some(
    (r) => !isBackfillModePaused(r) && (pending.get(r, r) as { p: number }).p === 1
  );
}

let inFlight: Promise<void> | null = null;

/** Runs the import, or joins the one already running (the initial sync, the
 * resume button and the automatic resume can all ask at the same time). */
export function resumeBackfill(): Promise<void> {
  return (inFlight ??= startBackfill().finally(() => {
    inFlight = null;
  }));
}

/**
 * Played maps whose score import never ran AT ALL (a delta/most-played mark
 * with no backfill pass since): fetch them directly at high priority. Runs
 * FIRST in the tick so the fetched bests exist before the fast lanes and
 * sweeps look for their checks. A handful of rows at most, then empty.
 */
export async function healNeverFetchedMaps(): Promise<void> {
  if (!config.hasCredentials) return;
  const db = getDb();
  const modes = sqlIn(getStartedRulesets());
  const unfetched = db
    .prepare(
      `SELECT u.beatmap_id AS id, u.ruleset AS r FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id
       WHERE u.ruleset IN (${modes}) AND u.played = 1 AND u.fetched_at IS NULL
         AND (b.ruleset = u.ruleset OR b.ruleset = 0)
         AND b.status IN (1, 2, 4)
       LIMIT 50`
    )
    .all() as { id: number; r: number }[];
  for (const { id, r } of unfetched) {
    const scores = await backfillMap(id, "high", `healing fetch map ${id}`, r);
    if (scores)
      logActivity(
        "healing",
        () => `${mapLabel(id)} · first score import (${scores.length} score(s))`
      );
  }
}

/**
 * Manual re-fetch of MY scores on every already-fetched diff of a set, all
 * started rulesets. The recent-scores endpoint only covers 24 h, so plays made
 * while the app was off are invisible to polling, this recovers what the
 * per-map endpoint exposes (the best score per mod combination; other offline
 * plays are not retrievable, except one by one via their score id).
 */
export async function refetchSetScores(setId: number): Promise<number> {
  const rows = getDb()
    .prepare(
      `SELECT u.beatmap_id AS id, u.ruleset AS r FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id
       WHERE b.beatmapset_id = ? AND u.fetched_at IS NOT NULL`
    )
    .all(setId) as { id: number; r: number }[];
  for (const { id, r } of rows)
    await backfillMap(id, "high", `re-fetch set ${setId}: map ${id}`, r);
  if (rows.length > 0)
    logActivity("import", `set ${setId}: ${rows.length} diff(s) re-checked for scores`);
  return rows.length;
}

/**
 * Background fill of convert_attrs: per-mode star rating and max combo of the
 * PLAYED converts (1 request each, low priority, resumable, unplayed
 * converts keep the std values as approximation until played). Kicked by the
 * periodic tick and after each backfill completion.
 */
let convertAttrsRunning = false;

export async function fillConvertAttrs(): Promise<void> {
  if (convertAttrsRunning) return;
  const modes = getStartedRulesets().filter((r) => r !== 0);
  if (modes.length === 0) return;
  convertAttrsRunning = true;
  try {
    const db = getDb();
    const next = db.prepare(
      `SELECT u.beatmap_id AS id, u.ruleset AS r FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id
       WHERE u.played = 1 AND u.ruleset IN (${modes.join(",")}) AND b.ruleset = 0
         AND NOT EXISTS (SELECT 1 FROM convert_attrs ca
                         WHERE ca.beatmap_id = u.beatmap_id AND ca.ruleset = u.ruleset
                           -- max_combo = 0 was the "API said nothing" sentinel:
                           -- such rows must be re-fetched, not treated as done
                           AND ca.max_combo IS NOT NULL AND ca.max_combo > 0)
       LIMIT 100`
    );
    const ins = db.prepare(
      `INSERT OR REPLACE INTO convert_attrs (beatmap_id, ruleset, star_rating, max_combo, fetched_at)
       VALUES (?, ?, ?, ?, datetime('now'))`
    );
    let done = 0;
    for (;;) {
      const rows = next.all() as { id: number; r: number }[];
      if (rows.length === 0) break;
      for (const { id, r } of rows) {
        const a = await getConvertAttrs(id, rulesetDef(r).apiName, "low");
        if (!a) return; // API down: the next tick retries
        ins.run(id, r, a.starRating, a.maxCombo);
        // the FC reference just arrived: scores stored before it could never
        // resolve to PERFECT by combo, re-evaluate them now
        if (a.maxCombo != null) recomputeFcForMap(id, r);
        done++;
      }
      logActivity(
        "convert attrs",
        `${done} played convert(s) enriched (per-mode SR / max combo)`
      );
    }
  } finally {
    convertAttrsRunning = false;
  }
}

/**
 * One-shot (state key): re-reads the scores osu! recomputed after we stored
 * them, by id because the per-map endpoint only returns the best of each mod
 * combination. Tried once per launch; bumping the key re-runs it.
 * ponytail: a null also means "deleted on osu!", so an outage in the middle of
 * the run leaves the rest stale. Only a run that read nothing is retried.
 */
let staleMultipliersTried = false;

export async function refreshStaleMultipliers(): Promise<void> {
  const KEY = "mult_stale_refresh";
  if (staleMultipliersTried || getState(KEY) === "v1") return;
  staleMultipliersTried = true;
  const stale = findStaleMultipliers(getDb());
  let read = 0;
  for (const { id, beatmap_id, ruleset } of stale) {
    const score = await getScoreById(id, "low");
    if (!score) continue;
    saveScores(beatmap_id, [score], { markFetched: false, ruleset });
    read++;
  }
  if (read > 0 || stale.length === 0) setState(KEY, "v1");
  if (read > 0) logActivity("scores", `${read} score(s) re-read: multiplier out of line`);
}

/**
 * Recomputes the bests (and best_fc/played flags) of every map with scores,
 * catch-up after a logic change or scores imported by an older server version.
 */
export function recomputeAllBests(): number {
  const db = getDb();
  // per (map, ruleset): the ruleset-0 default silently skipped every
  // taiko/catch/mania best and created bogus ruleset-0 rows for their maps
  const ids = db
    .prepare("SELECT DISTINCT beatmap_id AS id, ruleset AS r FROM scores")
    .all() as { id: number; r: number }[];
  // markFetched: false => we preserve each map's backfill state
  for (const { id, r } of ids) refreshBest(id, false, r);
  bumpScoresVersion(); // bests changed without a score write: invalidate caches
  return ids.length;
}
