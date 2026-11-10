import { Router } from "express";
import { getDb } from "../../db/db.js";
import { N_OBJ, witherSql } from "../../logic/scoreSql.js";
import { dashboardScope } from "./scope.js";

export const overlayRouter = Router();

// Compact stats for the stream overlay (?overlay=1), polled every 5s,
// session deltas are computed client-side vs the first response.
overlayRouter.get("/overlay", (req, res) => {
  // &scope=ranked|loved in the overlay URL: same three-way rule as the dashboard
  const { R, POOL, STATUSES } = dashboardScope(req);

  const GRADE_KEYS = ["XH", "X", "SH", "S", "A", "B", "C", "D"] as const;
  const gradeCols = GRADE_KEYS.map(
    (k) => `SUM(CASE WHEN s.rank = '${k}' THEN 1 ELSE 0 END) g_${k.toLowerCase()}`
  ).join(",\n        ");
  const row = getDb()
    .prepare(
      `SELECT
        COUNT(*) total_maps,
        SUM(COALESCE(u.played, 0)) clears,
        ${gradeCols},
        SUM(COALESCE(u.best_fc, 0)) fc,
        SUM(COALESCE(u.country_first, 0)) country,
        SUM(CASE WHEN u.global_rank = 1 THEN 1 ELSE 0 END) top1,
        SUM(CASE WHEN u.global_rank <= 8 THEN 1 ELSE 0 END) top8,
        SUM(CASE WHEN u.global_rank <= 15 THEN 1 ELSE 0 END) top15,
        SUM(CASE WHEN u.global_rank <= 25 THEN 1 ELSE 0 END) top25,
        SUM(CASE WHEN u.global_rank <= 50 THEN 1 ELSE 0 END) top50,
        SUM(CASE WHEN u.global_rank <= 100 THEN 1 ELSE 0 END) top100,
        COALESCE(SUM(COALESCE(s.classic_total_score, s.total_score)), 0) ranked_classic,
        ${
          // wither is a std-only proposal (its formula uses std object
          // counts): a non-zero total next to a missing of 0 on the other
          // tabs was a contradiction
          R === 0
            ? `COALESCE(SUM(CASE WHEN ${N_OBJ} > 0
          THEN ${witherSql("s.total_score")}
          ELSE s.total_score END), 0)`
            : "0"
        } ranked_wither
      FROM beatmaps b
      LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
      LEFT JOIN scores s ON s.id = u.best_lazer_score_id
      WHERE ${POOL} AND b.status IN ${STATUSES}`
    )
    .get() as Record<string, number | null> & { total_maps: number };
  const grades: Record<string, number> = {};
  for (const k of GRADE_KEYS) grades[k] = (row[`g_${k.toLowerCase()}`] as number) ?? 0;
  res.json({
    totalMaps: row.total_maps,
    clears: row.clears ?? 0,
    grades,
    fc: row.fc ?? 0,
    country: row.country ?? 0,
    globalTops: {
      top1: row.top1 ?? 0,
      top8: row.top8 ?? 0,
      top15: row.top15 ?? 0,
      top25: row.top25 ?? 0,
      top50: row.top50 ?? 0,
      top100: row.top100 ?? 0,
    },
    rankedClassic: row.ranked_classic ?? 0,
    rankedWither: row.ranked_wither ?? 0,
    // Last play OF THIS MODE. The overlay used to read the global activity
    // feed, which is not mode-tagged: a mania overlay announced osu! plays.
    lastPlay: (getDb()
      .prepare(
        `SELECT st.artist, st.title, b.version, s.rank, s.ended_at AS at
         FROM scores s
         JOIN beatmaps b ON b.id = s.beatmap_id
         JOIN beatmapsets st ON st.id = b.beatmapset_id
         WHERE s.ruleset = ${R} AND ${POOL} AND s.passed = 1
         ORDER BY s.ended_at DESC LIMIT 1`
      )
      .get() ?? null) as {
      artist: string;
      title: string;
      version: string;
      rank: string;
      at: string;
    } | null,
  });
});
