/** One map: its attributes and every score the user set on it. */
import { Router } from "express";
import { getDb } from "../../db/db.js";
import { maniaKeysSql, parseRulesetParam } from "../../logic/rulesets.js";
import { srMods, srModsKey } from "../../logic/score.js";
import { queueLocalPp } from "../../osu/ppFill.js";
import { queueModdedSr } from "../metrics.js";

export const mapDetailRouter = Router();

// Detailed view of a map: metadata + ALL my scores + country events.
mapDetailRouter.get("/map/:id", (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0)
    return res.status(400).json({ error: "invalid map id" });
  const db = getDb();
  const R = parseRulesetParam(req.query.ruleset);
  // convert-aware SR/combo, like the row the user clicked in /table
  const map = db
    .prepare(
      `SELECT b.id, b.beatmapset_id, b.version, b.status, b.total_length, b.bpm,
         ${R === 3 ? maniaKeysSql() : "b.cs"} AS cs,
         b.ar, b.od, b.hp,
         COALESCE(ca.star_rating, b.star_rating) AS star_rating,
         COALESCE(ca.max_combo, b.max_combo) AS max_combo,
         b.count_circles, b.count_sliders, b.count_spinners,
         st.artist, st.title, st.creator, st.ranked_date,
         st.download_disabled AS dmca
       FROM beatmaps b JOIN beatmapsets st ON st.id = b.beatmapset_id
       LEFT JOIN convert_attrs ca ON ca.beatmap_id = b.id AND ca.ruleset = ${R} AND b.ruleset != ${R}
       WHERE b.id = ?`
    )
    .get(id);
  if (!map) return res.status(404).json({ error: "unknown map" });
  const scores = db
    .prepare(
      `SELECT id, ended_at, rank, accuracy, max_combo, total_score,
         classic_total_score, pp, pp_local, mods, fc_state, passed, rate,
         mod_multiplier, statistics, maximum_statistics
       FROM scores WHERE beatmap_id = ? AND ruleset = ? ORDER BY ended_at DESC`
    )
    .all(id, parseRulesetParam(req.query.ruleset)) as (Record<string, unknown> & {
    mods: string;
  })[];
  // rating of the mods played, for the score card (cache misses fill in the
  // background and show on the next open), same idiom as the metric preview
  const cachedSr = db.prepare(
    "SELECT star_rating FROM modded_sr WHERE beatmap_id = ? AND ruleset = ? AND mods = ?"
  );
  for (const s of scores) {
    const played = srMods(s.mods);
    let sr: number | null = null;
    if (played.length > 0) {
      const key = srModsKey(played);
      const hit = cachedSr.get(id, R, key) as
        | { star_rating: number | null }
        | undefined;
      if (hit) sr = hit.star_rating;
      else queueModdedSr(id, played, key, R);
    }
    s.sr_mods = sr;
    // pp the API left empty and the backfill has not reached yet: compute
    // this one now, the modal is being looked at, ranked/approved maps
    // only, the game grants no pp elsewhere (loved included)
    const st = (map as { status: number }).status;
    if (s.pp == null && s.pp_local == null && s.passed && (st === 1 || st === 2))
      queueLocalPp({
        id: s.id as number, mapId: id, ruleset: R, mods: s.mods,
        statistics: s.statistics as string, accuracy: s.accuracy as number,
        maxCombo: s.max_combo as number,
      });
  }
  const user =
    db
      .prepare(
        `SELECT played, best_fc, country_first, country_checked_at, fetched_at,
           global_rank, best_lazer_score_id
         FROM beatmap_user WHERE beatmap_id = ? AND ruleset = ?`
      )
      .get(id, parseRulesetParam(req.query.ruleset)) ?? null;
  const countryEvents = db
    .prepare(
      `SELECT event, at, score_at, by_username
       FROM country_events WHERE beatmap_id = ? AND ruleset = ? ORDER BY at DESC`
    )
    .all(id, parseRulesetParam(req.query.ruleset));
  res.json({ map, scores, user, countryEvents });
});
