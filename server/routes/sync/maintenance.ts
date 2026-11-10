/** The maintenance actions of the settings: re-checks, re-imports, catalog repairs. */
import { Router } from "express";
import { config } from "../../config.js";
import { getDb, setState } from "../../db/db.js";
import { getActiveRulesets, getStartedRulesets, sqlIn } from "../../db/trackedRulesets.js";
import { isLoopback } from "../../guards.js";
import { packSeedCounts, rulesetDef } from "../../logic/rulesets.js";
import { getBestScores } from "../../osu/api.js";
import { isUserConnected } from "../../osu/auth.js";
import { recomputeAllBests, resumeBackfill } from "../../sync/backfill.js";
import {
  ensureCatalogComplete,
  runCatalogRepair,
  runDumpVerify,
  verifyYearAndBackfill,
} from "../../sync/catalogTasks.js";
import { runCountrySweep } from "../../sync/checks/country.js";
import { runGlobalSweep } from "../../sync/checks/global.js";

export const maintenanceRouter = Router();

// Manual full re-check of ALL global positions (any depth, not just the
// top-100 rotation): every played map goes back into the sweep queue
// (~25 h for ~90k maps, resumable). Also (re)enables the tracking.
maintenanceRouter.post("/sync/global-recheck-all", (req, res) => {
  // ?ruleset=N: only that mode (the UI scopes it to the viewed tab)
  const r = req.query.ruleset != null ? Number(req.query.ruleset) : null;
  const scope =
    r != null && [0, 1, 2, 3].includes(r) ? [r] : getActiveRulesets();
  const n = getDb()
    .prepare(
      `UPDATE beatmap_user SET global_checked_at = NULL
       WHERE ruleset IN (${scope.join(",")}) AND played = 1`
    )
    .run().changes;
  setState("global_tracking", "1");
  void runGlobalSweep(true).catch((e) => console.error("[sync] global sweep:", e));
  res.json({ ok: true, requeued: Number(n) });
});

// Targeted pp refresh: re-fetches the scores of the top ~250 maps by LOCAL
// best pp, plus your OFFICIAL top 100 (users/{id}/scores/best), after a pp
// rework the ordering changes, and a map absent from the local top can surge
// into the official one.
maintenanceRouter.post("/sync/refresh-top-pp", async (req, res) => {
  const db = getDb();
  const upd = db.prepare(
    "UPDATE beatmap_user SET fetched_at = NULL WHERE beatmap_id = ? AND ruleset = ?"
  );
  let n = 0;
  let fromOfficial = 0;
  const rq = req.query.ruleset != null ? Number(req.query.ruleset) : null;
  const scope =
    rq != null && [0, 1, 2, 3].includes(rq) ? [rq] : getStartedRulesets();
  // one pass per mode in scope: local top-250 by pp, plus the OFFICIAL top
  // 100 of that mode (after a pp rework a map absent from the local top can
  // surge into the official one)
  for (const R of scope) {
    const ids = new Set<number>(
      (
        db
          .prepare(
            `SELECT s.beatmap_id AS bid FROM scores s
             WHERE s.pp IS NOT NULL AND s.passed = 1 AND s.ruleset = ${R}
             GROUP BY s.beatmap_id
             ORDER BY MAX(s.pp) DESC LIMIT 250`
          )
          .all() as { bid: number }[]
      ).map((r) => r.bid)
    );
    // offline / API failure / slow token acquisition → local list only
    try {
      const modeName = rulesetDef(R).apiName;
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("official top: timeout")), 20_000)
      );
      const official = await Promise.race([
        (async () => [
          ...(await getBestScores(config.osuUserId, 50, 0, modeName)),
          ...(await getBestScores(config.osuUserId, 50, 50, modeName)),
        ])(),
        timeout,
      ]);
      for (const s of official)
        if (!ids.has(s.beatmap_id)) {
          ids.add(s.beatmap_id);
          fromOfficial++;
        }
    } catch {
      // keep going with the local top only
    }
    // post-await DB writes: an async throw here would hang the request
    // (Express 4 does not catch async handler errors)
    try {
      for (const id of ids) n += Number(upd.run(id, R).changes);
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  }
  void resumeBackfill().catch((e) => console.error("[sync] backfill:", e));
  res.json({ ok: true, requeued: n, fromOfficialTop: fromOfficial });
});

// Full score re-scan: puts every map back to "to check" (no existing score
// is lost). Use it if the app stayed off for > 24h while you played.
maintenanceRouter.post("/sync/rebackfill", (req, res) => {
  const db = getDb();
  const rq = req.query.ruleset != null ? Number(req.query.ruleset) : null;
  // sqlIn: an empty started list must yield "IN (-1)", not the "IN ()" error
  const started = sqlIn(
    rq != null && [0, 1, 2, 3].includes(rq) ? [rq] : getStartedRulesets()
  );
  db.exec(`UPDATE beatmap_user SET fetched_at = NULL WHERE ruleset IN ${started}`);
  // integrated country re-sweep: all played maps go back to the #1 check
  // (also catches "inherited" #1s without replaying)
  db.exec(
    `UPDATE beatmap_user SET country_checked_at = NULL WHERE ruleset IN ${started} AND played = 1`
  );
  void resumeBackfill().catch((e) => console.error("[sync] backfill:", e));
  if (isUserConnected()) void runCountrySweep().catch((e) => console.error("[sync] country sweep:", e));
  res.json({
    ok: true,
    note: "Score re-import + country re-sweep started, tracked in the sync bar",
  });
});

// Downloadable seed list: every set with at least one ranked/approved/loved
// diff, ANY mode, the format of server/db/seed-sets.json, so a complete
// catalog (e.g. after a dump verification) can be shipped as the new seed,
// DMCA/delisted sets included.
// `{ v: 2, sets: { "<set id>": <packed counts> } }`: how many ranked/approved/
// loved diffs the set has per ruleset, 8 bits each (osu!, taiko, catch, mania).
// Counts, not just flags: that is what lets the catch-up spot a set holding
// SOME of a mode's diffs but not all of them.
maintenanceRouter.get("/sync/export-known-sets", (_req, res) => {
  const rows = getDb()
    .prepare(
      `SELECT beatmapset_id AS id, ruleset, COUNT(*) n FROM beatmaps
       WHERE status IN (1, 2, 4)
       GROUP BY beatmapset_id, ruleset ORDER BY beatmapset_id`
    )
    .all() as { id: number; ruleset: number; n: number }[];
  const perSet = new Map<number, number[]>();
  for (const r of rows) {
    const c = perSet.get(r.id) ?? [0, 0, 0, 0];
    c[r.ruleset] = r.n;
    perSet.set(r.id, c);
  }
  const sets: Record<string, number> = {};
  for (const [id, counts] of perSet) sets[id] = packSeedCounts(counts);
  res.setHeader("Content-Disposition", "attachment; filename=seed-sets.json");
  res.json({ v: 2, sets });
});

maintenanceRouter.post("/sync/recompute", (_req, res) => {
  res.json({ ok: true, recomputed: recomputeAllBests() });
});

// Complete the catalog via full API enumeration.
// ?force=1: full re-scan even if the catalog looks complete (updates statuses
// and DMCA flags of all sets).
// Targeted year verification: re-enumerates the search for the year (~100 req,
// a few minutes) and compares with the local DB.
// Delisted sets found are imported (API then web page) + backfilled.
// Synchronous response with details. Ex: curl -X POST .../api/sync/verify-year/2024
maintenanceRouter.post("/sync/verify-year/:year", async (req, res) => {
  const year = Number(req.params.year);
  if (!Number.isInteger(year) || year < 2007 || year > 2100)
    return res.status(400).json({ ok: false, error: "invalid year" });
  try {
    const result = await verifyYearAndBackfill(year);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

// One-click catalog repair (known DMCA sets + truncated mega-collabs).
maintenanceRouter.post("/sync/repair-catalog", (_req, res) => {
  if (!config.hasCredentials)
    return res.status(400).json({ ok: false, error: "osu! API credentials are not set" });
  void runCatalogRepair()
    .then((added) => console.log(`[repair] done: ${added}`))
    .catch((e) => console.error("[repair]", e));
  res.json({ ok: true, started: true, note: "Progress in the sync bar activity" });
});

// Catalog verification against a local data.ppy.sh dump file (see
// server/sync/dump.ts). Local file path => loopback only, like the DB import.
maintenanceRouter.post("/sync/verify-dump", (req, res) => {
  if (!isLoopback(req))
    return res.status(403).json({ ok: false, error: "local access only" });
  if (!config.hasCredentials)
    return res.status(400).json({ ok: false, error: "osu! API credentials are not set" });
  const path = String((req.body as { path?: string } | undefined)?.path ?? "").trim();
  if (!path) return res.status(400).json({ ok: false, error: "path required" });
  const dr = (req.body as { ruleset?: number } | undefined)?.ruleset;
  void runDumpVerify(path, dr != null && [0, 1, 2, 3].includes(dr) ? [dr] : undefined)
    .then((added) => console.log(`[dump] done: ${added}`))
    .catch((e) => console.error("[dump]", e));
  res.json({ ok: true, started: true, note: "Progress in the sync bar activity" });
});

maintenanceRouter.post("/sync/catalog-full", (req, res) => {
  // async: can take > 1h (rate limit shared with the backfill).
  // Tracked via GET /api/sync/status (message + counters).
  // ?ruleset=N: re-scan only that mode's slices
  const r = req.query.ruleset != null ? Number(req.query.ruleset) : null;
  void ensureCatalogComplete(
    req.query.force === "1",
    r != null && [0, 1, 2, 3].includes(r) ? [r] : undefined
  ).catch((e) => console.error("[sync] catalog-full:", e));
  res.json({ ok: true, started: true, note: "Tracked via /api/sync/status" });
});
