import { Router } from "express";
import { getDb } from "../../db/db.js";
import { readCache } from "../readCache.js";
import { viewScope, type ViewScope } from "../scope.js";

export const dailyRouter = Router();

// the two scans over every score, kept until the next score (the heatmap
// refetches every minute); the streaks below follow today, so they stay live
const cached = readCache<{ rows: { d: string; c: number }[]; playedDays: string[] }>({ max: 16 });

/**
 * GET /api/daily?year=YYYY, clears per day (first qualifying score of each
 * map) for the heatmap, plus all-time streak stats. Cheap: one GROUP BY.
 */
dailyRouter.get("/daily", (req, res) => {
  const scope = viewScope(req);
  const { rows, playedDays } = cached(scope.key, () => scans(scope));
  const daySet = new Set(playedDays);
  const DAY = 86_400_000;
  let longest = 0;
  let run = 0;
  let prev: number | null = null;
  for (const d of playedDays) {
    const t = Date.parse(d);
    run = prev != null && t - prev === DAY ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = t;
  }
  // current streak: counts back from today (or yesterday, still extendable)
  let current = 0;
  let cursor = new Date().toISOString().slice(0, 10);
  if (!daySet.has(cursor))
    cursor = new Date(Date.now() - DAY).toISOString().slice(0, 10);
  while (daySet.has(cursor)) {
    current++;
    cursor = new Date(Date.parse(cursor) - DAY).toISOString().slice(0, 10);
  }
  const best = rows.reduce(
    (acc, r) => (r.c > acc.c ? r : acc),
    { d: "", c: 0 }
  );

  const now = new Date().getUTCFullYear();
  const year = Number(req.query.year) || now;
  // the current year stays reachable before its first clear (a new year)
  const last = rows.length ? Number(rows[rows.length - 1].d.slice(0, 4)) : now;
  const years = { min: rows.length ? Number(rows[0].d.slice(0, 4)) : now, max: Math.max(last, now) };
  res.json({
    year,
    years,
    days: rows.filter((r) => r.d.startsWith(String(year))),
    streak: { current, longest, best },
  });
});

function scans({ R, POOL, STATUSES }: ViewScope) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT date(m.at) d, COUNT(*) c FROM (
         SELECT MIN(s.ended_at) AS at FROM scores s
         JOIN beatmaps b ON b.id = s.beatmap_id
         WHERE ${POOL} AND b.status IN ${STATUSES} AND s.passed = 1
           AND s.ruleset = ${R}
         GROUP BY s.beatmap_id
       ) m GROUP BY d ORDER BY d`
    )
    .all() as { d: string; c: number }[];

  // The heatmap counts NEW clears, but the streak is about ACTIVITY: any
  // passed score keeps it alive, replaying an already-cleared map included,
  // breaking a streak on a farming day reads as a bug to any player.
  const playedDays = (
    db
      .prepare(
        `SELECT DISTINCT date(s.ended_at) d FROM scores s
         JOIN beatmaps b ON b.id = s.beatmap_id
         WHERE ${POOL} AND b.status IN ${STATUSES} AND s.passed = 1
           AND s.ruleset = ${R}
         ORDER BY d`
      )
      .all() as { d: string }[]
  ).map((r) => r.d);
  return { rows, playedDays };
}
