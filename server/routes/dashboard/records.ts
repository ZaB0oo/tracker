import { Router } from "express";
import { getDb } from "../../db/db.js";
import { PP_SQL, srMods, srModsKey } from "../../logic/score.js";
import { scoresVersion } from "../../logic/scoreSql.js";
import { ppLocalVersion } from "../../osu/ppFill.js";
import { queueModdedSr } from "../metrics.js";
import { viewScope } from "../scope.js";

export const recordsRouter = Router();

// All-time records and averages of the pool, cached by scores version like
// /stats. While modded-SR lookups are still filling, only the two star
// records are recomputed per request, the heavy aggregates stay cached.
const recordsCache = new Map<
  string,
  { version: string; payload: Record<string, unknown>; srPending: boolean; at: number }
>();

recordsRouter.get("/records", (req, res) => {
  const { R, POOL, STATUSES } = viewScope(req);
  // time machine: &day=YYYY-MM-DD computes everything from the scores up to
  // that day, records over the plays so far, aggregates over the best per
  // map AS OF that day (window replay, like the scatter)
  const dayRaw = String(req.query.day ?? "");
  const day = /^\d{4}-\d{2}-\d{2}$/.test(dayRaw) ? dayRaw : null;
  const db = getDb();
  // pp fill version too: the totals below count the locally computed pp
  const version = `${scoresVersion()}|pp${ppLocalVersion()}`;
  const cacheKey = `${R}|${POOL}|${STATUSES}|${day ?? "live"}`;
  const hit = recordsCache.get(cacheKey);
  // TTL on top of the version: the global sweep moves ranks (the avg
  // position tile) without bumping the scores version, see below
  if (
    hit && hit.version === version && !hit.srPending &&
    Date.now() - hit.at < 60_000
  ) {
    recordsCache.delete(cacheKey); // LRU touch
    recordsCache.set(cacheKey, hit);
    return res.json(hit.payload);
  }

  const SR = R === 0 ? "b.star_rating" : "COALESCE(ca.star_rating, b.star_rating)";
  const CA =
    R === 0
      ? ""
      : `LEFT JOIN convert_attrs ca ON ca.beatmap_id = b.id AND ca.ruleset = ${R} AND b.ruleset != ${R}`;
  const MAP_COLS =
    "b.id AS mapId, b.beatmapset_id AS setId, st.artist, st.title, b.version AS diff";
  // star-rating records stay on ranked maps unless the scope IS loved: loved
  // aspire maps carry broken 40★+ ratings that would own the card forever
  const SR_STATUSES = STATUSES === "(4)" ? STATUSES : "(1, 2)";
  const TIME = day ? ` AND date(s.ended_at) <= '${day}'` : "";
  // records OF THE BEST score follow leaderboard semantics, like everything.
  // Live: beatmap_user points at the best. Time machine: the best AS OF the
  // day is replayed with a window function over the scores until then.
  const BESTS = day
    ? `FROM (SELECT s2.*, ROW_NUMBER() OVER (
           PARTITION BY s2.beatmap_id
           ORDER BY COALESCE(s2.classic_total_score, s2.total_score) DESC,
             s2.ended_at ASC
         ) AS rn
         FROM scores s2
         WHERE s2.ruleset = ${R} AND s2.passed = 1
           AND date(s2.ended_at) <= '${day}') s
     JOIN beatmaps b ON b.id = s.beatmap_id
     JOIN beatmapsets st ON st.id = b.beatmapset_id
     LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
     ${CA}
     WHERE s.rn = 1 AND ${POOL} AND b.status IN ${STATUSES}`
    : `FROM beatmap_user u
     JOIN scores s ON s.id = u.best_lazer_score_id
     JOIN beatmaps b ON b.id = u.beatmap_id
     JOIN beatmapsets st ON st.id = b.beatmapset_id
     ${CA}
     WHERE u.ruleset = ${R} AND ${POOL} AND b.status IN ${STATUSES}`;
  // the historical FC state lives on the day's best score, not on today's
  const FC_EXPR = day ? "SUM(s.fc_state <= 1)" : "SUM(COALESCE(u.best_fc, 0))";
  const ALL = `FROM scores s
     JOIN beatmaps b ON b.id = s.beatmap_id
     JOIN beatmapsets st ON st.id = b.beatmapset_id
     ${CA}
     WHERE s.ruleset = ${R} AND s.passed = 1 AND ${POOL} AND b.status IN ${STATUSES}${TIME}`;
  const one = (sql: string) =>
    (db.prepare(sql).get() ?? null) as Record<string, unknown> | null;

  // Star records are about PLAYS, not leaderboard state: every passed score
  // competes (an FC later outscored by a non-FC play is still my hardest FC),
  // and the rating is the one OF THE MODS PLAYED (a HR FC is harder than the
  // nomod rating says). The cache only fills lazily: rank the candidates by
  // an optimistic ceiling (nomod rating times generous mod factors, over-
  // estimating only widens the pool), then walk down until even the ceiling
  // cannot beat the best real value seen. The first 1000 rows usually settle
  // it; when they run out first (thousands of DT plays can carry a ceiling
  // above a 7.2* nomod FC, which then lost to a 7.04* DT one), every play
  // whose ceiling still beats the best found is walked as well. Misses are
  // queued in the background; while any is pending the payload is NOT
  // cached, so the 60s refetch picks them up.
  const SR_CEIL = `${SR}
    * (CASE WHEN s.mods LIKE '%DT%' OR s.mods LIKE '%NC%' OR s.mods LIKE '%WU%'
       THEN 1.8 ELSE 1 END)
    * (CASE WHEN s.mods LIKE '%HR%' OR s.mods LIKE '%DA%' THEN 1.5 ELSE 1 END)`;
  const cachedSr = db.prepare(
    "SELECT star_rating FROM modded_sr WHERE beatmap_id = ? AND ruleset = ? AND mods = ?"
  );
  type Cand = Record<string, unknown> & { mapId: number; mods: string; value: number; ceil: number };
  type Best = (Record<string, unknown> & { value: number }) | null;
  let srPending = false;
  const bestBySr = (extra: string) => {
    const select = (tail: string) =>
      db.prepare(
        `SELECT ${MAP_COLS}, s.ended_at AS at, s.mods AS mods, s.rate AS rate,
           ${SR} AS value, ${SR_CEIL} AS ceil
         ${ALL} ${extra} AND ${SR} IS NOT NULL AND b.status IN ${SR_STATUSES} ${tail}`
      );
    let queued = 0;
    const walk = (cands: Cand[], start: Best): Best => {
      let best = start;
      for (const c of cands) {
        // bound: candidates come in ceiling order, so once even the ceiling
        // cannot beat the best real value found, none of the rest can either
        if (best != null && c.ceil <= best.value) break;
        const played = srMods(c.mods);
        let sr = c.value;
        if (played.length > 0) {
          const hit = cachedSr.get(c.mapId, R, srModsKey(played)) as
            | { star_rating: number | null }
            | undefined;
          // a stored null is a permanent failure: keep the nomod rating
          if (hit) sr = hit.star_rating ?? c.value;
          else {
            srPending = true;
            // the downloads behind these run one at a time: 1000 per call at
            // most, like the window alone allowed, so the poll never waits long
            if (queued++ < 1000) queueModdedSr(c.mapId, played, srModsKey(played), R);
          }
        }
        if (best == null || sr > best.value) {
          const { mods: _raw, ceil: _c, ...entry } = c;
          best = { ...entry, value: sr, mods: played.map((m) => m.acronym) };
        }
      }
      return best;
    };
    const first = select("ORDER BY ceil DESC LIMIT 1000").all() as Cand[];
    const best = walk(first, null);
    // the window ran out before the bound settled it
    return first.length === 1000 && best != null && first[999].ceil > best.value
      ? walk(select(`AND ${SR_CEIL} > ? ORDER BY ceil DESC`).all(best.value) as Cand[], best)
      : best;
  };

  // mean global position over the checked maps of the scope. Live state
  // only: snapshots replay tier counts, not exact positions, so the strip
  // hides the tile in the time machine.
  const avgGlobalRank = () =>
    (
      db
        .prepare(
          `SELECT ROUND(AVG(u.global_rank), 1) v FROM beatmap_user u
           JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
           WHERE ${POOL} AND b.status IN ${STATUSES}
             AND u.global_rank IS NOT NULL`
        )
        .get() as { v: number | null }
    ).v;

  // Same scores: only what moves without a new one is redone, the rest
  // stays. The star records while their modded ratings are still filling;
  // the mean position once a minute. Lumped together, past the minute every
  // request redid both star walks while the position never refreshed.
  if (hit && hit.version === version) {
    if (hit.srPending) {
      hit.payload.bestFcSr = bestBySr("AND s.fc_state <= 1");
      hit.payload.bestSsSr = bestBySr("AND s.rank IN ('X','XH')");
      hit.srPending = srPending;
    }
    if (Date.now() - hit.at >= 60_000) {
      (hit.payload.stats as Record<string, unknown>).avgGlobalRank = avgGlobalRank();
      hit.at = Date.now();
    }
    recordsCache.delete(cacheKey); // LRU touch
    recordsCache.set(cacheKey, hit);
    return res.json(hit.payload);
  }

  // official weighting over the pp best of each map (0.95^i + the bonus term)
  const weighAll = (rows: { pp: number }[]): number => {
    let t = 0;
    rows.forEach((r, i) => {
      t += r.pp * 0.95 ** i;
    });
    return t + 416.6667 * (1 - 0.995 ** Math.min(rows.length, 1000));
  };
  const ppRows = db
    .prepare(
      `SELECT MAX(${PP_SQL}) AS pp ${ALL} AND ${PP_SQL} IS NOT NULL
       GROUP BY s.beatmap_id ORDER BY pp DESC`
    )
    .all() as { pp: number }[];
  const weightedPp = weighAll(ppRows);
  // the same figure from OFFICIAL pp only, what the profile would say if
  // the locally estimated scores (unranked mod combos) did not exist
  const weightedPpOfficial = weighAll(
    db
      .prepare(
        `SELECT MAX(s.pp) AS pp ${ALL} AND s.pp IS NOT NULL
         GROUP BY s.beatmap_id ORDER BY pp DESC`
      )
      .all() as { pp: number }[]
  );
  // the total sums the pp of each map's LEADERBOARD BEST, the same rule as
  // the total-pp metric, so the tile and the metric can never disagree (a
  // beaten play with more pp counts in neither)
  const ppTotals = db
    .prepare(
      `SELECT COALESCE(SUM(${PP_SQL}), 0) AS t, COUNT(${PP_SQL}) AS n,
         SUM(s.total_score) AS std,
         SUM(b.total_length) AS clearLen ${BESTS}`
    )
    .get() as { t: number; n: number; std: number | null; clearLen: number | null };
  // the whole catalog's runtime in the same pool/scope, the denominator of
  // the time-based completion (how much content exists vs how much is cleared)
  const catalogTime = (
    db
      .prepare(
        `SELECT SUM(b.total_length) AS t
         FROM beatmaps b
         JOIN beatmapsets st ON st.id = b.beatmapset_id
         WHERE ${POOL} AND b.status IN ${STATUSES}`
      )
      .get() as { t: number | null }
  ).t;
  const totalPp = ppTotals.t;

  const payload = {
    topClassic: one(`SELECT ${MAP_COLS}, s.ended_at AS at,
        COALESCE(s.classic_total_score, s.total_score) AS value
      ${BESTS} ORDER BY value DESC LIMIT 1`),
    // the pp best of a map can be another score than its classic best
    topPp: one(`SELECT ${MAP_COLS}, s.ended_at AS at, ${PP_SQL} AS value
      ${ALL} AND ${PP_SQL} IS NOT NULL ORDER BY value DESC LIMIT 1`),
    bestFcSr: bestBySr("AND s.fc_state <= 1"),
    bestSsSr: bestBySr("AND s.rank IN ('X','XH')"),
    peakCombo: one(`SELECT ${MAP_COLS}, s.ended_at AS at, s.max_combo AS value
      ${ALL} ORDER BY s.max_combo DESC LIMIT 1`),
    oldest: one(`SELECT ${MAP_COLS}, s.ended_at AS at, NULL AS value
      ${ALL} ORDER BY s.ended_at ASC LIMIT 1`),
    averages: db
      .prepare(
        `SELECT AVG(s.accuracy) acc, AVG(${SR}) sr, AVG(b.total_length) len,
           ${FC_EXPR} fc, COUNT(*) clears,
           SUM(COALESCE(s.classic_total_score, s.total_score)) classic
         ${BESTS}`
      )
      .get(),
    // pool-wide aggregates for the stat strip (every pass, not just bests);
    // playtime approximates each pass by the map length at the rate played
    stats: {
      ...(db
        .prepare(
          `SELECT COUNT(*) AS scores,
             SUM(b.total_length / COALESCE(s.rate, 1)) AS playtime,
             SUM(COALESCE(s.classic_total_score, s.total_score)) AS totalClassic
           ${ALL}`
        )
        .get() as Record<string, unknown>),
      // the sum of the BESTS' standardised scores, the same state the hero
      // shows, every pass summed would double-count replayed maps
      totalStd: ppTotals.std,
      // clear time: the nomod length of every cleared map, counted once
      clearTime: ppTotals.clearLen,
      catalogTime,
      totalPp,
      weightedPp,
      weightedPpOfficial,
      avgPp: ppTotals.n > 0 ? totalPp / ppTotals.n : null,
      avgGlobalRank: avgGlobalRank(),
    },
  };
  recordsCache.set(cacheKey, { version, payload, srPending, at: Date.now() });
  while (recordsCache.size > 16)
    recordsCache.delete(recordsCache.keys().next().value!);
  res.json(payload);
});
