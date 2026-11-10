/**
 * Sync daemon: orchestrates catalog -> enrichment -> backfill, plus the
 * periodic polling of new scores (highest priority of all), plus the daily
 * catch-up of newly ranked/loved maps.
 *
 * Steps persisted in sync_state, everything is resumable after crash/stop:
 *  - backfill: only maps with fetched_at NULL are processed => trivial resume
 *  - catalog API: cursor_string persisted
 *  - daily delta: timestamp persisted (catalog_delta_at)
 */
import { config } from "../config.js";
import { getDb, getStartedRulesets, getState, sqlIn } from "../db/db.js";
import { isUserConnected } from "../osu/api.js";
import {
  fillConvertAttrs,
  healNeverFetchedMaps,
  refreshStaleMultipliers,
  resumeBackfill,
  startBackfill,
} from "./backfill.js";
import { importCatalogFromApi, repairOversizedSets } from "./catalog.js";
import {
  enrichCatalog,
  ensureCatalogComplete,
  importMissingKnownSets,
  MIN_EXPECTED_STD_DIFFS,
  refreshCatalogDelta,
} from "./catalogTasks.js";
import { getCountryRecheckHours, runCountryFastLane, runCountrySweep } from "./checks/country.js";
import { getGlobalRecheckHours, runGlobalFastLane, runGlobalSweep } from "./checks/global.js";
import {
  isGlobalTrackingEnabled,
  logActivity,
  logError,
  maintenanceTasks,
  running,
  status,
} from "./status.js";

let deltaTimer: ReturnType<typeof setInterval> | null = null;
let fastLaneTimer: ReturnType<typeof setInterval> | null = null;

export function startCatalogRefresh(): void {
  if (deltaTimer) return;
  const MIN_INTERVAL_MS = 20 * 3600 * 1000; // at most ~1x/day, even if we restart often
  const tick = async () => {
    if (!config.hasCredentials) return; // first launch: nothing to do yet
    try {
      await ensureCatalogComplete(); // catches up an incomplete catalog, whatever happens
      // a catalog import is running (pipeline): everything else waits for it
      if (running.catalog || status.phase === "catalog") return;
      // DMCA/delisted sets are invisible to the search enumeration: once it is
      // done, import any set from the shipped known-sets list that is missing.
      const diffs = (
        getDb()
          .prepare("SELECT COUNT(*) c FROM beatmaps WHERE ruleset = 0")
          .get() as { c: number }
      ).c;
      if (diffs >= MIN_EXPECTED_STD_DIFFS) {
        // automatic catch-up of the seed list (new app versions can ship a
        // bigger seed-sets.json: users get the new sets without any action)
        await importMissingKnownSets();
      }
      // then the gaps left by the search: max_combo, and the checksums added
      // for the collection export on databases enriched before that column.
      // Background: it can run for an hour and nothing else depends on it.
      // Never while the catalog is still being completed (repair, known-sets,
      // dump check), that pass settles the map count and comes first.
      if (
        !running.enrichCatchup &&
        !status.backfill.running &&
        !running.seed &&
        maintenanceTasks.size === 0
      ) {
        running.enrichCatchup = true;
        void enrichCatalog()
          .catch((e) => logError(e, "map details"))
          .finally(() => {
            running.enrichCatchup = false;
          });
      }
      // ---- Check pipeline (see CONTEXT.md, "Check pipeline"). Per side:
      // 1) REQUEUE what deserves a re-check (stale held states, checks
      //    stamped too close to a fresh score, suspect events);
      // 2) FAST LANE: one direct high-priority pass over the data holes,
      //    ahead of the queue;
      // 3) SWEEP: the low-priority background queue does the rest.
      // Never-fetched maps are healed first so their checks exist at all.
      await healNeverFetchedMaps().catch((e) => logError(e, "never-fetched heal"));
      void refreshStaleMultipliers().catch((e) => logError(e, "stale multipliers"));
      if (isUserConnected()) {
        const cdb = getDb();
        // stale held #1s: back into the queue after the configured delay
        cdb
          .prepare(
            `UPDATE beatmap_user SET country_checked_at = NULL
             WHERE ruleset IN (${sqlIn(getStartedRulesets())}) AND country_first = 1
               AND country_checked_at < datetime('now', '-' || ? || ' hours')`
          )
          .run(getCountryRecheckHours());
        // a check stamped within 15 min of a recent score may predate the
        // leaderboard update, and the deferred-confirm timer does not
        // survive a restart (same rule as the global side)
        cdb.exec(
          `UPDATE beatmap_user SET country_checked_at = NULL
           WHERE ruleset IN (${sqlIn(getStartedRulesets())})
             AND country_checked_at IS NOT NULL AND EXISTS (
             SELECT 1 FROM scores s
             WHERE s.beatmap_id = beatmap_user.beatmap_id
               AND s.ruleset = beatmap_user.ruleset
               AND datetime(s.ended_at) >= datetime('now', '-2 days')
               AND datetime(beatmap_user.country_checked_at) <= datetime(s.ended_at, '+15 minutes'))`
        );
        await runCountryFastLane().catch((e) => logError(e, "country fast lane"));
        void runCountrySweep();
      }
      if (isGlobalTrackingEnabled()) {
        const gdb = getDb();
        // stale held top-100 positions: back into the queue
        gdb
          .prepare(
            `UPDATE beatmap_user SET global_checked_at = NULL
             WHERE ruleset IN (${sqlIn(getStartedRulesets())})
               AND global_rank IS NOT NULL AND global_rank <= 100
               AND global_checked_at < datetime('now', '-' || ? || ' hours')`
          )
          .run(getGlobalRecheckHours());
        // a position stamped within 15 min of a recent score may predate
        // the leaderboard update, and the deferred-confirm timer does not
        // survive a restart
        gdb.exec(
          `UPDATE beatmap_user SET global_checked_at = NULL
           WHERE ruleset IN (${sqlIn(getStartedRulesets())})
             AND global_checked_at IS NOT NULL AND EXISTS (
             SELECT 1 FROM scores s
             WHERE s.beatmap_id = beatmap_user.beatmap_id
               AND s.ruleset = beatmap_user.ruleset
               AND datetime(s.ended_at) >= datetime('now', '-2 days')
               AND datetime(beatmap_user.global_checked_at) <= datetime(s.ended_at, '+15 minutes'))`
        );
        await runGlobalFastLane().catch((e) => logError(e, "global fast lane"));
        void runGlobalSweep();
      }
      if (!status.backfill.running && !running.catalog)
        void fillConvertAttrs().catch((e) => logError(e, "convert attrs"));
      // Self-heal: a STARTED mode whose initial enumeration never finished
      // (restart mid-import, remaining ranked years, the whole loved
      // category…) is resumed from its persisted slice cursors.
      const unfinished = getStartedRulesets().filter(
        (r) => r !== 0 && getState(`catalog_done_m${r}`) !== "1"
      );
      if (unfinished.length > 0 && !running.catalog && !status.backfill.running)
        void ensureCatalogComplete(false, unfinished)
          .then(() => importMissingKnownSets())
          .then(() => enrichCatalog())
          .then(() => resumeBackfill())
          // without this catch a mid-chain failure was only a stderr line:
          // the sync bar read "idle" and the mode looked dead for 6 h
          .catch((e) => logError(e, "catalog self-heal"));
      // new official packs (no-op until the user imported the definitions)
      if (!running.packsDelta) {
        running.packsDelta = true;
        void import("./packs.js")
          .then((m) => m.refreshPacksDelta((msg) => logActivity("packs", msg)))
          .catch((e) => logError(e, "packs delta"))
          .finally(() => (running.packsDelta = false));
      }
      const last = getState("catalog_delta_at");
      if (last && Date.now() - Date.parse(last) < MIN_INTERVAL_MS) return;
      await refreshCatalogDelta();
    } catch (e) {
      logError(e, "periodic task (delta/snipe-check, will retry in 6 h)");
    }
  };
  setTimeout(() => void tick(), 60_000); // 1 min after startup
  deltaTimer = setInterval(() => void tick(), 6 * 3600 * 1000); // re-check every 6h
  // The fast lanes also run on their OWN half-hour cadence: a fresh play
  // whose position the API has not computed yet fails its immediate check,
  // its deferred confirm AND the startup lane, and waiting for the next 6 h
  // tick to retry read as "my new top never shows up". Cheap when empty.
  fastLaneTimer = setInterval(() => {
    if (isUserConnected())
      void runCountryFastLane().catch((e) => logError(e, "country fast lane"));
    if (isGlobalTrackingEnabled())
      void runGlobalFastLane(false).catch((e) => logError(e, "global fast lane"));
  }, 30 * 60_000);
}

// ---------- Initial pipeline (catalog, enrichment, backfill) ----------

export async function runPipeline(opts?: { skipCatalog?: boolean }) {
  try {
    const db = getDb();
    const hasCatalog =
      (db.prepare("SELECT COUNT(*) c FROM beatmaps").get() as { c: number }).c > 0;

    if (!opts?.skipCatalog && (!hasCatalog || !getState("catalog_imported_at"))) {
      status.phase = "catalog";
      // Mutual exclusion with the background completion (periodic tick): two
      // concurrent enumerations would duplicate the work and burn API budget.
      while (running.catalog) {
        status.message =
          "Catalog import already running in the background, waiting for it...";
        await new Promise((r) => setTimeout(r, 5000));
      }
      running.catalog = true;
      try {
        status.message = "Importing beatmap catalog from the osu! API...";
        await importCatalogFromApi((m) => {
          status.message = m;
          logActivity("catalog", m);
        });
        // Automatic completeness, no fix button needed: the DMCA/delisted
        // sets invisible to the search (bundled seed list), then the sets
        // truncated by the ~100-diff payload cap (web page re-fetch).
        status.message = "Completing the catalog (known delisted sets)…";
        await importMissingKnownSets();
        await repairOversizedSets((m) => (status.message = m));
      } finally {
        running.catalog = false;
      }
    }

    status.message = "Reading map details (max combo, checksum)...";
    await enrichCatalog();

    status.phase = "backfill";
    await startBackfill();
    status.phase = "done";
    status.message = "Initial sync complete. Polling continues in the background.";
  } catch (e) {
    status.phase = "error";
    status.message = e instanceof Error ? e.message : String(e);
    logError(e);
  }
}

