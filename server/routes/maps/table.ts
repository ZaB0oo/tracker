import { Router } from "express";
import { getDb } from "../../db/db.js";
import { maniaKeysSql, parseRulesetParam } from "../../logic/rulesets.js";
import { PP_SQL } from "../../logic/score.js";
import { ensureMissingFresh } from "../../logic/scoreSql.js";
import { fillSrMods } from "../metrics.js";
import { buildFilters } from "./filters.js";

export const tableRouter = Router();

/**
 * GET /api/table, the UI's central query (sort/filters on the SQL side, stays
 * smooth even with 150k rows; the frontend virtualizes and paginates by offset).
 *
 * Query params:
 *  mode=lazer|classic  displayed score metric
 *  sort=col:dir,col:dir  (whitelist below)
 *  offset, limit
 *  filters: played, fcState, grades, statuses, mods, srMin/Max, arMin/Max,
 *  odMin/Max, csMin/Max, hpMin/Max, lenMin/Max, yearMin/Max, comboMin/Max,
 *  accMin/Max, classicMin/Max, stdMin/Max, missingMin/Max, multMin/Max,
 *  q (free text artist/title/creator/version)
 */
const SORT_COLUMNS: Record<string, string> = {
  ended_at: "s.ended_at",
  score: "score_value",
  missing: "missing_value",
  missing_pct: "missing_pct",
  grade: "grade_order",
  fc_state: "s.fc_state",
  accuracy: "s.accuracy",
  pp: PP_SQL,
  mod_multiplier: "s.mod_multiplier",
  rate: "s.rate",
  artist: "st.artist COLLATE NOCASE",
  title: "st.title COLLATE NOCASE",
  version: "b.version COLLATE NOCASE",
  creator: "st.creator COLLATE NOCASE",
  status: "b.status",
  ranked_date: "st.ranked_date",
  total_length: "b.total_length",
  star_rating: "b.star_rating",
  ar: "b.ar",
  od: "b.od",
  cs: "b.cs",
  hp: "b.hp",
  bpm: "b.bpm",
  max_combo: "b.max_combo",
  score_combo: "s.max_combo",
  global_rank: "u.global_rank",
};

tableRouter.get("/table", (req, res) => {
  const db = getDb();
  const q = req.query as Record<string, string | undefined>;
  const mode = q.mode === "classic" ? "classic" : "lazer";
  // classic is monotone vs standardised on a given map: same best as lazer
  const bestCol = "best_lazer_score_id";
  const scoreExpr =
    mode === "classic"
      ? "COALESCE(s.classic_total_score, s.total_score)"
      : "s.total_score";

  ensureMissingFresh();
  // materialized missing + its best-derived prediction (pred = missing + best)
  const missingSql = `COALESCE(u.missing_${mode}, 0)`;
  const bestExpr =
    mode === "classic"
      ? "COALESCE(s.classic_total_score, s.total_score, 0)"
      : "COALESCE(s.total_score, 0)";
  const predExpr = `(${missingSql} + ${bestExpr})`;
  const R = parseRulesetParam(q.ruleset);
  // converts: per-mode SR / max combo from convert_attrs when fetched
  const SRX = R === 0 ? "b.star_rating" : "COALESCE(ca.star_rating, b.star_rating)";
  const COMBOX = R === 0 ? "b.max_combo" : "COALESCE(ca.max_combo, b.max_combo)";
  const CSX = R === 3 ? maniaKeysSql() : "b.cs";

  const { where, params } = buildFilters(db, q, missingSql);

  const sortParts: string[] = [];
  for (const part of (q.sort ?? "missing:desc").split(",")) {
    const [col, dir] = part.split(":");
    let sqlCol = SORT_COLUMNS[col];
    if (sqlCol === "b.star_rating") sqlCol = SRX;
    if (sqlCol === "b.max_combo") sqlCol = COMBOX;
    if (sqlCol === "b.cs") sqlCol = CSX;
    if (sqlCol) sortParts.push(`${sqlCol} ${dir === "asc" ? "ASC" : "DESC"} NULLS LAST`);
  }
  if (sortParts.length === 0) sortParts.push("missing_value DESC");

  // clamp BOTH ends: limit=-1 is "unlimited" in SQLite (150k-row responses),
  // and NaN would throw at bind time
  const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
  const offset = Math.max(Number(q.offset) || 0, 0);

  const baseSql = `
    FROM beatmaps b
    JOIN beatmapsets st ON st.id = b.beatmapset_id
    LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
    LEFT JOIN convert_attrs ca ON ca.beatmap_id = b.id AND ca.ruleset = ${R} AND b.ruleset != ${R}
    LEFT JOIN scores s ON s.id = u.${bestCol}
    WHERE ${where.join(" AND ")}
  `;

  const rows = db
    .prepare(
      `SELECT
        b.id AS beatmap_id, b.beatmapset_id, b.version, b.status,
        b.total_length, b.bpm, ${CSX} AS cs, b.ar, b.od, b.hp,
        ${SRX} AS star_rating,
        ${COMBOX} AS map_max_combo,
        st.artist, st.title, st.creator, st.ranked_date,
        st.download_disabled AS dmca,
        s.id AS score_id, s.ended_at, s.rank AS grade, s.accuracy,
        s.max_combo AS score_max_combo, ${PP_SQL} AS pp,
        (s.pp IS NULL AND s.pp_local >= 0) AS pp_estimated,
        s.mods, s.fc_state,
        s.mod_multiplier,
        s.rate AS rate,
        s.total_score, s.classic_total_score,
        ${scoreExpr} AS score_value,
        ${missingSql} AS missing_value,
        ROUND(100.0 * ${missingSql} / NULLIF(${predExpr}, 0), 2) AS missing_pct,
        CASE s.rank WHEN 'XH' THEN 7 WHEN 'X' THEN 6 WHEN 'SH' THEN 5 WHEN 'S' THEN 4
             WHEN 'A' THEN 3 WHEN 'B' THEN 2 WHEN 'C' THEN 1 WHEN 'D' THEN 0
             ELSE -1 END AS grade_order,
        COALESCE(u.played, 0) AS played,
        COALESCE(u.country_first, 0) AS country_first,
        u.global_rank
      ${baseSql}
      ORDER BY ${sortParts.join(", ")}
      LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit, offset }) as ({ beatmap_id: number; mods: string } & Record<string, unknown>)[];

  const total = (
    db.prepare(`SELECT COUNT(*) c ${baseSql}`).get(params) as { c: number }
  ).c;

  // the best's modded star rating, cache-served (misses fill in background)
  res.json({ rows: fillSrMods(rows, R, (r) => r.beatmap_id), total, mode });
});
