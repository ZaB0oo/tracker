import { Router } from "express";
import { getDb } from "../../db/db.js";
import { computeSkillCurve, ensureMissingFresh, scoresVersion } from "../../logic/scoreSql.js";
import { CURVE_STEPS } from "../../logic/skillCurve.js";
import { dashboardScope } from "./scope.js";

export const scoreCurveRouter = Router();

// /skill-curve answers ~10 req/min (60 s refetch + every scope change): cached
// like the other dashboard payloads.
const curveCache = new Map<string, { version: string; payload: unknown }>();

/**
 * GET /api/skill-curve, the score curve per 0.1★ band: median of the bests,
 * number of bests backing it, maps in the band and its realistic missing.
 */
scoreCurveRouter.get("/skill-curve", (req, res) => {
  ensureMissingFresh();
  const db = getDb();
  const { R, POOL, STATUSES } = dashboardScope(req);
  const version = scoresVersion();
  const curveKey = `${R}|${POOL}|${STATUSES}`;
  const curveHit = curveCache.get(curveKey);
  if (curveHit && curveHit.version === version) {
    curveCache.delete(curveKey); // LRU touch
    curveCache.set(curveKey, curveHit);
    return res.json(curveHit.payload);
  }
  // converts have their own star rating
  const SR = R === 0 ? "b.star_rating" : "COALESCE(ca.star_rating, b.star_rating)";
  const caJoin =
    R === 0
      ? ""
      : `LEFT JOIN convert_attrs ca ON ca.beatmap_id = b.id AND ca.ruleset = ${R} AND b.ruleset != ${R}`;
  // per-band aggregates. The curve follows the very same view as the sums:
  // pool, keys, scope.
  const aggs = db
    .prepare(
      `SELECT MIN(CAST(${SR} * 10 AS INTEGER), ${CURVE_STEPS}) AS q,
        COUNT(*) total,
        SUM(COALESCE(u.played, 0)) played,
        SUM(u.missing_classic) missing_classic,
        SUM(u.missing_wither) missing_wither
       FROM beatmaps b
       LEFT JOIN beatmap_user u ON u.beatmap_id = b.id AND u.ruleset = ${R}
       ${caJoin}
       WHERE ${POOL} AND b.status IN ${STATUSES} AND ${SR} IS NOT NULL
       GROUP BY q ORDER BY q`
    )
    .all() as {
    q: number;
    total: number;
    played: number | null;
    missing_classic: number | null;
    missing_wither: number | null;
  }[];
  const byQ = new Map(aggs.map((a) => [a.q, a]));
  const payload = {
    buckets: computeSkillCurve(R, STATUSES, POOL)
      .buckets.filter((b) => (byQ.get(b.q)?.total ?? 0) > 0)
      .map((b) => {
        const a = byQ.get(b.q)!;
        return {
          q: b.q,
          predicted: b.value,
          raw: b.raw,
          samples: b.samples,
          inherited: b.samples < 5, // not enough bests => carried-over value
          total: a.total,
          played: a.played ?? 0,
          missingClassic: a.missing_classic ?? 0,
          missingWither: a.missing_wither ?? 0,
        };
      }),
  };
  curveCache.set(curveKey, { version, payload });
  while (curveCache.size > 16)
    curveCache.delete(curveCache.keys().next().value!);
  res.json(payload);
});
