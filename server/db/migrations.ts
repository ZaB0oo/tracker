/**
 * Brings a database created by an older version up to today's schema. Runs at
 * every start, after the tables of schema.sql exist and before its indexes.
 *
 * Every step checks by itself whether it has work to do (a missing column, a
 * state key), so the whole list is cheap once applied. The ORDER is part of the
 * contract: steps are only ever appended. When the formula behind a
 * materialized column changes, bump its state key: gating on "the column
 * exists" would make the old values permanent.
 */
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { backfillModMultipliers } from "../logic/modMultiplier.js";
import { RATE_SQL } from "../logic/score.js";
import { seedDefaultMetrics } from "./defaultMetrics.js";

const MIGRATIONS: ((d: DatabaseSync) => void)[] = [
  renameFrToCountry,
  addCatalogAndLeaderboardColumns,
  dropLegacyTotalScore,
  materializeRate,
  addCountrySeenAt,
  addScoreColumns,
  backfillModMultiplier,
  addGlobalSeen,
  dropBestLegacyScoreId,
  addRulesetToBeatmapUser,
  renameAnyFcToBestFc,
  purgeStoredFails,
  resetLocalCalculatorCaches,
  clearLocalPpOutsideRanked,
  flagStdAsStarted,
  addRulesetToEvents,
  seedDefaultMetrics,
  dropMapsOutsideThePool,
  requeueDoubtfulCountryLosses,
];

export function migrate(d: DatabaseSync): void {
  for (const step of MIGRATIONS) step(d);
}

function hasColumn(d: DatabaseSync, table: string, column: string): boolean {
  const cols = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}

function stateOf(d: DatabaseSync, key: string): string | undefined {
  const row = d.prepare("SELECT value FROM sync_state WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

function setStateOf(d: DatabaseSync, key: string, value: string): void {
  d.prepare(
    "INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}

/**
 * The tracker was FR-only at first: the historical "fr_*" names become the
 * generic "country_*" ones. Must run before anything referencing them.
 */
function renameFrToCountry(d: DatabaseSync): void {
  if (hasColumn(d, "beatmap_user", "fr_first")) {
    d.exec("ALTER TABLE beatmap_user RENAME COLUMN fr_first TO country_first");
    d.exec("ALTER TABLE beatmap_user RENAME COLUMN fr_checked_at TO country_checked_at");
  }
  // schema.sql has already created the (empty) country_events table at this
  // point, so copy the old rows over WITHOUT their ids (avoids collisions;
  // chronology lives in `at`).
  const hasOldEvents = d
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fr_first_events'")
    .get();
  if (hasOldEvents) {
    d.exec(
      `INSERT INTO country_events (beatmap_id, event, at, score_at, by_user_id, by_username)
       SELECT beatmap_id, event, at, score_at, by_user_id, by_username
       FROM fr_first_events ORDER BY id`
    );
    d.exec("DROP TABLE fr_first_events");
  }
  d.exec(
    `UPDATE OR IGNORE sync_state SET key = 'country_recheck_hours'
     WHERE key = 'fr_recheck_hours'`
  );
}

/** Columns added after the public release (safe additive ALTERs). */
function addCatalogAndLeaderboardColumns(d: DatabaseSync): void {
  if (!hasColumn(d, "beatmaps", "checksum")) d.exec("ALTER TABLE beatmaps ADD COLUMN checksum TEXT");
  for (const col of ["missing_lazer", "missing_classic", "missing_wither"])
    if (!hasColumn(d, "beatmap_user", col))
      d.exec(`ALTER TABLE beatmap_user ADD COLUMN ${col} INTEGER`);
  // global leaderboard position tracking (top 1/8/15/25/50/100 counters)
  if (!hasColumn(d, "beatmap_user", "global_rank"))
    d.exec("ALTER TABLE beatmap_user ADD COLUMN global_rank INTEGER");
  if (!hasColumn(d, "beatmap_user", "global_checked_at"))
    d.exec("ALTER TABLE beatmap_user ADD COLUMN global_checked_at TEXT");
}

/**
 * Legacy (ScoreV1) leftover: legacy_total_score fed a best pointer nothing
 * ever read. The raw API payloads keep the value if ever needed.
 */
function dropLegacyTotalScore(d: DatabaseSync): void {
  if (hasColumn(d, "scores", "legacy_total_score"))
    d.exec("ALTER TABLE scores DROP COLUMN legacy_total_score");
}

/**
 * Playback rate materialized from the mods JSON (see schema.sql). Versioned,
 * because the formula gained the ramp mods after the column shipped: bumping
 * the key recomputes every row. SQL twin of computeRate() in logic/score.ts,
 * the two must stay in sync.
 */
function materializeRate(d: DatabaseSync): void {
  if (!hasColumn(d, "scores", "rate"))
    d.exec("ALTER TABLE scores ADD COLUMN rate REAL NOT NULL DEFAULT 1.0");
  if (stateOf(d, "rate_backfill") === "v3") return;
  d.exec(`UPDATE scores SET rate = ${RATE_SQL}`);
  setStateOf(d, "rate_backfill", "v3");
  console.log("[db] migration: playback rate computed for every stored score");
}

/**
 * Country sweep history (see schema.sql). Backfilled from the current check
 * date: maps re-queued before this migration look never-checked once, which
 * only means they are swept first, and it fixes itself after that pass.
 */
function addCountrySeenAt(d: DatabaseSync): void {
  if (hasColumn(d, "beatmap_user", "country_seen_at")) return;
  d.exec("ALTER TABLE beatmap_user ADD COLUMN country_seen_at TEXT");
  // Holding a #1 proves a check established it, even when the date was wiped
  // by a re-queue, and such a map was almost certainly re-queued by the
  // periodic rotation, i.e. checked very recently. Everything still NULL
  // after this really has never been looked at, and goes first.
  d.exec(
    `UPDATE beatmap_user
        SET country_seen_at = COALESCE(country_checked_at,
              CASE WHEN country_first = 1 THEN datetime('now') END)
      WHERE country_checked_at IS NOT NULL OR country_first = 1`
  );
}

function addScoreColumns(d: DatabaseSync): void {
  // total_score_without_mods materialized out of the raw JSON (see
  // schema.sql). Must exist before the multiplier backfill reads it.
  if (!hasColumn(d, "scores", "nomod_score")) {
    d.exec("ALTER TABLE scores ADD COLUMN nomod_score INTEGER");
    d.exec(
      "UPDATE scores SET nomod_score = json_extract(raw,'$.total_score_without_mods')"
    );
  }
  if (!hasColumn(d, "scores", "mod_multiplier"))
    d.exec("ALTER TABLE scores ADD COLUMN mod_multiplier REAL");
  // locally computed pp for the scores the API leaves at NULL (loved maps,
  // unranked mod combos), filled in the background by osu/ppFill.ts.
  // -1 marks a score that cannot have one (relax play, unreadable map).
  if (!hasColumn(d, "scores", "pp_local")) d.exec("ALTER TABLE scores ADD COLUMN pp_local REAL");
}

/**
 * Mod multiplier, materialized like `rate`: the column is sorted and shown,
 * and the value is derived from the whole scores table (not from the row), so
 * computing it per query was out of the question. Versioned like rate: v2
 * switched the SQL twin to ROUND(x * 10000) / 10000 (bit for bit with the JS
 * side). Re-run whenever rows are still missing one: a combination becomes
 * known as soon as a single lazer score uses it.
 */
function backfillModMultiplier(d: DatabaseSync): void {
  if (stateOf(d, "mult_backfill") !== "v2") {
    d.exec("UPDATE scores SET mod_multiplier = NULL");
    setStateOf(d, "mult_backfill", "v2");
  }
  const missing = (
    d.prepare("SELECT COUNT(*) c FROM scores WHERE mod_multiplier IS NULL").get() as { c: number }
  ).c;
  if (missing === 0) return;
  const filled = backfillModMultipliers(d);
  console.log(`[db] mod multipliers: ${filled} of ${missing} scores filled in`);
}

/**
 * "Ever checked" flag: distinguishes a re-queued map (global_checked_at reset
 * to NULL) from a never-checked one, so tier transitions found on re-checks
 * are logged while the initial sweep stays silent.
 */
function addGlobalSeen(d: DatabaseSync): void {
  if (!hasColumn(d, "beatmap_user", "global_seen"))
    d.exec("ALTER TABLE beatmap_user ADD COLUMN global_seen INTEGER NOT NULL DEFAULT 0");
  // backfill the flag for rows checked before the column existed
  d.exec(
    "UPDATE beatmap_user SET global_seen = 1 WHERE global_seen = 0 AND (global_checked_at IS NOT NULL OR global_rank IS NOT NULL)"
  );
}

/**
 * best_legacy_score_id sits in a FOREIGN KEY clause: SQLite cannot DROP it
 * directly, the table is rebuilt without it (one-time, fast).
 */
function dropBestLegacyScoreId(d: DatabaseSync): void {
  if (!hasColumn(d, "beatmap_user", "best_legacy_score_id")) return;
  d.exec(`
      CREATE TABLE beatmap_user_new (
        beatmap_id INTEGER PRIMARY KEY REFERENCES beatmaps(id),
        fetched_at TEXT,
        played INTEGER NOT NULL DEFAULT 0,
        any_fc INTEGER NOT NULL DEFAULT 0,
        country_first INTEGER NOT NULL DEFAULT 0,
        country_checked_at TEXT,
        country_seen_at TEXT,
        missing_lazer INTEGER,
        missing_classic INTEGER,
        missing_wither INTEGER,
        best_lazer_score_id INTEGER REFERENCES scores(id),
        global_rank INTEGER,
        global_checked_at TEXT,
        global_seen INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO beatmap_user_new
        SELECT beatmap_id, fetched_at, played, any_fc, country_first,
               country_checked_at, country_seen_at, missing_lazer, missing_classic,
               missing_wither, best_lazer_score_id, global_rank,
               global_checked_at, global_seen
        FROM beatmap_user;
      DROP TABLE beatmap_user;
      ALTER TABLE beatmap_user_new RENAME TO beatmap_user;
      CREATE INDEX IF NOT EXISTS idx_bu_played ON beatmap_user(played);
      CREATE INDEX IF NOT EXISTS idx_bu_fetched ON beatmap_user(fetched_at);
    `);
}

/**
 * Multi-ruleset: beatmap_user gains a `ruleset` column and a composite primary
 * key (beatmap_id, ruleset). Existing rows are all osu!std (0). Rebuild
 * required: SQLite cannot alter a primary key in place.
 */
function addRulesetToBeatmapUser(d: DatabaseSync): void {
  if (hasColumn(d, "beatmap_user", "ruleset")) return;
  d.exec(`
      CREATE TABLE beatmap_user_mr (
        beatmap_id INTEGER NOT NULL REFERENCES beatmaps(id),
        ruleset INTEGER NOT NULL DEFAULT 0,
        fetched_at TEXT,
        played INTEGER NOT NULL DEFAULT 0,
        any_fc INTEGER NOT NULL DEFAULT 0,
        country_first INTEGER NOT NULL DEFAULT 0,
        country_checked_at TEXT,
        country_seen_at TEXT,
        missing_lazer INTEGER,
        missing_classic INTEGER,
        missing_wither INTEGER,
        best_lazer_score_id INTEGER REFERENCES scores(id),
        global_rank INTEGER,
        global_checked_at TEXT,
        global_seen INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (beatmap_id, ruleset)
      );
      INSERT INTO beatmap_user_mr
        SELECT beatmap_id, 0, fetched_at, played, any_fc, country_first,
               country_checked_at, country_seen_at, missing_lazer, missing_classic,
               missing_wither, best_lazer_score_id, global_rank,
               global_checked_at, global_seen
        FROM beatmap_user;
      DROP TABLE beatmap_user;
      ALTER TABLE beatmap_user_mr RENAME TO beatmap_user;
      DROP INDEX IF EXISTS idx_bu_played;
      DROP INDEX IF EXISTS idx_bu_fetched;
      CREATE INDEX IF NOT EXISTS idx_bu_played ON beatmap_user(ruleset, played);
      CREATE INDEX IF NOT EXISTS idx_bu_fetched ON beatmap_user(ruleset, fetched_at);
    `);
}

/**
 * FC follows leaderboard semantics like every other gauge: the flag says "my
 * BEST is an FC", not "I FC'd this map once". Renamed rather than re-purposed:
 * `any_fc` holding a best-only value would be a permanent trap, and the rename
 * makes SQLite reject any call site left behind. Runs AFTER the two table
 * rebuilds above, which still speak of any_fc.
 */
function renameAnyFcToBestFc(d: DatabaseSync): void {
  if (hasColumn(d, "beatmap_user", "any_fc"))
    d.exec("ALTER TABLE beatmap_user RENAME COLUMN any_fc TO best_fc");
  // Versioned: the rename carries the OLD values over, so every row has to be
  // recomputed once. SQL twin of the UPDATE in refreshBest(), same predicate.
  if (stateOf(d, "best_fc_backfill") === "v1") return;
  d.exec(
    `UPDATE beatmap_user SET best_fc = COALESCE((
       SELECT CASE WHEN s.fc_state <= 1 THEN 1 ELSE 0 END FROM scores s
       WHERE s.id = beatmap_user.best_lazer_score_id), 0)`
  );
  setStateOf(d, "best_fc_backfill", "v1");
  console.log("[db] migration: FC now describes the best score of each map");
}

/**
 * Fails are not tracked at all (the importer drops them before the insert):
 * purge the ones stored by older versions. Best pointers only ever referenced
 * passed scores, so nothing needs refreshing.
 */
function purgeStoredFails(d: DatabaseSync): void {
  if (stateOf(d, "fails_purged") === "v1") return;
  const n = d.prepare("DELETE FROM scores WHERE passed = 0").run().changes;
  setStateOf(d, "fails_purged", "v1");
  console.log(`[db] migration: ${n} stored fail(s) purged`);
}

/**
 * Both local calculators (modded SR, local pp) answer for the algorithm
 * version EMBEDDED IN rosu-pp: updating the package means new values, so the
 * caches invalidate themselves when its version changes. The "local-rx" half
 * tracks our own semantic changes (rate mods passed explicitly, RX/AP in the
 * key, ...) independently of the package.
 */
function resetLocalCalculatorCaches(d: DatabaseSync): void {
  const rosuVersion = (
    createRequire(import.meta.url)("rosu-pp-js/package.json") as { version: string }
  ).version;

  const srKey = `local-rx@rosu-${rosuVersion}`;
  const srDone = stateOf(d, "modded_sr_key");
  if (srDone !== srKey) {
    d.exec("DROP TABLE IF EXISTS modded_sr");
    d.exec(`CREATE TABLE modded_sr (
      beatmap_id INTEGER NOT NULL,
      ruleset INTEGER NOT NULL DEFAULT 0,
      mods TEXT NOT NULL,
      star_rating REAL,
      PRIMARY KEY (beatmap_id, ruleset, mods)
    )`);
    setStateOf(d, "modded_sr_key", srKey);
    if (srDone != null) console.log(`[db] modded SR cache reset (${srDone} -> ${srKey})`);
  }

  // same contract for the locally computed pp, whose values live in the
  // scores table: reset them and let the backfill recompute (the .osu files
  // stay on disk, so a full pass is compute-only)
  const ppKey = `v1@rosu-${rosuVersion}`;
  const ppDone = stateOf(d, "pp_local_key");
  if (ppDone !== ppKey) {
    if (ppDone != null) {
      d.exec("UPDATE scores SET pp_local = NULL WHERE pp_local IS NOT NULL");
      console.log(`[db] local pp reset (${ppDone} -> ${ppKey})`);
    }
    setStateOf(d, "pp_local_key", ppKey);
  }
}

/**
 * The game never grants pp on loved maps, but local values used to be
 * computed for them, and the loved aspire monsters carried six-figure
 * estimates that drowned every pp total. Purge them (the -1 markers too); the
 * backfill no longer touches non-ranked/approved maps, so they stay out.
 */
function clearLocalPpOutsideRanked(d: DatabaseSync): void {
  const stray = (
    d
      .prepare(
        `SELECT COUNT(*) c FROM scores s JOIN beatmaps b ON b.id = s.beatmap_id
         WHERE s.pp_local IS NOT NULL AND b.status NOT IN (1, 2)`
      )
      .get() as { c: number }
  ).c;
  if (stray === 0) return;
  d.exec(
    `UPDATE scores SET pp_local = NULL WHERE pp_local IS NOT NULL
     AND beatmap_id IN (SELECT id FROM beatmaps WHERE status NOT IN (1, 2))`
  );
  console.log(`[db] cleared local pp on ${stray} scores of non-pp maps`);
}

/**
 * osu!std is started explicitly, like the other modes (nothing runs for a mode
 * before its "Start initial sync"). An install that already has a std catalog
 * did that start historically: flag it, or its sync would stop dead. A
 * brand-new database has neither, and stays idle until the user asks.
 */
function flagStdAsStarted(d: DatabaseSync): void {
  if (stateOf(d, "ruleset_started_0") !== undefined) return;
  const stdRows = (
    d.prepare("SELECT COUNT(*) c FROM beatmaps WHERE ruleset = 0").get() as { c: number }
  ).c;
  if (stdRows > 0 || stateOf(d, "catalog_imported_at") !== undefined)
    setStateOf(d, "ruleset_started_0", "1");
}

/** Multi-ruleset events: gained/lost history rows are tagged with the mode. */
function addRulesetToEvents(d: DatabaseSync): void {
  for (const table of ["country_events", "global_events"])
    if (!hasColumn(d, table, "ruleset"))
      d.exec(`ALTER TABLE ${table} ADD COLUMN ruleset INTEGER NOT NULL DEFAULT 0`);
}

/**
 * Only ranked (1), approved (2) and loved (4) diffs are kept. A diff that
 * leaves them (unranked, dropped from loved) is forgotten with everything
 * tied to it, like on osu! where its leaderboard is wiped: a re-rank imports
 * it again as a new map and its scores are fetched again. Also catches the
 * graveyard/WIP diffs older versions imported. Runs at start and right after
 * the catalog writes a diff's new status (recordLeftPool).
 */
export function dropMapsOutsideThePool(d: DatabaseSync): void {
  if (d.prepare("SELECT 1 FROM beatmaps WHERE status NOT IN (1, 2, 4) LIMIT 1").get()) {
    const gone = "SELECT id FROM beatmaps WHERE status NOT IN (1, 2, 4)";
    for (const table of ["scores", "beatmap_user", "convert_attrs", "modded_sr", "country_events", "global_events"])
      d.exec(`DELETE FROM ${table} WHERE beatmap_id IN (${gone})`);
    d.exec("DELETE FROM beatmaps WHERE status NOT IN (1, 2, 4)");
  }
  // played markers whose beatmaps row is ALREADY gone (recreated after the
  // map was removed) read as eternal never-fetched holes to the healing
  d.exec("DELETE FROM beatmap_user WHERE beatmap_id NOT IN (SELECT id FROM beatmaps)");
}

/**
 * Up to 1.39.1 a leaderboard returned without my score recorded a country #1
 * loss that never happened, and a lost map is not re-checked on its own. Queue
 * the doubtful ones once: lost to a score already over 14 days old, which the
 * earlier checks had seen below mine. country_seen_at NULL puts them ahead of
 * the sweep's backlog. The check decides (applyCountryCheck): a loss the
 * leaderboard disproves is deleted, the others stay.
 */
function requeueDoubtfulCountryLosses(d: DatabaseSync): void {
  if (stateOf(d, "country_losses_requeued") !== undefined) return;
  const { changes } = d
    .prepare(
      `UPDATE beatmap_user SET country_checked_at = NULL, country_seen_at = NULL
       WHERE country_first = 0 AND EXISTS (
         SELECT 1 FROM country_events e
         WHERE e.id = (SELECT MAX(id) FROM country_events x
                       WHERE x.beatmap_id = beatmap_user.beatmap_id AND x.ruleset = beatmap_user.ruleset)
           AND e.event = 'lost' AND datetime(e.score_at) < datetime(e.at, '-14 days'))`
    )
    .run();
  setStateOf(d, "country_losses_requeued", "v1");
  if (changes) console.log(`[db] migration: ${changes} doubtful country #1 loss(es) queued for a re-check`);
}
