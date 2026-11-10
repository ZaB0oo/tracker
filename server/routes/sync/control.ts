/** The controls of the sync bar: status, start, pause, resume, poll now, the two sweeps. */
import { Router } from "express";
import { config } from "../../config.js";
import { setState } from "../../db/db.js";
import { getActiveRulesets } from "../../db/trackedRulesets.js";
import { pauseBackfill, resumeBackfill } from "../../sync/backfill.js";
import {
  enrichCatalog,
  ensureCatalogComplete,
  refreshCatalogDelta,
  runCatalogRepair,
} from "../../sync/catalogTasks.js";
import { pauseCountrySweep, runCountrySweep } from "../../sync/checks/country.js";
import { pauseGlobalSweep, runGlobalSweep } from "../../sync/checks/global.js";
import { pollRecentScores } from "../../sync/poll.js";
import { runInitialSync } from "../../sync/scheduler.js";
import { clearSyncErrors } from "../../sync/status.js";
import { getDaemonStatus } from "../../sync/statusReport.js";

export const controlRouter = Router();

// Manual country leaderboard sweep (otherwise: auto after login, after each
// new score, and daily re-check of held #1s)
controlRouter.post("/sync/country-sweep", (_req, res) => {
  void runCountrySweep(true).catch((e) => console.error("[sync] country sweep:", e)); // manual start: overrides the backfill deferral
  res.json({ ok: true, started: true });
});

controlRouter.post("/sync/country-pause", (_req, res) => {
  pauseCountrySweep();
  res.json({ ok: true });
});

// Global tops sweep (top 1/8/15/25/50/100 positions). Starting also enables
// the periodic re-checks; pausing disables them (single toggle in the UI).
controlRouter.post("/sync/global-sweep", (_req, res) => {
  setState("global_tracking", "1");
  void runGlobalSweep(true).catch((e) => console.error("[sync] global sweep:", e));
  res.json({ ok: true, started: true });
});

controlRouter.post("/sync/global-pause", (_req, res) => {
  setState("global_tracking", "0");
  pauseGlobalSweep();
  res.json({ ok: true });
});

// Per-mode initial sync (taiko/catch/mania): the ruleset must be active in
// Settings; nothing runs for a mode before this explicit start. Chains like
// the std pipeline: catalog enumeration → enrichment → backfill (the shared
// backfill picks up the new specific + converts queues) → sweeps follow.
controlRouter.post("/sync/start-ruleset/:r", (req, res) => {
  const r = Number(req.params.r);
  if (![1, 2, 3].includes(r))
    return res.status(400).json({ ok: false, error: "ruleset must be 1, 2 or 3" });
  if (!getActiveRulesets().includes(r))
    return res
      .status(400)
      .json({ ok: false, error: "activate this ruleset in Settings first" });
  if (!config.hasCredentials)
    return res.status(400).json({ ok: false, error: "osu! API credentials are not set" });
  setState(`ruleset_started_${r}`, "1");
  void (async () => {
    try {
      // THIS mode only: the std base re-scan must not delay the new mode's
      // backfill (it keeps running on its own schedule: daily delta,
      // catalog-full maintenance)
      await ensureCatalogComplete(false, [r]);
      // completeness first: the known-sets list adds what the search cannot
      // see, so the map count is final within minutes
      await runCatalogRepair();
      // then the slow per-map pass, then the scores
      await enrichCatalog();
      await resumeBackfill();
    } catch (e) {
      console.error(`[sync] start ruleset ${r}:`, e);
    }
  })();
  res.json({ ok: true, started: true });
});

controlRouter.post("/sync/clear-errors", (_req, res) => {
  clearSyncErrors();
  res.json({ ok: true });
});

controlRouter.get("/sync/status", (_req, res) => res.json(getDaemonStatus()));

// osu!std initial sync, the std counterpart of /sync/start-ruleset/:r: nothing
// runs for std before this either, so a fresh install stays idle until asked.
controlRouter.post("/sync/start", (req, res) => {
  if (!config.hasCredentials)
    return res.status(400).json({
      ok: false,
      error:
        "osu! API credentials are not set: open Settings (menu) and fill in the Client ID / secret / user id first.",
    });
  if (!getActiveRulesets().includes(0))
    return res
      .status(400)
      .json({ ok: false, error: "enable osu! in Settings first" });
  setState("ruleset_started_0", "1");
  void runInitialSync({ skipCatalog: req.query.skipCatalog === "1" });
  res.json({ ok: true });
});

controlRouter.post("/sync/pause", (_req, res) => {
  pauseBackfill();
  res.json({ ok: true });
});

// Per-mode backfill pause: the shared backfill simply skips that mode's
// passes (persistent flag, survives restarts). Resume clears it and kicks
// the backfill again.
controlRouter.post("/sync/backfill-pause/:r", (req, res) => {
  const r = Number(req.params.r);
  if (![0, 1, 2, 3].includes(r))
    return res.status(400).json({ ok: false, error: "ruleset must be 0-3" });
  setState(`backfill_paused_m${r}`, "1");
  res.json({ ok: true });
});

controlRouter.post("/sync/backfill-resume/:r", (req, res) => {
  const r = Number(req.params.r);
  if (![0, 1, 2, 3].includes(r))
    return res.status(400).json({ ok: false, error: "ruleset must be 0-3" });
  setState(`backfill_paused_m${r}`, "0");
  void resumeBackfill().catch((e) => console.error("[sync] backfill:", e));
  res.json({ ok: true });
});

controlRouter.post("/sync/resume", (_req, res) => {
  for (const r of [0, 1, 2, 3]) setState(`backfill_paused_m${r}`, "0");
  void resumeBackfill().catch((e) => console.error("[sync] backfill:", e));
  res.json({ ok: true });
});

controlRouter.post("/sync/poll-now", async (_req, res) => {
  try {
    const n = await pollRecentScores();
    if (n == null)
      return res.json({
        ok: true,
        newScores: 0,
        note: "a score check is already running: its result appears in the sync bar",
      });
    res.json({ ok: true, newScores: n });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

// Manual catch-up of new ranked/loved maps (otherwise: auto ~1x/day)
controlRouter.post("/sync/delta-now", async (_req, res) => {
  try {
    const n = await refreshCatalogDelta();
    res.json({ ok: true, newMaps: n });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});
