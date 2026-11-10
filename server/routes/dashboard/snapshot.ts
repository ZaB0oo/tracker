import { Router } from "express";
import { getDb } from "../../db/db.js";
import { maniaKeysSql } from "../../logic/rulesets.js";
import { N_BASIC, scoresVersion } from "../../logic/scoreSql.js";
import { CURVE_STEPS } from "../../logic/skillCurve.js";
import {
  type BestTransition,
  type CountryTransition,
  type GlobalTransition,
  replaySnapshot,
  type SnapMap,
} from "../../logic/snapshot.js";
import { dashboardScope } from "./scope.js";

export const snapshotRouter = Router();

/**
 * GET /api/snapshot?day=YYYY-MM-DD, per-dimension completion (star rating,
 * rank year, length, combo, AR/OD/CS/HP) at a past date, for the time-machine
 * slider. A per-map index (first clear / first FC / country transitions +
 * bucket attributes) is cached by scores version; each request is then a pure
 * in-memory aggregation (~10 ms over 150k maps).
 */
interface SnapIndex {
  version: string;
  maps: SnapMap[];
  /** country #1 transitions, aligned with maps[] */
  country: (CountryTransition[] | undefined)[];
  /** transitions of the BEST score, ALIGNED WITH maps[] (not keyed by id: the
   * snapshot walks all 150k maps per slider tick and hash lookups dominated
   * the cost): [day, gradeCode, fc_state, standardised, classic, rateBucket].
   * gradeCode: tier 0..5 = D, C, B, A, S (SH folded), SS (X/XH folded), as
   * written by the encoder below. The grade gauges follow leaderboard
   * semantics (grade OF the best), which is not monotone: an SS beaten later
   * by a higher non-SS play disappears. rateBucket is rate*10 clamped to
   * 5..20, exactly like the live histogram. */
  bests: (BestTransition[] | undefined)[];
  /** global leaderboard position transitions, aligned */
  global: (GlobalTransition[] | undefined)[];
  mapIds: number[];
  /** Date.now() at build time, for the sync-churn throttle */
  builtAt: number;
}

// One index per (ruleset, pool): it was built for std only and cached without
// the mode, so the time machine showed osu! history on every tab.
const snapCaches = new Map<string, SnapIndex>();

function buildSnapshotIndex(
  db: ReturnType<typeof getDb>,
  R: number,
  POOL: string,
  STATUSES: string
): SnapIndex {
  // converts: per-mode SR / max combo when they have been fetched, like the
  // other views, a convert's osu! star rating means nothing in mania
  const SR = R === 0 ? "b.star_rating" : "COALESCE(ca.star_rating, b.star_rating)";
  const COMBO = R === 0 ? "b.max_combo" : "COALESCE(ca.max_combo, b.max_combo)";
  // same as /stats: mania's "CS" column is its key count
  const CS = R === 3 ? maniaKeysSql() : "b.cs";
  const caJoin =
    R === 0
      ? ""
      : `LEFT JOIN convert_attrs ca ON ca.beatmap_id = b.id AND ca.ruleset = ${R} AND b.ruleset != ${R}`;
  // basic object count per map, as the classic-score formulas consume it:
  // std = circles+sliders+spinners, taiko/catch ~ the per-mode max combo
  const N_OBJ_SQL =
    "(COALESCE(b.count_circles,0) + COALESCE(b.count_sliders,0) + COALESCE(b.count_spinners,0))";
  const N_SQL =
    R === 0 || R === 3 ? N_OBJ_SQL : `COALESCE(${COMBO}, ${N_OBJ_SQL})`;
  const attrs = db
    .prepare(
      `SELECT b.id, ${SR} sr, ${N_SQL} n, b.total_length len, ${COMBO} combo,
         b.ar, b.od, ${CS} cs, b.hp, b.status status,
         strftime('%Y', st.ranked_date) year,
         date(st.ranked_date) ranked_day,
         MIN(CASE WHEN s.passed = 1 THEN s.ended_at END) clear,
         ${R === 3
           ? `MIN(CASE WHEN s.passed = 1
                AND COALESCE(s.nomod_score, s.total_score) = 1000000
                THEN s.ended_at END)`
           : "NULL"} onem
       FROM beatmaps b
       JOIN beatmapsets st ON st.id = b.beatmapset_id
       ${caJoin}
       LEFT JOIN scores s ON s.beatmap_id = b.id AND s.ruleset = ${R}
       WHERE ${POOL} AND b.status IN ${STATUSES}
       GROUP BY b.id`
    )
    .all() as {
    id: number; sr: number | null; n: number | null; len: number | null; combo: number | null;
    ar: number | null; od: number | null; cs: number | null; hp: number | null;
    year: string | null; ranked_day: string | null; status: number;
    clear: string | null; onem: string | null;
  }[];
  // taiko/catch: the classic formula wants the BASIC judgement count. The
  // per-map fallback (max combo) overshoots on catch (~+10%: large droplets);
  // use the best score's maximum_statistics when there is one, like the live
  // missing does (N_MODE in scoreSql.ts).
  const nBasic = new Map<number, number>();
  if (R === 1 || R === 2) {
    const rows = db
      .prepare(
        `SELECT u.beatmap_id bid, ${N_BASIC} nb
         FROM beatmap_user u JOIN scores s ON s.id = u.best_lazer_score_id
         WHERE u.ruleset = ${R}`
      )
      .all() as { bid: number; nb: number | null }[];
    for (const r of rows) if (r.nb != null) nBasic.set(r.bid, r.nb);
  }
  const cap = (v: number | null, c: number) =>
    v == null ? -1 : Math.min(Math.floor(v), c);
  const maps: SnapMap[] = [];
  const mapIds: number[] = [];
  for (const a of attrs) {
    mapIds.push(a.id);
    maps.push({
      clear: a.clear ? a.clear.slice(0, 10) : null,
      onem: a.onem ? a.onem.slice(0, 10) : null,
      rankedDay: a.ranked_day,
      loved: a.status === 4,
      sr: cap(a.sr, 10),
      q: a.sr == null ? -1 : Math.min(Math.floor(a.sr * 10), CURVE_STEPS),
      n: nBasic.get(a.id) ?? a.n ?? 0,
      year: a.year,
      len: a.len == null ? -1 : Math.min(Math.floor(a.len / 60), 10),
      combo: a.combo == null ? -1 : Math.min(Math.floor(a.combo / 250), 10),
      ar: cap(a.ar, 10), od: cap(a.od, 10), hp: cap(a.hp, 10),
      cs: cap(a.cs, R === 3 ? 18 : 10), // mania: key count, dual stage reaches 18
    });
  }

  // country #1 state transitions per map (same approximation as /timeline),
  // for THIS ruleset: unfiltered, they credited osu! #1s to every mode
  const events = db
    .prepare(
      `SELECT beatmap_id AS bid, event, COALESCE(score_at, at) AS at
       FROM country_events WHERE ruleset = ${R} ORDER BY COALESCE(score_at, at)`
    )
    .all() as { bid: number; event: string; at: string }[];
  // index of a beatmap id in maps[], the per-date loops then use plain
  // array slots instead of hashing 150k ids three times per request
  const slot = new Map<number, number>();
  for (let i = 0; i < mapIds.length; i++) slot.set(mapIds[i], i);
  const country: ([string, number][] | undefined)[] = new Array(mapIds.length);
  for (const e of events) {
    const i = slot.get(e.bid);
    if (i == null) continue;
    let arr = country[i];
    if (!arr) {
      arr = country[i] = [];
      if (e.event === "lost") arr.push([e.at.slice(0, 10), 1]); // silent gain first
    }
    arr.push([e.at.slice(0, 10), e.event === "gained" ? 1 : 0]);
  }
  const held = db
    .prepare(
      `SELECT u.beatmap_id AS bid, s.ended_at AS at
       FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
       JOIN scores s ON s.id = u.best_lazer_score_id
       WHERE u.country_first = 1 AND ${POOL}`
    )
    .all() as { bid: number; at: string }[];
  for (const r of held) {
    const i = slot.get(r.bid);
    if (i != null && !country[i]) country[i] = [[r.at.slice(0, 10), 1]];
  }

  // BEST-score transitions per map: replay the passed scores in order and
  // record each time the leaderboard best (highest total) changes
  const allScores = db
    .prepare(
      `SELECT s.beatmap_id AS bid, s.ended_at AS at,
              COALESCE(s.classic_total_score, s.total_score) AS total,
              s.total_score AS std,
              s.rank, s.fc_state AS fcState, s.rate
       FROM scores s WHERE s.ruleset = ${R} AND s.passed = 1
       ORDER BY s.ended_at`
    )
    .all() as {
    bid: number; at: string; total: number; std: number; rank: string;
    fcState: number; rate: number;
  }[];
  const bests: ([string, number, number, number, number, number][] | undefined)[] =
    new Array(mapIds.length);
  const bestTotal = new Map<number, number>();
  for (const sc of allScores) {
    const i = slot.get(sc.bid);
    if (i == null) continue; // score on a map outside this pool/scope
    if ((bestTotal.get(sc.bid) ?? -1) >= sc.total) continue;
    bestTotal.set(sc.bid, sc.total);
    // grade as a code (5 = SS, 4 = S+, 3 = A, 2 = B, 1 = C, 0 = D): string
    // compares per map per slider tick added up
    const g =
      sc.rank === "X" || sc.rank === "XH"
        ? 5
        : sc.rank === "S" || sc.rank === "SH"
          ? 4
          : sc.rank === "A"
            ? 3
            : sc.rank === "B"
              ? 2
              : sc.rank === "C"
                ? 1
                : 0;
    // same bucket as the live histogram: CAST(rate * 10 AS INTEGER) truncates,
    // clamped to lazer's 0.5x-2.0x range
    const rb = Math.min(Math.max(Math.floor((sc.rate ?? 1) * 10), 5), 20);
    (bests[i] ??= []).push([sc.at.slice(0, 10), g, sc.fcState, sc.std, sc.total, rb]);
  }

  // Global leaderboard position over time. The initial sweep records NO event
  // (it would flood the history), so a position with no event is dated at the
  // best score that earned it, the same approximation the country #1s use.
  const gEvents = db
    .prepare(
      `SELECT beatmap_id AS bid, at, new_rank AS rank, old_rank AS old
       FROM global_events WHERE ruleset = ${R} ORDER BY at`
    )
    .all() as {
    bid: number; at: string; rank: number | null; old: number | null;
  }[];
  const heldGlobal = db
    .prepare(
      `SELECT u.beatmap_id AS bid, u.global_rank AS rank, s.ended_at AS at
       FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
       JOIN scores s ON s.id = u.best_lazer_score_id
       WHERE u.global_rank IS NOT NULL AND ${POOL}`
    )
    .all() as { bid: number; rank: number; at: string }[];
  const heldAt = new Map(heldGlobal.map((r) => [r.bid, r.at.slice(0, 10)]));
  const global: ([string, number][] | undefined)[] = new Array(mapIds.length);
  for (const e of gEvents) {
    const i = slot.get(e.bid);
    if (i == null) continue;
    const arr = (global[i] ??= []);
    if (arr.length === 0 && e.old != null && e.old > 0) {
      // rank recorded silently by the sweep before this map's first event:
      // date the initial take at the best score, like the event-less holds
      const d1 = e.at.slice(0, 10);
      const d0 = heldAt.get(e.bid);
      arr.push([d0 && d0 < d1 ? d0 : d1, e.old]);
    }
    arr.push([e.at.slice(0, 10), e.rank ?? 0]);
  }
  for (const r of heldGlobal) {
    const i = slot.get(r.bid);
    if (i != null && !global[i]) global[i] = [[r.at.slice(0, 10), r.rank]];
  }

  return {
    version: scoresVersion(),
    maps,
    country,
    bests,
    global,
    mapIds,
    builtAt: Date.now(),
  };
}

snapshotRouter.get("/snapshot", (req, res) => {
  const { R, POOL, STATUSES } = dashboardScope(req);

  const day = String(req.query.day ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
    return res.status(400).json({ ok: false, error: "day=YYYY-MM-DD required" });
  const db = getDb();
  // canonical SQL strings as key: junk values collapse into one entry
  const snapKey = `${R}|${POOL}|${STATUSES}`;
  let snapCache = snapCaches.get(snapKey);
  if (snapCache) {
    // refresh recency (Map keeps insertion order)
    snapCaches.delete(snapKey);
    snapCaches.set(snapKey, snapCache);
  }
  // During a sync every saved batch bumps the version, and rebuilding the
  // index takes seconds (synchronous sqlite: everything freezes). Serve the
  // slightly stale index and rebuild at most every 15s until things settle.
  if (
    !snapCache ||
    (snapCache.version !== scoresVersion() &&
      Date.now() - snapCache.builtAt > 15_000)
  ) {
    snapCache = buildSnapshotIndex(db, R, POOL, STATUSES);
    snapCaches.set(snapKey, snapCache);
  }
  // each entry holds ~180k map objects (tens of MB): LRU-cap instead of
  // keeping one entry per (ruleset, pool, keys, scope) combination forever
  while (snapCaches.size > 2)
    snapCaches.delete(snapCaches.keys().next().value!);

  res.json(replaySnapshot(R, snapCache, day));
});
