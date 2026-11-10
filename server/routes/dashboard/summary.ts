import { Router } from "express";
import { getDb } from "../../db/db.js";
import { maniaKeysSql } from "../../logic/rulesets.js";
import { ensureMissingFresh, N_OBJ, scoresVersion, witherSql } from "../../logic/scoreSql.js";
import { dashboardScope } from "./scope.js";

export const summaryRouter = Router();

// The dashboard summary runs 13 aggregates over the whole pool (~10 s on a full
// osu! catalog) and is asked for on every visit. Kept per mode/pool/keys, thrown
// away as soon as a score lands (a fresh play shows up at once) and after a
// minute, so the map count still climbs while an import runs.
const statsCache = new Map<
  string,
  { version: string; at: number; payload: unknown }
>();

const STATS_TTL_MS = 60_000;

summaryRouter.get("/stats", (req, res) => {
  const { R, POOL, STATUSES } = dashboardScope(req);

  const version = scoresVersion();
  // POOL/STATUSES are the canonical SQL strings (pool+keys fold into POOL):
  // junk query values collapse into one entry instead of growing the cache
  const cacheKey = `${R}|${POOL}|${STATUSES}`;
  const hit = statsCache.get(cacheKey);
  if (hit && hit.version === version && Date.now() - hit.at < STATS_TTL_MS) {
    // LRU touch: re-insert so a live entry is not first in line for eviction
    statsCache.delete(cacheKey);
    statsCache.set(cacheKey, hit);
    return res.json(hit.payload);
  }

  ensureMissingFresh();
  const db = getDb();
  const one = <T>(sql: string) => db.prepare(sql).get() as T;

  const totals = one<{
    total: number;
    played: number;
    fetched: number;
    ranked_total: number;
    ranked_played: number;
    loved_total: number;
    loved_played: number;
    country_firsts: number;
    country_ranked: number;
    country_loved: number;
    fc: number;
    fc_ranked: number;
    fc_loved: number;
  }>(`
    SELECT COUNT(*) total,
      SUM(CASE WHEN u.played = 1 THEN 1 ELSE 0 END) played,
      SUM(CASE WHEN u.fetched_at IS NOT NULL THEN 1 ELSE 0 END) fetched,
      SUM(CASE WHEN b.status IN (1, 2) THEN 1 ELSE 0 END) ranked_total,
      SUM(CASE WHEN b.status IN (1, 2) AND u.played = 1 THEN 1 ELSE 0 END) ranked_played,
      SUM(CASE WHEN b.status = 4 THEN 1 ELSE 0 END) loved_total,
      SUM(CASE WHEN b.status = 4 AND u.played = 1 THEN 1 ELSE 0 END) loved_played,
      SUM(COALESCE(u.country_first, 0)) country_firsts,
      SUM(CASE WHEN b.status IN (1, 2) THEN COALESCE(u.country_first, 0) ELSE 0 END) country_ranked,
      SUM(CASE WHEN b.status = 4 THEN COALESCE(u.country_first, 0) ELSE 0 END) country_loved,
      SUM(COALESCE(u.best_fc, 0)) fc,
      SUM(CASE WHEN b.status IN (1, 2) THEN COALESCE(u.best_fc, 0) ELSE 0 END) fc_ranked,
      SUM(CASE WHEN b.status = 4 THEN COALESCE(u.best_fc, 0) ELSE 0 END) fc_loved
    FROM beatmaps b LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
    WHERE ${POOL} AND b.status IN ${STATUSES}`);

  const scoreSums = one<{
    lazer: number;
    classic: number;
    wither: number;
  }>(`
    SELECT
      COALESCE(SUM(s.total_score), 0) lazer,
      COALESCE(SUM(COALESCE(s.classic_total_score, s.total_score)), 0) classic,
      ${
        // wither is std-only (its formula uses std object counts): the other
        // modes showed a non-zero total next to a missing_wither of NULL
        R === 0
          ? `COALESCE(SUM(CASE WHEN ${N_OBJ} > 0
        THEN ${witherSql("s.total_score")}
        ELSE s.total_score END), 0)`
          : "0"
      } wither
    FROM beatmap_user u
    JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
    LEFT JOIN scores s ON s.id = u.best_lazer_score_id
    WHERE u.played = 1 AND ${POOL} AND b.status IN ${STATUSES}`);

  // Total realistic missing over the WHOLE catalog: unplayed maps count for
  // their full prediction.
  const missingSums = one<{
    missing: number;
    missingClassic: number;
    missingWither: number;
  }>(`
    SELECT
      COALESCE(SUM(u.missing_lazer), 0) missing,
      COALESCE(SUM(u.missing_classic), 0) missingClassic,
      COALESCE(SUM(u.missing_wither), 0) missingWither
    FROM beatmaps b
    LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
    WHERE ${POOL} AND b.status IN ${STATUSES}`);

  const oneMillions =
    R === 3
      ? one<{ c: number }>(`
          SELECT COUNT(DISTINCT s.beatmap_id) c
          FROM scores s
          JOIN beatmaps b ON b.id = s.beatmap_id
          WHERE s.ruleset = 3 AND s.passed = 1
            AND COALESCE(s.nomod_score, s.total_score) = 1000000
            AND ${POOL} AND b.status IN ${STATUSES}`).c
      : 0;

  // Global tops counters (cumulative: top8 includes top1, etc.). All zeros
  // until the global sweep has run at least once.
  const globalTops = one<{
    top1: number; top8: number; top15: number;
    top25: number; top50: number; top100: number;
    checked: number;
  }>(`
    SELECT
      COALESCE(SUM(u.global_rank = 1), 0) top1,
      COALESCE(SUM(u.global_rank <= 8), 0) top8,
      COALESCE(SUM(u.global_rank <= 15), 0) top15,
      COALESCE(SUM(u.global_rank <= 25), 0) top25,
      COALESCE(SUM(u.global_rank <= 50), 0) top50,
      COALESCE(SUM(u.global_rank <= 100), 0) top100,
      COUNT(*) checked
    FROM beatmap_user u
    JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
    WHERE ${POOL} AND b.status IN ${STATUSES} AND u.global_rank IS NOT NULL`);

  // osu! leaderboard semantics: the map's grade/FC state = that of the score
  // that counts on the LB, i.e. the BEST by score (not the best grade).
  const grades = db
    .prepare(
      `SELECT s.rank AS grade, COUNT(*) c
       FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
       JOIN scores s ON s.id = u.best_lazer_score_id
       WHERE ${POOL} AND b.status IN ${STATUSES}
       GROUP BY s.rank`
    )
    .all();

  const fc = db
    .prepare(
      `SELECT s.fc_state, COUNT(*) c
       FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
       JOIN scores s ON s.id = u.best_lazer_score_id
       WHERE ${POOL} AND b.status IN ${STATUSES}
       GROUP BY s.fc_state`
    )
    .all();

  // Extra completion gauges (PFC / SS / S+), taken from the BEST score only,
  // osu! leaderboard semantics, same as the Grades card: an old SS beaten by a
  // higher non-SS play does not count. top100 comes from the live global rank.
  // mania 1M club: monotone "ever achieved" (a later higher modded best does
  // not remove the 1M), matching how the community counts them
  const ONEM_JOIN =
    R === 3
      ? `LEFT JOIN (SELECT DISTINCT beatmap_id FROM scores
           WHERE ruleset = 3 AND passed = 1
             AND COALESCE(nomod_score, total_score) = 1000000
         ) om ON om.beatmap_id = b.id`
      : "";
  const FLAGS_JOIN = `LEFT JOIN scores bs ON bs.id = u.best_lazer_score_id ${ONEM_JOIN}`;
  const GAUGE_COLS = `,
    SUM(CASE WHEN bs.fc_state = 0 THEN 1 ELSE 0 END) pfc,
    SUM(CASE WHEN bs.rank IN ('X','XH') THEN 1 ELSE 0 END) ss,
    SUM(CASE WHEN bs.rank IN ('S','SH') THEN 1 ELSE 0 END) gradeS,
    SUM(CASE WHEN bs.rank = 'A' THEN 1 ELSE 0 END) gradeA,
    SUM(CASE WHEN bs.rank = 'B' THEN 1 ELSE 0 END) gradeB,
    SUM(CASE WHEN bs.rank = 'C' THEN 1 ELSE 0 END) gradeC,
    SUM(CASE WHEN bs.rank = 'D' THEN 1 ELSE 0 END) gradeD,
    SUM(CASE WHEN u.played = 1 AND COALESCE(u.best_fc, 0) = 0 THEN 1 ELSE 0 END) nonfc,
    SUM(CASE WHEN u.global_rank = 1 THEN 1 ELSE 0 END) top1,
    SUM(CASE WHEN u.global_rank <= 8 THEN 1 ELSE 0 END) top8,
    SUM(CASE WHEN u.global_rank <= 15 THEN 1 ELSE 0 END) top15,
    SUM(CASE WHEN u.global_rank <= 25 THEN 1 ELSE 0 END) top25,
    SUM(CASE WHEN u.global_rank <= 50 THEN 1 ELSE 0 END) top50,
    SUM(CASE WHEN u.global_rank <= 100 THEN 1 ELSE 0 END) top100${
      R === 3 ? ",\n    SUM(CASE WHEN om.beatmap_id IS NOT NULL THEN 1 ELSE 0 END) onem" : ""
    }`;

  // Converts bucket by their PER-MODE attributes (like /table and /snapshot):
  // without this the live "by star rating"/"by max combo" panels and the time
  // machine at today's date disagreed by construction on non-std tabs.
  const CA_JOIN =
    R === 0
      ? ""
      : `LEFT JOIN convert_attrs ca ON ca.beatmap_id = b.id AND ca.ruleset = ${R} AND b.ruleset != ${R}`;
  const SR_EXPR =
    R === 0 ? "b.star_rating" : "COALESCE(ca.star_rating, b.star_rating)";
  const COMBO_EXPR =
    R === 0 ? "b.max_combo" : "COALESCE(ca.max_combo, b.max_combo)";

  const bySr = db
    .prepare(
      `SELECT MIN(CAST(${SR_EXPR} AS INTEGER), 10) sr,
        COUNT(*) total, SUM(CASE WHEN u.played = 1 THEN 1 ELSE 0 END) played,
        SUM(COALESCE(u.country_first, 0)) country,
        SUM(COALESCE(u.best_fc, 0)) fc${GAUGE_COLS}
       FROM beatmaps b LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
       ${FLAGS_JOIN} ${CA_JOIN}
       WHERE ${POOL} AND b.status IN ${STATUSES} AND ${SR_EXPR} IS NOT NULL
       GROUP BY sr ORDER BY sr`
    )
    .all();

  const byYear = db
    .prepare(
      `SELECT strftime('%Y', st.ranked_date) year,
        COUNT(*) total, SUM(CASE WHEN u.played = 1 THEN 1 ELSE 0 END) played,
        SUM(COALESCE(u.country_first, 0)) country,
        SUM(COALESCE(u.best_fc, 0)) fc${GAUGE_COLS}
       FROM beatmaps b
       JOIN beatmapsets st ON st.id = b.beatmapset_id
       LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
       ${FLAGS_JOIN}
       WHERE ${POOL} AND b.status IN ${STATUSES} AND st.ranked_date IS NOT NULL
       GROUP BY year ORDER BY year`
    )
    .all();

  // Generic distributions by capped integer bucket (AR/OD/HP/CS, length, combo)
  const dist = (expr: string, cap: number) =>
    db
      .prepare(
        `SELECT MIN(CAST(${expr} AS INTEGER), ${cap}) AS bucket,
          COUNT(*) total, SUM(CASE WHEN u.played = 1 THEN 1 ELSE 0 END) played,
          SUM(COALESCE(u.country_first, 0)) country,
          SUM(COALESCE(u.best_fc, 0)) fc${GAUGE_COLS}
         FROM beatmaps b LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
         ${FLAGS_JOIN} ${CA_JOIN}
         WHERE ${POOL} AND b.status IN ${STATUSES} AND ${expr} IS NOT NULL
         GROUP BY bucket ORDER BY bucket`
      )
      .all();

  // hero rows (Global / Ranked / Loved): same gauges, bucketed by status
  const byStatus = db
    .prepare(
      `SELECT CASE WHEN b.status = 4 THEN 'loved' ELSE 'ranked' END AS bucket,
        COUNT(*) total, SUM(CASE WHEN u.played = 1 THEN 1 ELSE 0 END) played,
        SUM(COALESCE(u.country_first, 0)) country,
        SUM(COALESCE(u.best_fc, 0)) fc${GAUGE_COLS}
       FROM beatmaps b LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
       ${FLAGS_JOIN}
       WHERE ${POOL} AND b.status IN ${STATUSES}
       GROUP BY bucket`
    )
    .all();

  // Playback-rate histogram (0.1 buckets, 0.5x-2.0x): the rate of each map's
  // BEST. Unlike the other dimensions a rate is a property of the SCORE, so
  // "total" has no meaning here, only played/FC/grades do.
  const byRate = db
    .prepare(
      `SELECT MIN(MAX(CAST(s.rate * 10 AS INTEGER), 5), 20) AS bucket,
        COUNT(*) played,
        SUM(COALESCE(u.best_fc, 0)) fc,
        SUM(CASE WHEN s.fc_state = 0 THEN 1 ELSE 0 END) pfc,
        SUM(CASE WHEN s.rank IN ('X','XH') THEN 1 ELSE 0 END) ss,
        SUM(CASE WHEN s.rank IN ('S','SH') THEN 1 ELSE 0 END) gradeS,
        SUM(CASE WHEN s.rank = 'A' THEN 1 ELSE 0 END) gradeA,
        SUM(CASE WHEN s.rank = 'B' THEN 1 ELSE 0 END) gradeB,
        SUM(CASE WHEN s.rank = 'C' THEN 1 ELSE 0 END) gradeC,
        SUM(CASE WHEN s.rank = 'D' THEN 1 ELSE 0 END) gradeD,
        SUM(CASE WHEN COALESCE(u.best_fc, 0) = 0 THEN 1 ELSE 0 END) nonfc,
        SUM(CASE WHEN u.global_rank = 1 THEN 1 ELSE 0 END) top1,
        SUM(CASE WHEN u.global_rank <= 8 THEN 1 ELSE 0 END) top8,
        SUM(CASE WHEN u.global_rank <= 15 THEN 1 ELSE 0 END) top15,
        SUM(CASE WHEN u.global_rank <= 25 THEN 1 ELSE 0 END) top25,
        SUM(CASE WHEN u.global_rank <= 50 THEN 1 ELSE 0 END) top50,
        SUM(CASE WHEN u.global_rank <= 100 THEN 1 ELSE 0 END) top100,
        ${R === 3 ? "SUM(CASE WHEN om.beatmap_id IS NOT NULL THEN 1 ELSE 0 END)" : "0"} onem,
        SUM(COALESCE(u.country_first, 0)) country
       FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
       JOIN scores s ON s.id = u.best_lazer_score_id
       ${ONEM_JOIN}
       WHERE ${POOL} AND b.status IN ${STATUSES}
       GROUP BY bucket ORDER BY bucket`
    )
    .all();

  const byAr = dist("b.ar", 10);
  const byOd = dist("b.od", 10);
  const byHp = dist("b.hp", 10);
  // mania: the "CS" dimension IS the key count, not the raw circle size. Capped
  // at 18 because dual-stage maps go up to 9K+9K: stopping at 10 hid every one
  // of them behind a single "10+" bucket.
  const byCs = dist(R === 3 ? maniaKeysSql() : "b.cs", R === 3 ? 18 : 10);
  const byLen = dist("b.total_length / 60", 10); // one-minute buckets
  const byCombo = dist(`${COMBO_EXPR} / 250`, 10); // buckets of 250, 2500+

  const payload = {
    totals, scoreSums: { ...scoreSums, ...missingSums }, grades, fc, globalTops,
    oneMillions,
    bySr, byYear, byAr, byOd, byHp, byCs, byLen, byCombo, byStatus, byRate,
  };
  statsCache.set(cacheKey, { version, at: Date.now(), payload });
  while (statsCache.size > 16)
    statsCache.delete(statsCache.keys().next().value!);
  res.json(payload);
});
