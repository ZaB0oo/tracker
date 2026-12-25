/**
 * What runs in the background, and when:
 *
 *  - new scores: at startup, then every poll interval (poll.ts);
 *  - the maintenance pass below: 1 min after startup, then every 6 h;
 *  - the fast lanes of both leaderboard checks: every 30 min;
 *  - the initial sync (catalog, map details, score import): once, on request.
 *
 * Everything resumes after a crash or a stop: the score import only takes
 * maps with `fetched_at` NULL, the catalog enumeration persists its cursors
 * and the daily delta its timestamp.
 */
import { config } from "../config.js";
import { getDb, getState } from "../db/db.js";
import { getStartedRulesets } from "../db/trackedRulesets.js";
import { isUserConnected } from "../osu/auth.js";
import {
  backfillMapAllModes,
  fillConvertAttrs,
  healNeverFetchedMaps,
  importUnfinished,
  refreshStaleMultipliers,
  resumeBackfill,
} from "./backfill.js";
import { importCatalogFromApi, recheckStatuses, repairOversizedSets } from "./catalog.js";
import {
  enrichCatalog,
  ensureCatalogComplete,
  importMissingKnownSets,
  MIN_EXPECTED_STD_DIFFS,
  refreshCatalogDelta,
} from "./catalogTasks.js";
import { requeueCountryChecks, runCountryFastLane, runCountrySweep } from "./checks/country.js";
import { requeueGlobalChecks, runGlobalFastLane, runGlobalSweep } from "./checks/global.js";
import { refreshPacksDelta } from "./packs.js";
import {
  isGlobalTrackingEnabled,
  logActivity,
  logError,
  maintenanceTasks,
  running,
  status,
} from "./status.js";

const MAINTENANCE_EVERY_MS = 6 * 3600 * 1000;
const FAST_LANES_EVERY_MS = 30 * 60_000;
/** New maps are looked up about once a day, however often the app restarts. */
const DELTA_MIN_INTERVAL_MS = 20 * 3600 * 1000;

let started = false;

export function startScheduler(): void {
  if (started) return;
  started = true;
  setTimeout(() => void maintenancePass(), 60_000);
  setInterval(() => void maintenancePass(), MAINTENANCE_EVERY_MS);
  // The fast lanes also run on their OWN half-hour cadence: a fresh play
  // whose position the API has not computed yet fails its immediate check,
  // its deferred confirm AND the startup lane, and waiting for the next 6 h
  // pass to retry read as "my new top never shows up". Cheap when empty.
  setInterval(() => {
    if (isUserConnected())
      void runCountryFastLane().catch((e) => logError(e, "country fast lane"));
    if (isGlobalTrackingEnabled())
      void runGlobalFastLane(false).catch((e) => logError(e, "global fast lane"));
  }, FAST_LANES_EVERY_MS);
}

async function maintenancePass(): Promise<void> {
  if (!config.hasCredentials) return; // first launch: nothing to do yet
  try {
    await ensureCatalogComplete(); // catches up an incomplete catalog, whatever happens
    // a catalog import is running (initial sync): everything else waits for it
    if (running.catalog || status.phase === "catalog") return;
    await catchUpKnownSets();
    startMapDetailsCatchUp();
    await runCheckPipeline();
    if (!status.backfill.running && !running.catalog)
      void fillConvertAttrs().catch((e) => logError(e, "convert attrs"));
    resumeUnfinishedEnumerations();
    startPacksDelta();
    await dailyCatalogDelta();
  } catch (e) {
    logError(e, "periodic task (delta/snipe-check, will retry in 6 h)");
  }
}

/**
 * DMCA/delisted sets are invisible to the search enumeration: once it is
 * done, import any set of the shipped known-sets list that is missing. A new
 * app version can ship a bigger list: users get the new sets without any action.
 * Then the weekly status round, which needs the same complete catalog.
 */
async function catchUpKnownSets(): Promise<void> {
  const stdDiffs = (
    getDb().prepare("SELECT COUNT(*) c FROM beatmaps WHERE ruleset = 0").get() as { c: number }
  ).c;
  if (stdDiffs < MIN_EXPECTED_STD_DIFFS) return;
  await importMissingKnownSets();
  startStatusRecheck();
}

/**
 * Unranks never show in the search walks: every stored map's status is
 * re-read on a weekly round (recheckStatuses), in the background.
 */
function startStatusRecheck(): void {
  if (running.statusRecheck) return;
  running.statusRecheck = true;
  void recheckStatuses()
    .then(async ({ sets, newIds }) => {
      if (sets > 0) logActivity("catalog", `status re-check: ${sets} set(s) changed status, re-imported`);
      for (const id of newIds) await backfillMapAllModes(id, "low", `status re-check: backfill map ${id}`);
    })
    .catch((e) => logError(e, "status re-check"))
    .finally(() => (running.statusRecheck = false));
}

/**
 * What the search does not give: max_combo, and the checksums added for the
 * collection export on databases enriched before that column. In the
 * background: it can run for an hour and nothing else depends on it. Never
 * while the catalog is still being completed (repair, known sets, dump
 * check): that pass settles the map count and comes first.
 */
function startMapDetailsCatchUp(): void {
  if (
    running.enrichCatchup ||
    status.backfill.running ||
    running.seed ||
    maintenanceTasks.size > 0
  )
    return;
  running.enrichCatchup = true;
  void enrichCatalog()
    .catch((e) => logError(e, "map details"))
    .finally(() => {
      running.enrichCatchup = false;
    })
    // a score import cut short (restart, update) goes on by itself, after
    // the map details its FC detection reads, like the initial sync
    .then(() => (importUnfinished() ? resumeBackfill() : undefined))
    .catch((e) => logError(e, "score import"));
}

/**
 * Country #1 and global position checks, see checks/shared.ts: per side,
 * requeue, then the fast lane, then the sweep. Never-fetched maps are healed
 * first so their checks exist at all.
 */
async function runCheckPipeline(): Promise<void> {
  await healNeverFetchedMaps().catch((e) => logError(e, "never-fetched heal"));
  void refreshStaleMultipliers().catch((e) => logError(e, "stale multipliers"));
  if (isUserConnected()) {
    requeueCountryChecks();
    await runCountryFastLane().catch((e) => logError(e, "country fast lane"));
    void runCountrySweep();
  }
  if (isGlobalTrackingEnabled()) {
    requeueGlobalChecks();
    await runGlobalFastLane().catch((e) => logError(e, "global fast lane"));
    void runGlobalSweep();
  }
}

/**
 * A STARTED mode whose initial enumeration never finished (restart
 * mid-import, remaining ranked years, the whole loved category…) is resumed
 * from its persisted slice cursors.
 */
function resumeUnfinishedEnumerations(): void {
  const unfinished = getStartedRulesets().filter(
    (r) => r !== 0 && getState(`catalog_done_m${r}`) !== "1"
  );
  if (unfinished.length === 0 || running.catalog || status.backfill.running) return;
  void ensureCatalogComplete(false, unfinished)
    .then(() => importMissingKnownSets())
    .then(() => enrichCatalog())
    .then(() => resumeBackfill())
    // without this catch a mid-chain failure was only a stderr line: the
    // sync bar read "idle" and the mode looked dead for 6 h
    .catch((e) => logError(e, "catalog self-heal"));
}

/** New official packs (no-op until the user imported the definitions). */
function startPacksDelta(): void {
  if (running.packsDelta) return;
  running.packsDelta = true;
  void refreshPacksDelta((msg) => logActivity("packs", msg))
    .catch((e) => logError(e, "packs delta"))
    .finally(() => (running.packsDelta = false));
}

async function dailyCatalogDelta(): Promise<void> {
  const last = getState("catalog_delta_at");
  if (last && Date.now() - Date.parse(last) < DELTA_MIN_INTERVAL_MS) return;
  await refreshCatalogDelta();
}

/** The initial sync started from the UI: catalog, then map details, then every score. */
export async function runInitialSync(opts?: { skipCatalog?: boolean }): Promise<void> {
  try {
    const db = getDb();
    const hasCatalog =
      (db.prepare("SELECT COUNT(*) c FROM beatmaps").get() as { c: number }).c > 0;

    if (!opts?.skipCatalog && (!hasCatalog || !getState("catalog_imported_at"))) {
      status.phase = "catalog";
      // Mutual exclusion with the background completion (maintenance pass): two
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
    await resumeBackfill();
    status.phase = "done";
    status.message = "Initial sync complete. Polling continues in the background.";
  } catch (e) {
    status.phase = "error";
    status.message = e instanceof Error ? e.message : String(e);
    logError(e);
  }
}
