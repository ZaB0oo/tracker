/**
 * Catalog upkeep: completing the map list (search enumeration, known-sets
 * list, daily delta), map details, and the manual repairs of the settings.
 * The API calls themselves live in catalog.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDb, getState } from "../db/db.js";
import { catalogRulesets } from "../db/trackedRulesets.js";
import {
  poolGrowth,
  seedCounts,
  seedNeedsLookup,
  type SeedVersion,
  shortModeName,
} from "../logic/rulesets.js";
import { backfillMapAllModes, resumeBackfill } from "./backfill.js";
import {
  enrichMaxCombo,
  importCatalogFromApi,
  importOneSet,
  poolCounts,
  recheckDelistedSets,
  repairOversizedSets,
  updateCatalogDelta,
  verifyYear,
} from "./catalog.js";
import { verifyCatalogFromDump } from "./dump.js";
import { importPacks } from "./packs.js";
import {
  logActivity,
  logError,
  maintenanceTasks,
  queuedEnumModes,
  running,
  status,
} from "./status.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Progress callback shared by the enrichment passes. */
const enrichProgress = (done: number, total: number) => {
  status.enrich = { done, total };
  logActivity("enrich", `${done}/${total} maps read (max combo, checksum)`);
};

/**
 * Fills what the search does not give: max_combo (FC reference, classic score,
 * combo filter) and the .osu checksum, 50 maps per request. Runs AFTER the
 * catalog is complete, so the map count is already final while it works.
 */
export async function enrichCatalog(): Promise<number> {
  // `phase` is the initial pipeline's own progress, and nothing else resets it:
  // a background pass that left it on "enrich" kept "map details" in the sync
  // bar for ever, even when the pass had nothing to read and returned at once.
  const prev = status.phase;
  status.phase = "enrich";
  try {
    return await enrichMaxCombo(enrichProgress);
  } finally {
    if (status.phase === "enrich") status.phase = prev;
  }
}

// ---------- Catalog completeness ----------

/**
 * The data.ppy.sh "performance" dumps only contain a subset of the beatmaps
 * (those played by the top players). If the catalog is abnormally small
 * (< MIN_EXPECTED_STD_DIFFS std diffs while ~150k ranked/loved exist in 2026),
 * we complete it with a full enumeration of /beatmapsets/search sliced by year
 * (the search caps at ~10k results per request). Idempotent: upserts, the
 * backfill picks up the new maps.
 */
export const MIN_EXPECTED_STD_DIFFS = 140_000;

/**
 * True while a catalog mode has not finished its enumeration. The seed catch-up
 * must not run then: every set it would look up individually (one request each)
 * is about to arrive from the search, 50 per page.
 */
function catalogIncomplete(): boolean {
  const cat = catalogRulesets();
  if (cat.length === 0) return true; // nothing started: nothing to catch up on
  if (cat.some((m) => m !== 0 && getState(`catalog_done_m${m}`) !== "1"))
    return true;
  if (!cat.includes(0)) return false;
  const std = (
    getDb()
      .prepare("SELECT COUNT(*) c FROM beatmaps WHERE ruleset = 0")
      .get() as { c: number }
  ).c;
  return std < MIN_EXPECTED_STD_DIFFS;
}

export async function ensureCatalogComplete(
  force = false,
  modes?: number[]
): Promise<number> {
  const db = getDb();
  let catalog = catalogRulesets();
  const rowsOf = (ms: number[]) =>
    (
      db
        .prepare(
          `SELECT COUNT(*) c FROM beatmaps WHERE ruleset IN (${ms.join(",") || "-1"})`
        )
        .get() as { c: number }
    ).c;
  // Nothing enumerated for ANY catalog mode: leave that to the initial sync,
  // unless the caller named the modes it wants (a per-mode "Start initial
  // sync" IS the enumeration entry point on a fresh install).
  if (!modes?.length && rowsOf(catalog) === 0) return 0;
  // Another enumeration is running: a background call steps aside, an
  // explicit per-mode start WAITS for its turn (the rate limit is global, so
  // parallel runs would only interleave). Everything below is decided AFTER
  // the wait, the run we waited for has just changed the catalog.
  if (running.catalog || status.phase === "catalog") {
    if (!modes?.length) return 0;
    // Shown in the busy list, NOT in status.message: the running import writes
    // there constantly and the two would fight. Without this the second mode
    // looked dead, its start button gone, nothing happening for an hour.
    for (const m of modes) queuedEnumModes.add(m);
    try {
      while (running.catalog || status.phase === "catalog")
        await new Promise((r) => setTimeout(r, 5000));
    } finally {
      for (const m of modes) queuedEnumModes.delete(m);
    }
  }
  // The wait can last an hour: re-read what the catalog needs now. A mode
  // disabled in Settings while its import was queued simply drops out (its
  // catalog is no longer needed) instead of being enumerated anyway.
  catalog = catalogRulesets();
  if (modes?.length) {
    const dropped = modes.filter((m) => !catalog.includes(m));
    modes = modes.filter((m) => catalog.includes(m));
    if (dropped.length > 0)
      logActivity(
        "catalog",
        `${dropped.map(shortModeName).join(" + ")} disabled meanwhile, import cancelled`
      );
    if (modes.length === 0) return 0;
  }
  // std complete but a started mode's enumeration is unfinished: complete
  // ONLY that mode, never re-run the std slices as a side effect
  const unfinishedModes = catalog.filter(
    (m) => m !== 0 && getState(`catalog_done_m${m}`) !== "1"
  );
  // std must be complete whenever it is in the catalog, as a played mode or
  // as the convert source of another one
  const stdIncomplete =
    catalog.includes(0) && rowsOf([0]) < MIN_EXPECTED_STD_DIFFS;
  if (!force && !stdIncomplete) {
    if (unfinishedModes.length === 0 && !modes?.length) return 0;
    modes = modes ?? unfinishedModes;
  }
  // Starting a non-std mode also needs its CONVERT SOURCE: its pool counts the
  // std maps playable in it, so enumerating the mode alone leaves the pool with
  // its specifics only. Added only when std is actually behind, a complete std
  // catalog must not be re-scanned because someone started catch.
  if (modes?.length && stdIncomplete && !modes.includes(0))
    modes = [...modes, 0];

  running.catalog = true;
  try {
    return await ensureCatalogCompleteInner(force, modes);
  } finally {
    running.catalog = false;
  }
}

async function ensureCatalogCompleteInner(
  force: boolean,
  modes?: number[]
): Promise<number> {
  const before = poolCounts();
  // neutral wording: the expected size depends on which modes are started,
  // so no misleading "~150k expected" (std-era message)
  status.message = modes?.length
    ? `Enumerating the ${modes.map(shortModeName).join(" + ")} catalog via the API...`
    : "Completing the catalog via the API...";
  console.log(`[sync] ${status.message}`);
  // without force: resumes unfinished yearly slices (resumable);
  // with force: re-scans everything (also updates statuses + DMCA flags)
  await importCatalogFromApi((m) => {
    status.message = m;
    logActivity("catalog", m);
  }, { reset: force, modes });
  // No enrichment here: the known-sets catch-up runs right after and settles the
  // map count in a couple of minutes. Reading each map's details takes an hour,
  // and doing it first left the user staring at a count that was still wrong.
  const g = poolGrowth(before, poolCounts());
  console.log(`[sync] catalog completed: ${g.label}`);
  return g.total;
}

// ---------- Daily delta: new ranked/loved maps ----------

/**
 * Catches up on new beatmapsets, enriches their max_combo, then backfills only
 * these new diffs (without touching the global backfill state).
 */
export async function refreshCatalogDelta(): Promise<number> {
  if (running.delta) return 0;
  running.delta = true;
  try {
    const db = getDb();
    const hasCatalog =
      (db.prepare("SELECT COUNT(*) c FROM beatmaps").get() as { c: number }).c > 0;
    if (!hasCatalog) return 0; // the initial sync will handle it

    const before = poolCounts();
    const newIds = await updateCatalogDelta((m) => {
      status.message = m;
      logActivity("new maps", m);
    });
    const added = poolGrowth(before, poolCounts()).label;
    status.lastDeltaNewMaps = newIds.length;
    if (newIds.length === 0) return 0;

    // up-to-date max_combo / SR for the new diffs (they have max_combo NULL)
    await enrichMaxCombo(enrichProgress);

    // targeted backfill: only the new diffs, for every started mode
    for (const id of newIds)
      await backfillMapAllModes(id, "low", `delta: backfill map ${id}`);
    logActivity("new maps", `${added} added`);
    console.log(`[sync] delta: ${added} added`);
    return newIds.length;
  } finally {
    running.delta = false;
  }
}

/**
 * Reads the shipped seed list. Three shapes, oldest first (see SeedVersion):
 * flat ids, per-mode bitmask, per-mode diff COUNTS, only the last one can spot
 * a set holding some of a mode's diffs but not all of them.
 */
function readSeed(): { version: SeedVersion; entries: [number, number][] } | null {
  const seedPath = path.join(__dirname, "../db/seed-sets.json");
  if (!fs.existsSync(seedPath)) return null;
  const raw = JSON.parse(fs.readFileSync(seedPath, "utf8")) as
    | number[]
    | Record<string, number>
    | { v: number; sets: Record<string, number> };
  if (Array.isArray(raw))
    return { version: 0, entries: raw.map((id) => [id, 0]) };
  if (typeof (raw as { v?: number }).v === "number")
    return {
      version: 2,
      entries: Object.entries((raw as { sets: Record<string, number> }).sets).map(
        ([id, v]) => [Number(id), v]
      ),
    };
  return {
    version: 1,
    entries: Object.entries(raw as Record<string, number>).map(([id, m]) => [
      Number(id),
      m,
    ]),
  };
}

/**
 * Known-sets catch-up: seed-sets.json (shipped with the repo) lists every
 * ranked/approved/loved set of a complete reference catalog, including the
 * DMCA/delisted ones /beatmapsets/search never returns, as
 * `{ "<set id>": <ruleset bitmask> }` (1 osu!, 2 taiko, 4 catch, 8 mania).
 * A set is fetched by direct lookup (API then web page) when the seed says it
 * carries diffs for a mode we track and we hold none of that mode: no budget
 * spent on rulesets the user never started, and a hybrid set missing ONE mode's
 * diffs is caught too (the plain "no diff at all" test misses those).
 * Runs after the search enumeration is done; no-op once the catalog is complete.
 */
export async function importMissingKnownSets(): Promise<number> {
  if (running.seed) return 0;
  if (catalogIncomplete()) {
    // said in the feed too: silence here reads as "the seed list is not used"
    logActivity(
      "catalog",
      "known-sets list postponed, the catalog import is not done yet"
    );
    console.log(
      "[sync] known-sets catch-up postponed: a catalog enumeration is unfinished (looking these sets up one by one would waste hours)"
    );
    return 0;
  }
  running.seed = true;
  try {
    const seed = readSeed();
    if (!seed) return 0;
    const { version, entries } = seed;
    const db = getDb();
    // std counts too when it only feeds another mode's converts
    const tracked = catalogRulesets();

    // local diff counts per set and per ruleset
    const localCounts = new Map<number, number[]>();
    for (const r of db
      .prepare(
        `SELECT beatmapset_id AS id, ruleset, COUNT(*) n FROM beatmaps
         WHERE status IN (1, 2, 4) GROUP BY beatmapset_id, ruleset`
      )
      .all() as { id: number; ruleset: number; n: number }[]) {
      const arr = localCounts.get(r.id) ?? [0, 0, 0, 0];
      arr[r.ruleset] = r.n;
      localCounts.set(r.id, arr);
    }
    const FORMAT_NOTE: Record<SeedVersion, string> = {
      0: " (old format: ids only, regenerate it to catch per-mode holes)",
      1: " (old format: no diff counts, regenerate it to catch partial sets)",
      2: "",
    };
    // No "looked up recently" filter: a stale `checked_at` can hide a set
    // whose diffs of a newly started mode are still missing. Re-looking up a
    // handful of stubborn sets per repair is cheaper than the confusion.
    const missing = entries
      .filter(([id, value]) => {
        const have = localCounts.get(id) ?? [0, 0, 0, 0];
        // a flat-id seed knows nothing per mode: only a set with no diff at all
        if (version === 0) return have.every((n) => n === 0);
        return seedNeedsLookup(seedCounts(value, version), have, tracked);
      })
      .map(([id]) => id);
    if (missing.length === 0) {
      // Silence used to look like "the shipped list is never used": say that it
      // WAS checked and matched, and in which format.
      logActivity(
        "catalog",
        `known-sets list checked, ${entries.length} sets, nothing missing${FORMAT_NOTE[version]}`
      );
      return 0;
    }

    logActivity(
      "catalog",
      `known-sets list: ${missing.length} set(s) to fetch, the search cannot see them`
    );
    console.log(`[sync] known-sets catch-up: ${missing.length} sets missing`);
    const before = poolCounts();
    let failures = 0;
    for (const id of missing) {
      try {
        const r = await importSetById(id);
        failures = 0;
        logActivity(
          "catalog",
          `known-sets catch-up: set ${id} (${r.source ?? "not found"}, ${r.added})`
        );
        status.message = `known-sets catch-up: ${poolGrowth(before, poolCounts()).label}...`;
      } catch (e) {
        logError(e, `known-sets catch-up: set ${id}`);
        if (++failures >= 10) break; // API down / auth issue: retry next tick
      }
    }
    const g = poolGrowth(before, poolCounts());
    // No enrichment here: every caller runs enrichCatalog() right after, and
    // enriching under this label kept "known-sets import" in the sync bar for
    // the whole hour it takes.
    if (g.total > 0) status.message = `known-sets catch-up done: ${g.label}.`;
    return g.total;
  } finally {
    running.seed = false;
  }
}

/** Manual import of a set (API then web page) + backfill of its diffs. */
export async function importSetById(
  setId: number,
  opts: { backfillInBackground?: boolean } = {}
): Promise<{ source: "api" | "web" | null; added: string }> {
  const before = poolCounts();
  const { source, newIds } = await importOneSet(setId);
  // measured before the (rate-limited, minutes-long) backfill, so a concurrent
  // delta import cannot inflate what THIS set added
  const added = poolGrowth(before, poolCounts()).label;
  const backfill = async () => {
    for (const id of newIds)
      await backfillMapAllModes(id, "high", `import set ${setId}: backfill map ${id}`);
  };
  // Manual imports answer NOW: on a big new set the backfill takes minutes at
  // the rate limit, and the UI looked frozen while its request waited for it.
  // backfillMap logs and swallows per-map errors, so nothing is lost.
  if (opts.backfillInBackground)
    void backfill().catch((e) => console.error(`[sync] import set ${setId}:`, e));
  else await backfill();
  return { source, added };
}

/** Targeted year verification (search vs local DB) + backfill. */
export async function verifyYearAndBackfill(year: number) {
  const before = poolCounts();
  const result = await verifyYear(year, (m) => (status.message = m));
  const added = poolGrowth(before, poolCounts()).label;
  if (result.newBeatmapIds.length > 0) {
    await enrichMaxCombo(enrichProgress);
    for (const id of result.newBeatmapIds)
      await backfillMapAllModes(id, "low", `verify-year: backfill map ${id}`);
  }
  status.message = `verify ${year} done: ${added}.`;
  return result;
}

/** Opt-in import of the official pack definitions, with sync-bar visibility. */
export async function runPacksImport(): Promise<number> {
  maintenanceTasks.add("packs import");
  try {
    const n = await importPacks((m) => {
      status.message = m;
      logActivity("packs", m);
    });
    if (n == null) {
      logActivity("packs", "import already running");
      return 0;
    }
    return n;
  } finally {
    maintenanceTasks.delete("packs import");
  }
}

/** Catalog verification vs a data.ppy.sh dump file, with sync-bar visibility. */
export async function runDumpVerify(path: string, modes?: number[]): Promise<string> {
  maintenanceTasks.add("dump verification");
  try {
    const g = await verifyCatalogFromDump(
      path,
      modes?.length ? modes : catalogRulesets(),
      (m) => {
        status.message = `dump: ${m}`;
        logActivity("dump", m);
      },
      // heartbeat: visible freshness without flooding the activity feed
      (m) => (status.message = `dump: ${m}`)
    );
    if (g == null) {
      logActivity("dump", "verification already running");
      return "already running";
    }
    // background, like the repair: both have their own label and hours of
    // work, awaiting them kept "dump verification" on screen the whole time
    if (g.total > 0)
      void enrichCatalog()
        .then(() => resumeBackfill())
        .catch((e) => logError(e, "after dump"));
    return g.label;
  } catch (e) {
    logActivity("dump", `failed: ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  } finally {
    maintenanceTasks.delete("dump verification");
  }
}

/**
 * One-click catalog repair: re-lookup of the known DMCA sets, then repair of
 * the truncated mega-collabs, then enrichment + backfill of anything new.
 * The data-dump verification (runDumpVerify) stays separate: it needs a file
 * and only matters when the map counts still look wrong after this.
 */
export async function runCatalogRepair(): Promise<string> {
  const prog = (m: string) => (status.message = `repair: ${m}`);
  // A repair only makes sense on an enumerated catalog (its whole job is the
  // holes the search cannot see), so wait out any running enumeration,
  // BEFORE claiming the busy label and the pool snapshot, which would
  // otherwise count the enumeration's maps as the repair's own.
  while (running.catalog || status.phase === "catalog") {
    status.message = "repair: waiting for the catalog enumeration to finish…";
    await new Promise((r) => setTimeout(r, 5000));
  }
  maintenanceTasks.add("catalog repair");
  const before = poolCounts();
  try {
    // 1. known-sets seed catch-up (sets the search enumeration cannot see)
    await importMissingKnownSets();
    // 2. re-lookup of the known DMCA sets, only useful with an OLD seed: a
    // v2 seed carries per-mode diff counts for EVERY set, so the catch-up
    // above already covers this population.
    if (readSeed()?.version === 2)
      logActivity(
        "repair",
        "delisted re-check skipped, the known-sets list already covers those sets"
      );
    else
      await recheckDelistedSets((m) => {
        prog(m);
        logActivity("repair", m);
      });
    await repairOversizedSets(prog);
    const g = poolGrowth(before, poolCounts());
    // NOT awaited (and outside the label): map details then the score import
    // both run for a long time under their own label. Waiting for them kept
    // "catalog repair" on screen all that time.
    if (g.total > 0)
      void enrichCatalog()
        .then(() => resumeBackfill())
        .catch((e) => logError(e, "after repair"));
    logActivity("repair", `catalog repair done: ${g.label}`);
    return g.label;
  } finally {
    maintenanceTasks.delete("catalog repair");
  }
}
