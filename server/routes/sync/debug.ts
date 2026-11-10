/** Diagnostics meant for curl, not used by the UI. */
import { Router } from "express";
import { config } from "../../config.js";
import { getDb } from "../../db/db.js";
import { getBeatmapsetById, getBestScores } from "../../osu/api.js";
import { fetchBeatmapsetFromWeb, keptDiffCount } from "../../sync/catalog.js";

export const debugRouter = Router();

// Diagnostic: local pp state vs the official "Best performance" list.
// Compares your official top 100 with the DB's best-pp per map and reports
// stale values, missing scores, and local maps that outrank the official list
// (e.g. a map that went loved: osu! stops counting it, the DB still would).
// Open http://localhost:3727/api/debug/pp-diff in a browser.
debugRouter.get("/debug/pp-diff", async (_req, res) => {
  try {
    const official = [
      ...(await getBestScores(config.osuUserId, 50, 0)),
      ...(await getBestScores(config.osuUserId, 50, 50)),
    ];
    const db = getDb();
    const ourBest = db
      .prepare(
        `SELECT s.beatmap_id AS bid, MAX(s.pp) AS pp, b.status AS status
         FROM scores s JOIN beatmaps b ON b.id = s.beatmap_id
         WHERE s.pp IS NOT NULL AND s.passed = 1
         GROUP BY s.beatmap_id ORDER BY pp DESC LIMIT 150`
      )
      .all() as { bid: number; pp: number; status: number }[];
    const oursByMap = new Map(ourBest.map((r) => [r.bid, r]));
    const officialByMap = new Map(
      official.map((s) => [s.beatmap_id, s.pp ?? 0])
    );
    const stale: unknown[] = [];
    const missing: unknown[] = [];
    for (const s of official) {
      const ours = oursByMap.get(s.beatmap_id);
      const opp = s.pp ?? 0;
      if (!ours)
        missing.push({ beatmap_id: s.beatmap_id, official_pp: opp });
      else if (Math.abs(ours.pp - opp) > 0.01)
        stale.push({
          beatmap_id: s.beatmap_id,
          official_pp: opp,
          local_pp: ours.pp,
          diff: Number((ours.pp - opp).toFixed(2)),
        });
    }
    const floor = Math.min(...official.map((s) => s.pp ?? 0));
    const extra = ourBest
      .filter((r) => !officialByMap.has(r.bid) && r.pp > floor)
      .map((r) => ({
        beatmap_id: r.bid,
        local_pp: r.pp,
        status: r.status,
        note:
          r.status === 4
            ? "LOVED: osu! does not count it, the metric should not either"
            : "above the official top-100 floor but absent from it",
      }));
    res.json({
      officialTop: official.length,
      officialFloorPp: floor,
      stale,
      missingLocally: missing,
      extraLocally: extra,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

// Diagnostic: which channel sees a set (API / web page / local DB)?
debugRouter.get("/debug/set/:id", async (req, res) => {
  const id = Number(req.params.id);
  // NaN would throw at bind time AFTER an await: Express 4 never sees async
  // throws and the request would hang forever with no response
  if (!Number.isInteger(id) || id <= 0)
    return res.status(400).json({ ok: false, error: "invalid set id" });
  const db = getDb();
  const local = db
    .prepare(
      `SELECT COUNT(*) c, GROUP_CONCAT(DISTINCT ruleset) modes
       FROM beatmaps WHERE beatmapset_id = ?`
    )
    .get(id) as { c: number; modes: string | null };
  const out: Record<string, unknown> = {
    db_diffs: local.c,
    db_modes: local.modes ?? "",
  };
  try {
    const api = await getBeatmapsetById(id);
    out.api = api
      ? { found: true, total_diffs: api.beatmaps?.length ?? 0, kept_diffs: keptDiffCount(api) }
      : { found: false };
  } catch (e) {
    out.api = { error: String(e) };
  }
  try {
    const web = await fetchBeatmapsetFromWeb(id);
    out.web = web
      ? { found: true, total_diffs: web.beatmaps?.length ?? 0, kept_diffs: keptDiffCount(web) }
      : { found: false };
  } catch (e) {
    out.web = { error: String(e) };
  }
  res.json(out);
});
