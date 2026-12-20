/**
 * New scores: reads the user's recent plays, stores the passes, and for each
 * new best checks the leaderboards at once and notifies.
 */
import { config } from "../config.js";
import { getDb, getState, setState } from "../db/db.js";
import { getStartedRulesets, sqlIn } from "../db/trackedRulesets.js";
import { saveScores } from "../logic/repo.js";
import { rulesetDef } from "../logic/rulesets.js";
import { srMods, srModsKey } from "../logic/score.js";
import { type BestEvent, notifyBests } from "../notify/bestPosts.js";
import { notifyMetricMilestones } from "../notify/metricPosts.js";
import { getDiscordSettings } from "../notify/webhooks.js";
import {
  getBeatmapsByIds,
  getCountryTopScores,
  getRecentScores,
  getUserBeatmapPosition,
} from "../osu/api.js";
import { isUserConnected } from "../osu/auth.js";
import { localStarRating } from "../osu/difficulty.js";
import { getStoredProfile, profileKey, refreshStoredProfile } from "../osu/profile.js";
import type { SoloScore } from "../osu/types.js";
import { pushBestFeed } from "./bestFeed.js";
import { importSetById } from "./catalogTasks.js";
import {
  applyCountryCheck,
  isCountryAuthError,
  runCountrySweep,
  scheduleCountryConfirm,
} from "./checks/country.js";
import { applyGlobalCheck, runGlobalSweep, scheduleGlobalConfirm } from "./checks/global.js";
import {
  isGlobalTrackingEnabled,
  logActivity,
  logError,
  mapLabel,
  running,
  status,
} from "./status.js";

// Out-of-scope plays (graveyard/WIP maps) are not stored, so the same recent
// scores would look "fresh" on every poll for 24 h: remember them for the
// session to log once and stop re-attempting set imports.
const outOfScopeScoreIds = new Set<number>();

const unimportableMapIds = new Set<number>();

let pollRunning = false;

/** null = a pass was already running (the manual button says so instead of
 * reporting a misleading "0 new scores"). */
export async function pollRecentScores(): Promise<number | null> {
  // In-flight guard: a pass can outlive the poll interval (a brand-new set
  // means minutes of rate-limited backfill), and overlapping passes double
  // notifications, imports and checks.
  if (pollRunning) return null;
  pollRunning = true;
  try {
    // one pass per active ruleset, the recent endpoint is per mode
    let total = 0;
    for (const mode of getStartedRulesets())
      total += await pollRecentScoresForMode(mode);
    return total;
  } finally {
    pollRunning = false;
  }
}

/** One poll of one mode. Returns the number of new scores stored. */
async function pollRecentScoresForMode(mode: number): Promise<number> {
  if (outOfScopeScoreIds.size > 10_000) outOfScopeScoreIds.clear();
  if (unimportableMapIds.size > 10_000) unimportableMapIds.clear();

  const byBeatmap = await fetchRecentByMap(mode);
  if (byBeatmap.size === 0) return 0;

  // Snapshot BEFORE any catalog import below: which scores are new, and each
  // map's played/best state. The full-set import of a brand-new map backfills
  // its scores immediately, without this snapshot, the store step would see
  // nothing "fresh" on it and its best would never notify.
  const { freshByMap, preState } = snapshotFreshScores(byBeatmap, mode);
  await importUnknownSets(byBeatmap);
  const { newCount, freshBeatmapIds, bestEvents } = storeFreshScores(freshByMap, preState, mode);

  // New score => IMMEDIATE country leaderboard check at high priority (without
  // it, the map would wait its turn behind the whole initial sweep).
  if (freshBeatmapIds.length > 0 && isUserConnected())
    await checkCountryNow(freshBeatmapIds, bestEvents, mode);
  await completeBestEvents(bestEvents, mode);

  // UI feed first (independent of any webhook config), then Discord
  for (const e of bestEvents) pushBestFeed(e);
  notifyBests(bestEvents);
  if (newCount > 0) {
    notifyMetricMilestones();
    refreshProfileAfterPlays(mode);
  }
  status.lastPollAt = new Date().toISOString();
  status.lastPollNewScores = newCount;
  setState("last_poll_at", status.lastPollAt);
  return newCount;
}

/** The mode's recent plays (a 24 h window on the API side), grouped by map. */
async function fetchRecentByMap(mode: number): Promise<Map<number, SoloScore[]>> {
  let offset = 0;
  const byBeatmap = new Map<number, SoloScore[]>();
  for (;;) {
    const batch = await getRecentScores(
      config.osuUserId,
      50,
      offset,
      rulesetDef(mode).apiName
    );
    for (const s of batch) {
      const bid = s.beatmap_id ?? s.beatmap?.id;
      if (!bid) continue;
      const list = byBeatmap.get(bid) ?? [];
      list.push({ ...s, beatmap_id: bid });
      byBeatmap.set(bid, list);
    }
    if (batch.length < 50) break;
    offset += 50;
  }
  return byBeatmap;
}

/** A map's state before this poll touched it. */
type MapStateBefore = { played: number; best: number | null } | undefined;

/** The scores not stored yet, per map, with each map's played/best state as it is now. */
function snapshotFreshScores(
  byBeatmap: Map<number, SoloScore[]>,
  mode: number
): { freshByMap: Map<number, SoloScore[]>; preState: Map<number, MapStateBefore> } {
  const db = getDb();
  const exists = db.prepare("SELECT 1 FROM scores WHERE id = ?");
  const preStateStmt = db.prepare(
    `SELECT played, best_lazer_score_id AS best FROM beatmap_user WHERE beatmap_id = ? AND ruleset = ${mode}`
  );
  const freshByMap = new Map<number, SoloScore[]>();
  const preState = new Map<number, MapStateBefore>();
  for (const [beatmapId, scores] of byBeatmap) {
    const fresh = scores.filter(
      (s) => !exists.get(s.id) && !outOfScopeScoreIds.has(s.id)
    );
    if (fresh.length === 0) continue;
    freshByMap.set(beatmapId, fresh);
    preState.set(beatmapId, preStateStmt.get(beatmapId) as MapStateBefore);
  }
  return { freshByMap, preState };
}

/**
 * Maps absent from the catalog (just ranked, or catalog not imported yet):
 * the FULL MAPSET is imported (all diffs, not just the played diff), with
 * backfill of any scores on the other diffs.
 */
async function importUnknownSets(byBeatmap: Map<number, SoloScore[]>): Promise<void> {
  const knownMap = getDb().prepare("SELECT 1 FROM beatmaps WHERE id = ?");
  const unknown = [...byBeatmap.keys()].filter(
    (id) => !knownMap.get(id) && !unimportableMapIds.has(id)
  );
  if (unknown.length === 0) return;
  const setIds = new Set<number>();
  const needLookup: number[] = [];
  for (const id of unknown) {
    const sid = byBeatmap.get(id)?.[0]?.beatmap?.beatmapset_id;
    if (sid) setIds.add(sid);
    else needLookup.push(id);
  }
  for (let i = 0; i < needLookup.length; i += 50) {
    try {
      const fetched = await getBeatmapsByIds(needLookup.slice(i, i + 50), "high");
      for (const b of fetched) setIds.add(b.beatmapset_id);
    } catch (e) {
      logError(e, "poll: lookup of new maps");
    }
  }
  for (const sid of setIds) {
    try {
      await importSetById(sid);
    } catch (e) {
      logError(e, `poll: import of set ${sid}`);
    }
  }
}

/**
 * Stores the fresh scores and lists the new BESTS among them (first clear or
 * improvement), compared against the pre-import snapshot so a best on a map
 * imported by this very poll (score saved during the set import) is seen too.
 */
function storeFreshScores(
  freshByMap: Map<number, SoloScore[]>,
  preState: Map<number, MapStateBefore>,
  mode: number
): { newCount: number; freshBeatmapIds: number[]; bestEvents: BestEvent[] } {
  const db = getDb();
  let newCount = 0;
  const freshBeatmapIds: number[] = [];
  const bestEvents: BestEvent[] = [];
  const bestRow = db.prepare(
    `SELECT rank, accuracy, fc_state,
            COALESCE(classic_total_score, total_score) AS score,
            total_score AS score_std,
            max_combo AS combo, pp, mods, statistics, ended_at
     FROM scores WHERE id = ?`
  );
  const statusStmt = db.prepare("SELECT status FROM beatmaps WHERE id = ?");
  for (const [beatmapId, fresh] of freshByMap) {
    // Graveyard/WIP/qualified plays are NOT stored at all: osu! wipes them
    // when the map gets ranked/loved (you must replay it), so storing them
    // would create phantom clears the day the status flips.
    const st = (statusStmt.get(beatmapId) as { status: number } | undefined)?.status;
    if (!(st === 1 || st === 2 || st === 4)) {
      // remember them: logged once, then silent for the session
      for (const s of fresh) outOfScopeScoreIds.add(s.id);
      if (st == null) unimportableMapIds.add(beatmapId);
      logActivity(
        "poll",
        () => `${mapLabel(beatmapId)} · ${fresh.length} score(s) on an unranked map (ignored)`
      );
      continue;
    }
    newCount += fresh.length;
    // markFetched: false => the map stays in the backfill queue, which will
    // later fetch the FULL list (old bests included)
    const result = saveScores(beatmapId, fresh, {
      markFetched: false,
      ruleset: mode,
    });
    logActivity(
      "poll",
      () => `${mapLabel(beatmapId)} · ${fresh.length} new score(s)`
    );
    freshBeatmapIds.push(beatmapId);
    const pre = preState.get(beatmapId);
    const bestId = result.bestScoreId;
    if (bestId != null && bestId !== (pre?.best ?? null)) {
      const s = bestRow.get(bestId) as
        | {
            rank: string;
            accuracy: number;
            fc_state: number;
            score: number;
            score_std: number | null;
            combo: number;
            pp: number | null;
            mods: string;
            statistics: string;
            ended_at: string;
          }
        | undefined;
      if (s)
        bestEvents.push({
          beatmapId,
          ruleset: mode,
          firstClear: !(pre?.played === 1),
          grade: s.rank,
          accuracy: s.accuracy,
          fcState: s.fc_state,
          score: s.score,
          scoreStd: s.score_std,
          combo: s.combo,
          pp: s.pp,
          endedAt: s.ended_at,
          modsJson: s.mods,
          statisticsJson: s.statistics,
          moddedSr: null,
          globalRank: null,
        });
    }
  }
  return { newCount, freshBeatmapIds, bestEvents };
}

/** The immediate country check of every map that just received a score. */
async function checkCountryNow(
  freshBeatmapIds: number[],
  bestEvents: BestEvent[],
  mode: number
): Promise<void> {
  const db = getDb();
  const invalidateCountry = db.prepare(
    `UPDATE beatmap_user SET country_checked_at = NULL WHERE beatmap_id = ? AND ruleset = ${mode}`
  );
  for (const id of freshBeatmapIds) {
    try {
      // Read BEFORE applyCountryCheck stamps the new state: improving my own
      // held #1 must not display the current runner-up as "sniped".
      const wasFirst =
        (
          db
            .prepare(
              `SELECT country_first FROM beatmap_user WHERE beatmap_id = ? AND ruleset = ${mode}`
            )
            .get(id) as { country_first: number } | undefined
        )?.country_first === 1;
      const countryScores = await getCountryTopScores(
        id,
        "high",
        rulesetDef(mode).apiName
      );
      const top = countryScores[0] ?? null;
      const stillFirst = top != null && top.user_id === config.osuUserId;
      // The leaderboard can lag behind a fresh submit: right after MY OWN
      // score it may still show the previous holder. Applying that stale
      // "not #1" to a held #1 would record a false lost event (and, now
      // that losses notify, ping Discord with it), then a false "gained"
      // when the confirmation lands. Keep the held state untouched and let
      // the deferred confirm below decide whether the loss is real.
      if (!(wasFirst && !stillFirst)) applyCountryCheck(id, countryScores, true, mode);
      // Discord: mark the best as "country #1 at submit time" (display only,
      // no country event notifications). The runner-up is the previous
      // holder, the player this score just sniped.
      if (top && top.user_id === config.osuUserId) {
        const best = bestEvents.find((b) => b.beatmapId === id);
        if (best) {
          best.countryFirst = true;
          best.snipedUsername = wasFirst
            ? null
            : countryScores[1]?.user?.username ?? null;
        }
      }
      // The leaderboard can lag behind a fresh submit: if I'm not on top
      // right now, don't trust the result. Leave the map in the sweep queue
      // (survives a restart: the periodic tick re-checks it within minutes)
      // AND schedule a quick confirmation ~10 min from now.
      if (!(top && top.user_id === config.osuUserId)) {
        invalidateCountry.run(id);
        scheduleCountryConfirm(id, mode);
      }
    } catch (e) {
      logError(e, `immediate country check map ${id}`);
      invalidateCountry.run(id); // the background sweep will retry
      if (isCountryAuthError(e)) break;
    }
  }
}

/**
 * What each new best still lacks before it is announced:
 * - its global leaderboard position: IMMEDIATE check for every new best (like
 *   the country one, and regardless of the sweep/tracking state), the global
 *   tops stay current and the notification shows the rank when <= 100;
 * - the star rating with the play's mods (Discord display only).
 */
async function completeBestEvents(bestEvents: BestEvent[], mode: number): Promise<void> {
  const db = getDb();
  const discord = getDiscordSettings();
  // any webhook subscribed to bests: the per-webhook flags are the routing
  const discordOn = discord.webhooks.some((w) => w.bests);
  for (const e of bestEvents) {
    if (discordOn) {
      // Rating for the mods as they were played, rate included, computed
      // from the .osu file: the API only knows the legacy mod combinations.
      const mods = srMods(e.modsJson);
      if (mods.length > 0) {
        // shared with the metrics view: read the modded_sr cache first and
        // store what gets computed (misses re-ran the whole computation on
        // every improved best of the same map+mods)
        const key = srModsKey(mods);
        const hit = getDb()
          .prepare(
            "SELECT star_rating FROM modded_sr WHERE beatmap_id = ? AND ruleset = ? AND mods = ?"
          )
          .get(e.beatmapId, mode, key) as
          | { star_rating: number | null }
          | undefined;
        if (hit) e.moddedSr = hit.star_rating;
        else {
          e.moddedSr = await localStarRating(e.beatmapId, mods, mode);
          getDb()
            .prepare(
              "INSERT OR REPLACE INTO modded_sr (beatmap_id, ruleset, mods, star_rating) VALUES (?, ?, ?, ?)"
            )
            .run(e.beatmapId, mode, key, e.moddedSr);
        }
      }
    }
    try {
      // read BEFORE the check stamps anything: needed by the lag guard below
      const prevGlobal =
        (
          db
            .prepare(
              `SELECT global_rank FROM beatmap_user WHERE beatmap_id = ? AND ruleset = ${mode}`
            )
            .get(e.beatmapId) as { global_rank: number | null } | undefined
        )?.global_rank ?? null;
      e.globalRank = await getUserBeatmapPosition(
        e.beatmapId,
        config.osuUserId,
        "high",
        rulesetDef(mode).apiName
      );
      // Same lag guard as the country check: right after my own score the
      // leaderboard can still miss it, and a held top-100 position would
      // read worse (or absent) for a moment. My own new best can only ever
      // improve my rank, so a worse reading here is stale by definition:
      // skip the write (a false "lost tier" event would notify now) and
      // let the deferred confirm below settle it.
      const lagging =
        prevGlobal != null &&
        prevGlobal <= 100 &&
        (e.globalRank == null || e.globalRank > prevGlobal);
      if (!lagging) applyGlobalCheck(e.beatmapId, e.globalRank, true, mode);
      // the leaderboard may not include the fresh score yet: confirm later
      scheduleGlobalConfirm(e.beatmapId, mode);
    } catch (err) {
      // failed check: back into the sweep queue, it will retry
      logError(err, `position check map ${e.beatmapId}`);
      db.prepare(
        `UPDATE beatmap_user SET global_checked_at = NULL WHERE beatmap_id = ? AND ruleset = ${mode}`
      ).run(e.beatmapId);
    }
  }
}

/**
 * New plays move the profile figures (play count, play time, total score, pp,
 * medals). Drop the stored profile's freshness stamp (so a failed refresh is
 * retried by the next /auth/status hit) AND refresh it right now in the
 * background: by the time the UI learns about the best (status poll, up to
 * 5 s), the fresh numbers are already stored, and the profile tiles count up
 * in the SAME wave as the aggregates instead of one minute behind them.
 */
function refreshProfileAfterPlays(mode: number): void {
  try {
    const p = getStoredProfile(mode);
    if (p?.fetched_at) {
      delete p.fetched_at;
      setState(profileKey(mode), JSON.stringify(p));
    }
    if (isUserConnected()) void refreshStoredProfile(mode);
  } catch {
    /* cosmetic freshness only: never let it break the poll */
  }
}

function getPollMs(): number {
  const v = Number(getState("poll_interval_seconds"));
  return (Number.isFinite(v) && v >= 10 ? v : config.pollIntervalSeconds) * 1000;
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

export function startPolling(): void {
  if (pollTimer) return;
  const tick = () => {
    // no credentials yet (first launch, UI settings not filled): stay quiet
    // instead of spamming an error every interval
    if (!config.hasCredentials) return;
    // NB: polling keeps running during the catalog import on purpose, new
    // scores must never be missed; it is high-priority and cheap.
    void pollRecentScores().catch((e) =>
      logError(e, "poll of recent scores (will retry on the next tick)")
    );
    // Self-healing sweeps: whenever tracking is on, the pass is idle and maps
    // are queued (requeues, backfill catch-up, failure stop…), resume without
    // waiting for the 6 h tick or a manual click. EXISTS check: ~free.
    const queued = (cond: string) =>
      getDb()
        .prepare(
          `SELECT 1 FROM beatmap_user u JOIN beatmaps b ON b.id = u.beatmap_id
           WHERE u.played = 1 AND ${cond}
             AND u.ruleset IN (${sqlIn(getStartedRulesets())})
             AND (b.ruleset = u.ruleset OR b.ruleset = 0) LIMIT 1`
        )
        .get() != null;
    const sweepsFree =
      !status.backfill.running && !running.catalog && status.phase !== "catalog";
    if (
      sweepsFree &&
      isGlobalTrackingEnabled() &&
      !running.global &&
      queued("u.global_checked_at IS NULL")
    )
      void runGlobalSweep().catch((e) => logError(e, "global sweep"));
    if (
      sweepsFree &&
      isUserConnected() &&
      !running.country &&
      queued("u.country_checked_at IS NULL")
    )
      void runCountrySweep().catch((e) => logError(e, "country sweep"));
  };
  tick();
  pollTimer = setInterval(tick, getPollMs());
}

/** Re-applies the polling interval after a settings change. */
export function applyPollInterval(): void {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
  startPolling();
}
