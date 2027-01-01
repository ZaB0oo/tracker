/**
 * The SQLite database, via node:sqlite (built into Node >= 22.13: no native
 * dependency to compile, works everywhere with just `npm install`). One
 * connection for the whole process, opened on first use.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { migrate } from "./migrations.js";
import { applyStagedImport } from "./stagedImport.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (db) return db;
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  applyStagedImport();
  // Opened into a LOCAL until the schema and the migrations have both gone
  // through. `db` used to be assigned first: when the schema threw, the throw
  // was swallowed upstream and every later call got that half-open handle
  // back, so the app ran on an unmigrated database forever, on every restart.
  const fresh = new DatabaseSync(config.dbPath);
  fresh.exec("PRAGMA journal_mode = WAL");
  fresh.exec("PRAGMA synchronous = NORMAL");
  fresh.exec("PRAGMA foreign_keys = OFF"); // bulk imports, order is not guaranteed
  // 64 MB page cache (default is 2 MB for a 250 MB+ database) and in-memory
  // temp b-trees: the dashboard aggregates group/sort over 150k+ rows.
  fresh.exec("PRAGMA cache_size = -65536");
  fresh.exec("PRAGMA temp_store = MEMORY");
  // Memory-mapped reads: a score row carries the raw API JSON (~1 KB), so
  // each dashboard aggregate over scores walks the whole table; mapped
  // instead of read() page by page, the recompute after a new score halves.
  fresh.exec("PRAGMA mmap_size = 1073741824");
  applySchema(fresh);
  db = fresh;
  analyzeOnce(db);
  return db;
}

/**
 * Tables first, MIGRATIONS, then indexes. The indexes are written against
 * today's columns, several of which the migrations are the ones to add:
 * running schema.sql in one go threw on any database older than them, before
 * a single migration had run. The file is plain DDL, one statement per `;`.
 */
function applySchema(d: DatabaseSync): void {
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  const statements = schema.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
  const isIndex = (s: string) =>
    /^CREATE\s+(UNIQUE\s+)?INDEX/i.test(s.replace(/^(?:\s*--[^\n]*\n)+/, "").trim());
  for (const s of statements) if (!isIndex(s)) d.exec(`${s};`);
  migrate(d);
  for (const s of statements) if (isIndex(s)) d.exec(`${s};`);
}

/**
 * Query-planner statistics: the dashboard joins 4-5 tables and SQLite was
 * choosing join orders blind. Run once (cheap: seconds on this schema),
 * tracked by a state key so it is not repeated on every boot.
 */
function analyzeOnce(d: DatabaseSync): void {
  try {
    const ANALYZE_KEY = "analyze_v2";
    const done = (
      d.prepare("SELECT value FROM sync_state WHERE key = ?").get(ANALYZE_KEY) as
        | { value: string }
        | undefined
    )?.value;
    if (done === "1") return;
    d.exec("ANALYZE");
    d.prepare(
      "INSERT INTO sync_state (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
    ).run(ANALYZE_KEY);
  } catch (e) {
    console.error("[db] ANALYZE skipped:", e);
  }
}

/**
 * Checkpoints the WAL into the main file and closes the handle: called on the
 * desktop app's shutdown message, so -wal/-shm do not linger.
 */
export function closeDb(): void {
  if (!db) return;
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (e) {
    console.error("[db] checkpoint on close failed:", e);
  }
  db.close();
  db = null;
}

/** Runs `fn` in a transaction: committed when it returns, rolled back when it throws. */
export function transaction<T>(fn: () => T): T {
  const d = getDb();
  d.exec("BEGIN");
  try {
    const result = fn();
    d.exec("COMMIT");
    return result;
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

/** The settings and progress markers kept in the `sync_state` key/value table. */
export function getState(key: string): string | null {
  const row = getDb()
    .prepare("SELECT value FROM sync_state WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setState(key: string, value: string): void {
  getDb()
    .prepare(
      "INSERT INTO sync_state(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )
    .run(key, value);
}
