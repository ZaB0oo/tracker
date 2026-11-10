/** Manual import of a map, a set or a score from a pasted link or id. */
import { Router } from "express";
import { config } from "../../config.js";
import { getDb } from "../../db/db.js";
import { saveScores } from "../../logic/repo.js";
import { getBeatmapsByIds, getScoreById } from "../../osu/api.js";
import type { SoloScore } from "../../osu/types.js";
import { refetchSetScores } from "../../sync/backfill.js";
import { importSetById } from "../../sync/catalogTasks.js";

export const importsRouter = Router();

// Manual import of a beatmapset by id (tries the API then the web page),
// Universal import: beatmapset id, beatmap id, score id, or any osu.ppy.sh
// URL (beatmapsets/X#mode/Y, /b/Y, /beatmaps/Y, /scores/Z). Resolves down to
// the beatmapset, imports it (works for DMCA'd sets), backfills right after.
importsRouter.post("/sync/import-any", async (req, res) => {
  if (!config.hasCredentials)
    return res.status(400).json({ ok: false, error: "osu! API credentials are not set" });
  const input = String((req.body as { input?: string } | undefined)?.input ?? "").trim();
  if (!input) return res.status(400).json({ ok: false, error: "empty input" });

  type Resolved = { setId: number; kind: string; score?: SoloScore };
  /** resolves whatever was pasted into a beatmapset id (+ how it was read) */
  const resolve = async (): Promise<Resolved | string> => {
    let m = /beatmapsets\/(\d+)/.exec(input);
    if (m) return { setId: Number(m[1]), kind: "beatmapset URL" };
    m = /(?:\/b\/|beatmaps\/)(\d+)/.exec(input);
    if (m) {
      const [bm] = await getBeatmapsByIds([Number(m[1])], "high");
      return bm
        ? { setId: bm.beatmapset_id, kind: "beatmap URL" }
        : `beatmap ${m[1]} not found`;
    }
    m = /scores\/(?:[a-z]+\/)?(\d+)/.exec(input);
    if (m) {
      const sc = await getScoreById(Number(m[1]));
      if (!sc?.beatmap_id) return `score ${m[1]} not found`;
      const [bm] = await getBeatmapsByIds([sc.beatmap_id], "high");
      return bm
        ? { setId: bm.beatmapset_id, kind: "score URL", score: sc }
        : `beatmap ${sc.beatmap_id} of score ${m[1]} not found`;
    }
    if (!/^\d+$/.test(input)) return "unrecognized input (expected an id or an osu.ppy.sh URL)";
    const n = Number(input);
    // bare number: lazer score ids live in the billions, map/set ids far below
    if (n >= 1e9) {
      const sc = await getScoreById(n);
      if (sc?.beatmap_id) {
        const [bm] = await getBeatmapsByIds([sc.beatmap_id], "high");
        if (bm) return { setId: bm.beatmapset_id, kind: "score id", score: sc };
      }
      return `score ${n} not found`;
    }
    // try it as a beatmap id first (what people copy most), then as a set id
    const [bm] = await getBeatmapsByIds([n], "high");
    if (bm) return { setId: bm.beatmapset_id, kind: "beatmap id" };
    return { setId: n, kind: "beatmapset id" };
  };

  try {
    const r = await resolve();
    if (typeof r === "string") return res.status(404).json({ ok: false, error: r });
    const result = await importSetById(r.setId, { backfillInBackground: true });
    // Plays made while the app was off are gone from the 24 h recent window:
    // re-fetch my scores on the set's known diffs (best per mod combo, all
    // the API exposes). Background, progress in the sync bar.
    void refetchSetScores(r.setId).catch((e) =>
      console.error(`[sync] re-fetch set ${r.setId}:`, e)
    );
    // A pasted score id was fetched WHOLE: store that exact score directly,
    // even an old play the per-map endpoint no longer exposes.
    let scoreSaved = false;
    if (r.score && r.score.user_id === config.osuUserId && r.score.passed) {
      const st = (
        getDb()
          .prepare("SELECT status FROM beatmaps WHERE id = ?")
          .get(r.score.beatmap_id) as { status: number } | undefined
      )?.status;
      // same rule as polling: no phantom scores on non-ranked/loved maps
      if (st === 1 || st === 2 || st === 4) {
        saveScores(r.score.beatmap_id, [r.score], {
          markFetched: false,
          ruleset: r.score.ruleset_id,
        });
        scoreSaved = true;
      }
    }
    const rows = getDb()
      .prepare(
        `SELECT CASE WHEN status IN (1, 2) THEN 'ranked'
                     WHEN status = 4 THEN 'loved'
                     ELSE 'other' END AS s, COUNT(*) c
         FROM beatmaps WHERE beatmapset_id = ? GROUP BY s`
      )
      .all(r.setId) as { s: string; c: number }[];
    const statuses = Object.fromEntries(rows.map((x) => [x.s, x.c]));
    res.json({ ok: true, kind: r.kind, setId: r.setId, scoreSaved, ...result, statuses });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

// scores backfilled right after. Ex: curl -X POST .../api/sync/import-set/2135112
importsRouter.post("/sync/import-set/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0)
    return res.status(400).json({ ok: false, error: "invalid set id" });
  try {
    const result = await importSetById(id);
    // status verification: how many of the set's diffs actually count
    // (ranked/approved/loved), a graveyard set is stored but never enters
    // any pool, the UI can tell the user right away
    const rows = getDb()
      .prepare(
        `SELECT CASE WHEN status IN (1, 2) THEN 'ranked'
                     WHEN status = 4 THEN 'loved'
                     ELSE 'other' END AS s, COUNT(*) c
         FROM beatmaps WHERE beatmapset_id = ? GROUP BY s`
      )
      .all(id) as { s: string; c: number }[];
    const statuses = Object.fromEntries(rows.map((r) => [r.s, r.c]));
    res.json({ ok: true, ...result, statuses });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});
