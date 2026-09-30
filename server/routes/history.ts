import { Router } from "express";
import { getDb } from "../db/db.js";
import { keysWhere, parseRulesetParam, poolWhere, statusIn } from "../logic/rulesets.js";
import { PP_SQL } from "../logic/scoreSql.js";
import { fillSrMods } from "./metrics.js";

/** pool + mania keys + status scope, shared by the day/history queries */
function clearsScope(
  R: number,
  q: Record<string, string | undefined>
): { POOL: string; STATUSES: string } {
  const keys = keysWhere(R, q.keys);
  const pool = poolWhere(R, q.pool);
  return {
    POOL: keys ? `${pool} AND ${keys}` : pool,
    STATUSES:
      statusIn(String(q.scope ?? "")),
  };
}

export const historyRouter = Router();

function paging(q: Record<string, string | undefined>): {
  limit: number;
  offset: number;
} {
  return {
    // clamped both ends: limit=-1 means "unlimited" in SQLite
    limit: Math.min(Math.max(Number(q.limit) || 100, 1), 500),
    offset: Math.max(Number(q.offset) || 0, 0),
  };
}

const CLEARS_SELECT = `SELECT s.id, s.ended_at, s.rank, s.accuracy, s.total_score,
    s.classic_total_score, s.mods, s.rate, s.fc_state, ${PP_SQL} AS pp,
    s.beatmap_id, b.version, b.star_rating, st.artist, st.title,
    CASE WHEN u.best_lazer_score_id = s.id THEN 1 ELSE 0 END AS best
   FROM scores s
   JOIN beatmaps b ON b.id = s.beatmap_id
   JOIN beatmapsets st ON st.id = b.beatmapset_id
   LEFT JOIN beatmap_user u ON u.beatmap_id = s.beatmap_id AND u.ruleset = s.ruleset`;

/**
 * GET /api/clears, history of ALL my scores (not just the bests),
 * newest to oldest.
 */
historyRouter.get("/clears", (req, res) => {
  const db = getDb();
  const q = req.query as Record<string, string | undefined>;
  const R = parseRulesetParam(q.ruleset);
  const { POOL, STATUSES } = clearsScope(R, q);
  const { limit, offset } = paging(q);
  const day = q.day && /^\d{4}-\d{2}-\d{2}$/.test(q.day) ? q.day : null;

  if (day) {
    const rows = db
      .prepare(
        `${CLEARS_SELECT}
         WHERE ${POOL} AND b.status IN ${STATUSES} AND s.ruleset = ${R}
           AND s.passed = 1
           AND date(s.ended_at) = @day AND s.id = (
           SELECT s2.id FROM scores s2
           WHERE s2.beatmap_id = s.beatmap_id AND s2.ruleset = ${R}
             AND s2.passed = 1 AND date(s2.ended_at) = @day
           ORDER BY COALESCE(s2.classic_total_score, s2.total_score) DESC, s2.id
           LIMIT 1)
         ORDER BY s.ended_at`
      )
      .all({ day }) as ({ beatmap_id: number; mods: string } & Record<string, unknown>)[];
    const withSr = fillSrMods(rows, R, (r) => r.beatmap_id);
    const total = (
      db
        .prepare(
          `SELECT COUNT(DISTINCT s.beatmap_id) c FROM scores s
           JOIN beatmaps b ON b.id = s.beatmap_id
           WHERE ${POOL} AND b.status IN ${STATUSES} AND s.ruleset = ${R}
             AND s.passed = 1 AND date(s.ended_at) = ?`
        )
        .get(day) as { c: number }
    ).c;
    return res.json({ rows: withSr, total });
  }

  const rows = db
    .prepare(
      `${CLEARS_SELECT}
       WHERE ${POOL} AND b.status IN ${STATUSES} AND s.ruleset = ${R}
         AND s.passed = 1
       ORDER BY s.ended_at DESC, s.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(limit, offset);
  const total = (
    db
      .prepare(
        `SELECT COUNT(*) c FROM scores s
         JOIN beatmaps b ON b.id = s.beatmap_id
         WHERE ${POOL} AND b.status IN ${STATUSES} AND s.ruleset = ${R}
           AND s.passed = 1`
      )
      .get() as { c: number }
  ).c;
  res.json({ rows, total });
});

/** the "gained" events recorded after loss `e` on the same map (ids are
 * insertion order): each loss pairs with its own regain, so a map lost and
 * retaken twice shows two resnipes, and a loss without one is still open */
const LATER_GAIN = `FROM country_events g
  WHERE g.beatmap_id = e.beatmap_id AND g.ruleset = e.ruleset
    AND g.event = 'gained' AND g.id > e.id`;

/**
 * GET /api/country-history, history of country #1s gained/lost.
 * Params: event (optional), offset, limit. event: gained | lost |
 * resniped (losses taken back) | notresniped (losses not taken back yet).
 * resniped + notresniped = lost, by construction (LATER_GAIN either way).
 */
const COUNTRY_EVENT_WHERE: Record<string, string> = {
  gained: " AND e.event = 'gained'",
  lost: " AND e.event = 'lost'",
  resniped: ` AND e.event = 'lost' AND EXISTS (SELECT 1 ${LATER_GAIN})`,
  notresniped: ` AND e.event = 'lost' AND NOT EXISTS (SELECT 1 ${LATER_GAIN})`,
};

historyRouter.get("/country-history", (req, res) => {
  const db = getDb();
  const q = req.query as Record<string, string | undefined>;
  const R = parseRulesetParam(q.ruleset);
  // hasOwn: an unknown value (or "constructor") falls back to every event
  const evWhere =
    q.event && Object.hasOwn(COUNTRY_EVENT_WHERE, q.event) ? COUNTRY_EVENT_WHERE[q.event] : "";
  const where = `WHERE e.ruleset = ${R}${evWhere}`;
  const { limit, offset } = paging(q);

  const rows = db
    .prepare(
      `SELECT e.id, e.event, e.at, e.score_at, e.by_user_id, e.by_username,
        e.beatmap_id, b.version, b.star_rating, st.artist, st.title,
        -- a loss taken back later, dated by the score that retook the #1
        CASE WHEN e.event = 'lost' THEN (
          SELECT COALESCE(g.score_at, g.at) ${LATER_GAIN}
          ORDER BY g.id LIMIT 1) END AS resniped_at
       FROM country_events e
       JOIN beatmaps b ON b.id = e.beatmap_id
       JOIN beatmapsets st ON st.id = b.beatmapset_id
       ${where}
       ORDER BY e.at DESC, e.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(limit, offset);
  const total = (
    db.prepare(`SELECT COUNT(*) c FROM country_events e ${where}`).get() as {
      c: number;
    }
  ).c;
  res.json({ rows, total });
});

/**
 * GET /api/global-history, global tops tier transitions (top 1/8/15/25/50/100).
 * Params: event=gained|lost (optional), offset, limit.
 * gained = entered a better tier (new rank smaller, or was outside before).
 */
historyRouter.get("/global-history", (req, res) => {
  const db = getDb();
  const q = req.query as Record<string, string | undefined>;
  const R = parseRulesetParam(q.ruleset);
  const GAINED = "(e.new_rank IS NOT NULL AND (e.old_rank IS NULL OR e.new_rank < e.old_rank))";
  const where =
    `WHERE e.ruleset = ${R}` +
    (q.event === "gained" ? ` AND ${GAINED}` : q.event === "lost" ? ` AND NOT ${GAINED}` : "");
  const { limit, offset } = paging(q);

  const rows = db
    .prepare(
      `SELECT e.id, e.at, e.old_rank, e.new_rank,
        e.beatmap_id, b.version, b.star_rating, st.artist, st.title
       FROM global_events e
       JOIN beatmaps b ON b.id = e.beatmap_id
       JOIN beatmapsets st ON st.id = b.beatmapset_id
       ${where}
       ORDER BY e.at DESC, e.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(limit, offset);
  const total = (
    db.prepare(`SELECT COUNT(*) c FROM global_events e ${where}`).get() as {
      c: number;
    }
  ).c;
  res.json({ rows, total });
});
