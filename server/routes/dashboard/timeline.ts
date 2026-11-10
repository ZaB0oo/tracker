import { Router } from "express";
import { getDb } from "../../db/db.js";
import { scoresVersion } from "../../logic/scoreSql.js";
import { dashboardScope } from "./scope.js";

export const timelineRouter = Router();

/**
 * GET /api/timeline, cumulative daily snapshot of the account: clears / FCs /
 * country #1s (split all/ranked/loved), ranked classic, and the grade spread
 * (highest grade achieved per map, close to, but not exactly, the live
 * "grade of the best score"). One point per active day, whole series shipped
 * at once so the time-machine slider is instant client-side. Cached by scores
 * version.
 */
// Keyed by ruleset AND pool, not by scores version alone: a single slot served
// the first requesting mode's series to every other tab (osu! history under a
// mania tab).
const timelineCache = new Map<string, { version: string; payload: unknown }>();

const TIERS = ["D", "C", "B", "A", "S", "SH", "X", "XH"];

timelineRouter.get("/timeline", (req, res) => {
  const { R, POOL, STATUSES } = dashboardScope(req);

  const db = getDb();
  const version = scoresVersion();
  // keyed by the canonical SQL strings (pool+keys fold into POOL): junk
  // values collapse into one entry instead of growing the cache
  const cacheKey = `${R}|${POOL}|${STATUSES}`;
  const cached = timelineCache.get(cacheKey);
  if (cached && cached.version === version) {
    timelineCache.delete(cacheKey); // LRU touch
    timelineCache.set(cacheKey, cached);
    return res.json(cached.payload);
  }

  // s.ruleset = R matters as much as the pool: a convert map carries BOTH the
  // osu! score and the mode's score, and counting the wrong one turned another
  // mode's history into osu!'s.
  const CATALOG = `FROM scores s JOIN beatmaps b ON b.id = s.beatmap_id
    WHERE ${POOL} AND s.ruleset = ${R} AND b.status IN ${STATUSES}`;
  const firstDates = (cond: string): string[] =>
    (
      db
        .prepare(
          `SELECT MIN(s.ended_at) AS at ${CATALOG} AND ${cond} GROUP BY s.beatmap_id ORDER BY at`
        )
        .all() as { at: string }[]
    ).map((r) => r.at);
  const clears = firstDates("s.passed = 1");
  const clearsRanked = firstDates("s.passed = 1 AND b.status IN (1, 2)");
  const clearsLoved = firstDates("s.passed = 1 AND b.status = 4");
  // ranked classic + grade spread + FC: one replay of successive bests. What
  // is counted is the state OF THE CURRENT BEST (classic) score, the same
  // definition as the dashboard, so an SS later beaten by a higher-scoring S
  // stops counting as SS from that moment on, and an FC beaten by a
  // higher-scoring non-FC stops counting as an FC. Both series can therefore
  // go DOWN, which is why they are transitions and not first-dates.
  const scoreRows = db
    .prepare(
      `SELECT s.beatmap_id AS bid, s.ended_at AS at, s.rank AS rank,
         s.fc_state AS fcState, b.status AS status,
         COALESCE(s.classic_total_score, s.total_score) AS v
       ${CATALOG} AND s.passed = 1 ORDER BY s.ended_at`
    )
    .all() as {
    bid: number; at: string; rank: string; fcState: number; status: number; v: number;
  }[];
  const tierOf = new Map(TIERS.map((t, i) => [t, i]));
  const best = new Map<number, number>();
  const mapTier = new Map<number, number>();
  const mapFc = new Set<number>();
  const gradeEvents: { at: string; to: number | null; from: number | null; status: number }[] = [];
  const fcEvents: { at: string; delta: number; status: number }[] = [];
  let rankedTotal = 0;
  const rankedPts: { at: string; total: number }[] = [];
  for (const r of scoreRows) {
    const prev = best.get(r.bid) ?? 0;
    if (r.v <= prev) continue;
    best.set(r.bid, r.v);
    rankedTotal += r.v - prev;
    rankedPts.push({ at: r.at, total: rankedTotal });
    const to = tierOf.get(r.rank) ?? null;
    const from = mapTier.get(r.bid) ?? null;
    if (to !== from) {
      gradeEvents.push({ at: r.at, to, from, status: r.status });
      if (to == null) mapTier.delete(r.bid);
      else mapTier.set(r.bid, to);
    }
    const fcNow = r.fcState <= 1;
    if (fcNow !== mapFc.has(r.bid)) {
      fcEvents.push({ at: r.at, delta: fcNow ? 1 : -1, status: r.status });
      if (fcNow) mapFc.add(r.bid);
      else mapFc.delete(r.bid);
    }
  }

  // country #1s: logged transitions + silent initial takes dated to my best
  const events = db
    .prepare(
      // e.ruleset: the events are mode-tagged, and reading them all showed the
      // osu! #1 history on every other mode's timeline
      `SELECT e.beatmap_id AS bid, e.event, COALESCE(e.score_at, e.at) AS at,
         b.status AS status
       FROM country_events e JOIN beatmaps b ON b.id = e.beatmap_id
       WHERE e.ruleset = ${R} AND ${POOL} AND b.status IN ${STATUSES}
       ORDER BY COALESCE(e.score_at, e.at)`
    )
    .all() as { bid: number; event: string; at: string; status: number }[];
  const byMap = new Map<number, typeof events>();
  for (const e of events) {
    const arr = byMap.get(e.bid) ?? [];
    arr.push(e);
    byMap.set(e.bid, arr);
  }
  const held = db
    .prepare(
      `SELECT u.beatmap_id AS bid, s.ended_at AS at, b.status AS status
       FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
       JOIN scores s ON s.id = u.best_lazer_score_id
       WHERE u.country_first = 1 AND ${POOL} AND b.status IN ${STATUSES}`
    )
    .all() as { bid: number; at: string; status: number }[];
  const deltas: { at: string; delta: number; status: number }[] = [];
  for (const r of held)
    if (!byMap.has(r.bid)) deltas.push({ at: r.at, delta: 1, status: r.status });
  for (const [, evs] of byMap) {
    if (evs[0].event === "lost")
      deltas.push({ at: evs[0].at, delta: 1, status: evs[0].status });
    for (const e of evs)
      deltas.push({ at: e.at, delta: e.event === "gained" ? 1 : -1, status: e.status });
  }
  deltas.sort((a, b) => a.at.localeCompare(b.at));

  // Global-top tiers over time: rank transitions from the events, initial
  // takes (recorded by the sweep without an event) dated at the best score
  // that earned them, the same approximation the snapshot uses.
  const gEvents = db
    .prepare(
      `SELECT e.beatmap_id AS bid, e.at, e.new_rank AS rank,
         e.old_rank AS old, b.status AS status
       FROM global_events e JOIN beatmaps b ON b.id = e.beatmap_id
       WHERE e.ruleset = ${R} AND ${POOL} AND b.status IN ${STATUSES}
       ORDER BY e.at`
    )
    .all() as {
    bid: number; at: string; rank: number | null; old: number | null;
    status: number;
  }[];
  const gSeen = new Set(gEvents.map((e) => e.bid));
  const gHeld = db
    .prepare(
      `SELECT u.beatmap_id AS bid, u.global_rank AS rank, s.ended_at AS at,
         b.status AS status
       FROM beatmap_user u
       JOIN beatmaps b ON b.id = u.beatmap_id AND u.ruleset = ${R}
       JOIN scores s ON s.id = u.best_lazer_score_id
       WHERE u.global_rank IS NOT NULL AND ${POOL} AND b.status IN ${STATUSES}`
    )
    .all() as { bid: number; rank: number; at: string; status: number }[];
  const topEvts: { at: string; old: number; nw: number; status: number }[] = [];
  {
    const lastRank = new Map<number, number>();
    const bestAt = new Map(gHeld.map((r) => [r.bid, r.at]));
    for (const r of gHeld)
      if (!gSeen.has(r.bid))
        topEvts.push({ at: r.at, old: 0, nw: r.rank, status: r.status });
    for (const e of gEvents) {
      let old = lastRank.get(e.bid) ?? 0;
      if (!lastRank.has(e.bid) && e.old != null && e.old > 0) {
        // rank recorded silently by the sweep before this map's first event:
        // date the initial take at the best score, like the event-less holds
        const at0 = bestAt.get(e.bid);
        topEvts.push({
          at: at0 && at0 < e.at ? at0 : e.at,
          old: 0,
          nw: e.old,
          status: e.status,
        });
        old = e.old;
      }
      const nw = e.rank ?? 0;
      topEvts.push({ at: e.at, old, nw, status: e.status });
      lastRank.set(e.bid, nw);
    }
    topEvts.sort((a, b) => a.at.localeCompare(b.at));
  }
  // mania 1M club: monotone first-1M dates (same rule as the dashboard gauge)
  const onemRanked =
    R === 3
      ? firstDates(
          `b.status IN (1, 2) AND s.passed = 1
             AND COALESCE(s.nomod_score, s.total_score) = 1000000`
        )
      : [];
  const onemLoved =
    R === 3
      ? firstDates(
          `b.status = 4 AND s.passed = 1
             AND COALESCE(s.nomod_score, s.total_score) = 1000000`
        )
      : [];

  // catalog growth: how many maps existed (were ranked/loved) at each date
  const hist = db
    .prepare(
      `SELECT date(st.ranked_date) d,
         COUNT(*) total,
         SUM(CASE WHEN b.status IN (1, 2) THEN 1 ELSE 0 END) r,
         SUM(CASE WHEN b.status = 4 THEN 1 ELSE 0 END) l
       FROM beatmaps b JOIN beatmapsets st ON st.id = b.beatmapset_id
       WHERE ${POOL} AND b.status IN ${STATUSES} AND st.ranked_date IS NOT NULL
       GROUP BY d ORDER BY d`
    )
    .all() as { d: string; total: number; r: number; l: number }[];

  // merge everything on the union of active days
  const dayOf = (iso: string) => iso.slice(0, 10);
  const days = [
    ...new Set([
      ...clears.map(dayOf),
      ...gradeEvents.map((e) => dayOf(e.at)),
      ...fcEvents.map((e) => dayOf(e.at)),
      ...rankedPts.map((p) => dayOf(p.at)),
      ...deltas.map((d) => dayOf(d.at)),
      ...topEvts.map((e) => dayOf(e.at)),
      ...onemRanked.map(dayOf),
      ...onemLoved.map(dayOf),
    ]),
  ].sort();

  const idx = { c: 0, cr: 0, cl: 0, g: 0, f: 0, r: 0, d: 0, h: 0, t: 0, o1: 0, o2: 0 };
  let ranked = 0;
  const catalog = { total: 0, ranked: 0, loved: 0 };
  const country = { all: 0, ranked: 0, loved: 0 };
  const fc = { all: 0, ranked: 0, loved: 0 };
  const grades = new Array(TIERS.length).fill(0) as number[];
  const gradesRanked = new Array(TIERS.length).fill(0) as number[];
  const gradesLoved = new Array(TIERS.length).fill(0) as number[];
  const TOP_TIERS = [1, 8, 15, 25, 50, 100];
  const topsRanked = new Array(TOP_TIERS.length).fill(0) as number[];
  const topsLoved = new Array(TOP_TIERS.length).fill(0) as number[];
  const advance = (arr: string[], key: "c" | "cr" | "cl" | "o1" | "o2", day: string) => {
    while (idx[key] < arr.length && dayOf(arr[idx[key]]) <= day) idx[key]++;
    return idx[key];
  };
  const points = days.map((day) => {
    const c = advance(clears, "c", day);
    const cr = advance(clearsRanked, "cr", day);
    const cl = advance(clearsLoved, "cl", day);
    while (idx.f < fcEvents.length && dayOf(fcEvents[idx.f].at) <= day) {
      const e = fcEvents[idx.f++];
      fc.all += e.delta;
      if (e.status === 4) fc.loved += e.delta;
      else fc.ranked += e.delta;
    }
    while (idx.g < gradeEvents.length && dayOf(gradeEvents[idx.g].at) <= day) {
      const e = gradeEvents[idx.g++];
      const st = e.status === 4 ? gradesLoved : gradesRanked;
      if (e.to != null) {
        grades[e.to]++;
        st[e.to]++;
      }
      if (e.from != null) {
        grades[e.from]--;
        st[e.from]--;
      }
    }
    while (idx.t < topEvts.length && dayOf(topEvts[idx.t].at) <= day) {
      const e = topEvts[idx.t++];
      const st = e.status === 4 ? topsLoved : topsRanked;
      for (let k = 0; k < TOP_TIERS.length; k++) {
        const T = TOP_TIERS[k];
        st[k] += (e.nw > 0 && e.nw <= T ? 1 : 0) - (e.old > 0 && e.old <= T ? 1 : 0);
      }
    }
    const o1 = advance(onemRanked, "o1", day);
    const o2 = advance(onemLoved, "o2", day);
    while (idx.r < rankedPts.length && dayOf(rankedPts[idx.r].at) <= day)
      ranked = rankedPts[idx.r++].total;
    while (idx.d < deltas.length && dayOf(deltas[idx.d].at) <= day) {
      const d = deltas[idx.d++];
      country.all += d.delta;
      if (d.status === 4) country.loved += d.delta;
      else country.ranked += d.delta;
    }
    while (idx.h < hist.length && hist[idx.h].d <= day) {
      catalog.total += hist[idx.h].total;
      catalog.ranked += hist[idx.h].r;
      catalog.loved += hist[idx.h].l;
      idx.h++;
    }
    return {
      day,
      total: catalog.total, totalRanked: catalog.ranked, totalLoved: catalog.loved,
      clears: c, clearsRanked: cr, clearsLoved: cl,
      fc: fc.all, fcRanked: fc.ranked, fcLoved: fc.loved,
      ranked,
      country: country.all, countryRanked: country.ranked, countryLoved: country.loved,
      grades: [...grades], // D,C,B,A,S,SH,X,XH
      gradesRanked: [...gradesRanked],
      gradesLoved: [...gradesLoved],
      topsRanked: [...topsRanked], // top 1, 8, 15, 25, 50, 100
      topsLoved: [...topsLoved],
      onemRanked: o1,
      onemLoved: o2,
    };
  });
  const payload = { tiers: TIERS, points };
  timelineCache.set(cacheKey, { version, payload });
  // each entry is ~1MB: cap like the snapshot cache
  while (timelineCache.size > 4)
    timelineCache.delete(timelineCache.keys().next().value!);
  res.json(payload);
});
