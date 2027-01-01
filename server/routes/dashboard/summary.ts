import type { DatabaseSync } from "node:sqlite";
import { Router } from "express";
import { getDb } from "../../db/db.js";
import { maniaKeysSql } from "../../logic/rulesets.js";
import { ensureMissingFresh, N_OBJ, witherSql } from "../../logic/scoreSql.js";
import { readCache } from "../readCache.js";
import { viewScope, type ViewScope } from "../scope.js";

export const summaryRouter = Router();

// The summary runs a handful of aggregates over the whole pool (seconds on a
// full osu! catalog) and is asked for on every visit. Dropped as soon as a score lands
// (a fresh play shows up at once) and after a minute, so the map count still
// climbs while an import runs.
const cached = readCache<unknown>({ max: 16, ttlMs: 60_000 });

/** GET /api/stats, everything the Overview and Breakdowns tabs show for one scope. */
summaryRouter.get("/stats", (req, res) => {
  const scope = viewScope(req);
  res.json(cached(scope.key, () => buildSummary(scope)));
});

function buildSummary(scope: ViewScope): unknown {
  ensureMissingFresh();
  const db = getDb();
  const completion = completionQueries(db, scope);
  return {
    totals: totals(db, scope),
    scoreSums: { ...scoreSums(db, scope), ...missingSums(db, scope) },
    grades: bestsBy(db, scope, "s.rank AS grade", "s.rank"),
    fc: bestsBy(db, scope, "s.fc_state", "s.fc_state"),
    globalTops: globalTops(db, scope),
    oneMillions: oneMillions(db, scope),
    ...completion,
  };
}

function totals(db: DatabaseSync, { R, POOL, STATUSES }: ViewScope) {
  return db
    .prepare(
      `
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
    WHERE ${POOL} AND b.status IN ${STATUSES}`
    )
    .get();
}

/** Sum of the bests, in the three units the hero shows. */
function scoreSums(db: DatabaseSync, { R, POOL, STATUSES }: ViewScope) {
  return db
    .prepare(
      `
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
    WHERE u.played = 1 AND ${POOL} AND b.status IN ${STATUSES}`
    )
    .get() as { lazer: number; classic: number; wither: number };
}

/** Realistic missing over the WHOLE pool: unplayed maps count for their full prediction. */
function missingSums(db: DatabaseSync, { R, POOL, STATUSES }: ViewScope) {
  return db
    .prepare(
      `
    SELECT
      COALESCE(SUM(u.missing_lazer), 0) missing,
      COALESCE(SUM(u.missing_classic), 0) missingClassic,
      COALESCE(SUM(u.missing_wither), 0) missingWither
    FROM beatmaps b
    LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
    WHERE ${POOL} AND b.status IN ${STATUSES}`
    )
    .get() as { missing: number; missingClassic: number; missingWither: number };
}

/** mania 1M club: maps with a 1,000,000 ever set, whatever the best is today. */
function oneMillions(db: DatabaseSync, { R, POOL, STATUSES }: ViewScope): number {
  if (R !== 3) return 0;
  const row = db
    .prepare(
      `
          SELECT COUNT(DISTINCT s.beatmap_id) c
          FROM scores s
          JOIN beatmaps b ON b.id = s.beatmap_id
          WHERE s.ruleset = 3 AND s.passed = 1
            AND COALESCE(s.nomod_score, s.total_score) = 1000000
            AND ${POOL} AND b.status IN ${STATUSES}`
    )
    .get() as { c: number };
  return row.c;
}

/**
 * Global tops counters (cumulative: top8 includes top1, etc.). All zeros until
 * the global sweep has run at least once.
 */
function globalTops(db: DatabaseSync, { R, POOL, STATUSES }: ViewScope) {
  return db
    .prepare(
      `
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
    WHERE ${POOL} AND b.status IN ${STATUSES} AND u.global_rank IS NOT NULL`
    )
    .get();
}

/**
 * Bests counted by grade or by FC state. osu! leaderboard semantics: the
 * map's grade and FC state are those of the score that counts on the
 * leaderboard, i.e. the BEST by score (not the best grade).
 */
function bestsBy(db: DatabaseSync, { R, POOL, STATUSES }: ViewScope, select: string, groupBy: string) {
  return db
    .prepare(
      `SELECT ${select}, COUNT(*) c
       FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
       JOIN scores s ON s.id = u.best_lazer_score_id
       WHERE ${POOL} AND b.status IN ${STATUSES}
       GROUP BY ${groupBy}`
    )
    .all();
}

/** The completion bars of the Breakdowns tab: one row per bucket, with every gauge. */
function completionQueries(db: DatabaseSync, { R, POOL, STATUSES }: ViewScope) {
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
  // per map, 0 or 1 each, summed per bucket below (the column order IS the
  // order of the fields in every bucket row)
  const FLAG_COLS = `
    CASE WHEN u.played = 1 THEN 1 ELSE 0 END played,
    COALESCE(u.country_first, 0) country,
    COALESCE(u.best_fc, 0) fc,
    CASE WHEN bs.fc_state = 0 THEN 1 ELSE 0 END pfc,
    CASE WHEN bs.rank IN ('X','XH') THEN 1 ELSE 0 END ss,
    CASE WHEN bs.rank IN ('S','SH') THEN 1 ELSE 0 END gradeS,
    CASE WHEN bs.rank = 'A' THEN 1 ELSE 0 END gradeA,
    CASE WHEN bs.rank = 'B' THEN 1 ELSE 0 END gradeB,
    CASE WHEN bs.rank = 'C' THEN 1 ELSE 0 END gradeC,
    CASE WHEN bs.rank = 'D' THEN 1 ELSE 0 END gradeD,
    CASE WHEN u.played = 1 AND COALESCE(u.best_fc, 0) = 0 THEN 1 ELSE 0 END nonfc,
    CASE WHEN u.global_rank = 1 THEN 1 ELSE 0 END top1,
    CASE WHEN u.global_rank <= 8 THEN 1 ELSE 0 END top8,
    CASE WHEN u.global_rank <= 15 THEN 1 ELSE 0 END top15,
    CASE WHEN u.global_rank <= 25 THEN 1 ELSE 0 END top25,
    CASE WHEN u.global_rank <= 50 THEN 1 ELSE 0 END top50,
    CASE WHEN u.global_rank <= 100 THEN 1 ELSE 0 END top100${
      R === 3 ? ",\n    CASE WHEN om.beatmap_id IS NOT NULL THEN 1 ELSE 0 END onem" : ""
    }`;
  const FLAGS = [
    "played", "country", "fc", "pfc", "ss", "gradeS", "gradeA", "gradeB", "gradeC",
    "gradeD", "nonfc", "top1", "top8", "top15", "top25", "top50", "top100",
    ...(R === 3 ? ["onem"] : []),
  ];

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

  // ONE join of the pool to the bests, materialised once and then grouped
  // per panel: these were ten GROUP BYs, each joining the whole catalog to
  // the bests again (~0.4 s apiece on a full osu! catalog). Same buckets
  // (capped integer of the attribute, a NULL attribute left out), same sums,
  // same order.
  const cap = (expr: string, n: number) => `MIN(CAST(${expr} AS INTEGER), ${n})`;
  // [payload key, name of the bucket field, bucket column, rows kept]
  const DIMS: [string, string, string, string][] = [
    ["bySr", "sr", "k_sr", "k_sr IS NOT NULL"],
    // a ranked date strftime cannot read still counts, under a NULL year
    ["byYear", "year", "k_year", "dated"],
    ["byAr", "bucket", "k_ar", "k_ar IS NOT NULL"],
    ["byOd", "bucket", "k_od", "k_od IS NOT NULL"],
    ["byHp", "bucket", "k_hp", "k_hp IS NOT NULL"],
    ["byCs", "bucket", "k_cs", "k_cs IS NOT NULL"],
    ["byLen", "bucket", "k_len", "k_len IS NOT NULL"],
    ["byCombo", "bucket", "k_combo", "k_combo IS NOT NULL"],
    ["byStatus", "bucket", "k_status", "1"],
  ];
  const SUMS = FLAGS.map((f) => `SUM(${f}) ${f}`).join(", ");
  const grouped = db
    .prepare(
      `WITH f AS MATERIALIZED (
         SELECT ${cap(SR_EXPR, 10)} k_sr,
           st.ranked_date IS NOT NULL dated, strftime('%Y', st.ranked_date) k_year,
           ${cap("b.ar", 10)} k_ar, ${cap("b.od", 10)} k_od, ${cap("b.hp", 10)} k_hp,
           -- mania: the "CS" dimension IS the key count, not the raw circle
           -- size, capped at 18: dual-stage maps go up to 9K+9K
           ${cap(R === 3 ? maniaKeysSql() : "b.cs", R === 3 ? 18 : 10)} k_cs,
           ${cap("b.total_length / 60", 10)} k_len,
           ${cap(`${COMBO_EXPR} / 250`, 10)} k_combo,
           CASE WHEN b.status = 4 THEN 'loved' ELSE 'ranked' END k_status,${FLAG_COLS}
         FROM beatmaps b
         LEFT JOIN beatmapsets st ON st.id = b.beatmapset_id
         LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
         ${FLAGS_JOIN} ${CA_JOIN}
         WHERE ${POOL} AND b.status IN ${STATUSES})
       ${DIMS.map(
         ([dim, , k, keep]) =>
           `SELECT '${dim}' dim, ${k} k, COUNT(*) total, ${SUMS} FROM f WHERE ${keep} GROUP BY ${k}`
       ).join("\n UNION ALL ")}
       ORDER BY dim, k`
    )
    .all() as ({ dim: string; k: unknown } & Record<string, unknown>)[];
  const panels: Record<string, Record<string, unknown>[]> = {};
  for (const [dim] of DIMS) panels[dim] = [];
  for (const { dim, k, ...sums } of grouped)
    panels[dim].push({ [DIMS.find((d) => d[0] === dim)![1]]: k, ...sums });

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

  return {
    ...panels,
    byRate,
  };
}
