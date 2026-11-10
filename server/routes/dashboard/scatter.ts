import { Router } from "express";
import { getDb } from "../../db/db.js";
import { scoresVersion } from "../../logic/scoreSql.js";
import { ppLocalVersion } from "../../osu/ppFill.js";
import { dashboardScope } from "./scope.js";

export const scatterRouter = Router();

// Accuracy vs difficulty: ONE point per map (the best score), compact tuples
// [beatmap_id, stars, accuracy, fc_state, grade 0-7 (D..XH)] so ~100k points
// stay a light payload. Cached by scores version like /records.
const scatterCache = new Map<string, { version: string; payload: unknown }>();

scatterRouter.get("/scatter", (req, res) => {
  const { R, POOL, STATUSES } = dashboardScope(req);
  // time machine: &day=YYYY-MM-DD replays the best per map from the scores
  // up to that day (window function) instead of reading beatmap_user
  const dayRaw = String(req.query.day ?? "");
  const day = /^\d{4}-\d{2}-\d{2}$/.test(dayRaw) ? dayRaw : null;
  const version = `${scoresVersion()}|pp${ppLocalVersion()}`;
  const cacheKey = `${R}|${POOL}|${STATUSES}|${day ?? "live"}`;
  const hit = scatterCache.get(cacheKey);
  if (hit && hit.version === version) {
    scatterCache.delete(cacheKey); // LRU touch
    scatterCache.set(cacheKey, hit);
    return res.json(hit.payload);
  }

  const SR = R === 0 ? "b.star_rating" : "COALESCE(ca.star_rating, b.star_rating)";
  const CA =
    R === 0
      ? ""
      : `LEFT JOIN convert_attrs ca ON ca.beatmap_id = b.id AND ca.ruleset = ${R} AND b.ruleset != ${R}`;
  const COLS = `ROUND(${SR}, 2) AS sr,
         ROUND(s.accuracy, 4) AS acc, s.fc_state AS fc,
         CASE s.rank WHEN 'XH' THEN 7 WHEN 'X' THEN 6 WHEN 'SH' THEN 5
           WHEN 'S' THEN 4 WHEN 'A' THEN 3 WHEN 'B' THEN 2 WHEN 'C' THEN 1
           ELSE 0 END AS g`;
  const rows = (
    day == null
      ? getDb().prepare(
          `SELECT u.beatmap_id AS id, ${COLS}
           FROM beatmap_user u
           JOIN scores s ON s.id = u.best_lazer_score_id
           JOIN beatmaps b ON b.id = u.beatmap_id
           ${CA}
           WHERE u.ruleset = ${R} AND ${POOL} AND b.status IN ${STATUSES}
             AND ${SR} IS NOT NULL`
        )
      : getDb().prepare(
          `SELECT id, sr, acc, fc, g FROM (
             SELECT s.beatmap_id AS id, ${COLS},
               ROW_NUMBER() OVER (
                 PARTITION BY s.beatmap_id
                 ORDER BY COALESCE(s.classic_total_score, s.total_score) DESC,
                   s.ended_at ASC
               ) AS rn
             FROM scores s
             JOIN beatmaps b ON b.id = s.beatmap_id
             ${CA}
             WHERE s.ruleset = ${R} AND s.passed = 1 AND ${POOL}
               AND b.status IN ${STATUSES} AND ${SR} IS NOT NULL
               AND date(s.ended_at) <= '${day}'
           ) WHERE rn = 1`
        )
  ).all() as { id: number; sr: number; acc: number; fc: number; g: number }[];
  const payload = { points: rows.map((r) => [r.id, r.sr, r.acc, r.fc, r.g]) };
  scatterCache.set(cacheKey, { version, payload });
  while (scatterCache.size > 8)
    scatterCache.delete(scatterCache.keys().next().value!);
  res.json(payload);
});

// Names for a handful of maps at once (scatter hover tooltip: the payload
// above ships ids only, 100k titles would triple it for nothing).
scatterRouter.get("/map-names", (req, res) => {
  const ids = String(req.query.ids ?? "")
    .split(",")
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, 30);
  if (ids.length === 0) return res.json({ names: {} });
  const rows = getDb()
    .prepare(
      `SELECT b.id, st.artist, st.title, b.version AS diff
       FROM beatmaps b JOIN beatmapsets st ON st.id = b.beatmapset_id
       WHERE b.id IN (${ids.join(",")})`
    )
    .all() as { id: number; artist: string; title: string; diff: string }[];
  const names: Record<number, string> = {};
  for (const r of rows) names[r.id] = `${r.artist} – ${r.title} [${r.diff}]`;
  res.json({ names });
});
