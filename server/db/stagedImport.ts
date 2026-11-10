/** Settings, Import database: swaps the uploaded file in at the next start. */
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";

/**
 * Staged DB import (Settings → Import database): the uploaded file waits as
 * `tracker.db.import` and is swapped in HERE, because this is the only place
 * that opens the database, and it must happen while nothing holds it. Doing it
 * from index.ts could never work: ESM evaluates every import first, and one of
 * them (osu/api.ts reading its rate limit) already opens the database, so the
 * swap hit its own handle (EBUSY on Windows) and the upload was discarded.
 */
export function applyStagedImport(): void {
  const staged = `${config.dbPath}.import`;
  if (!fs.existsSync(staged)) return;
  try {
    // The WAL holds every recent transaction (easily hundreds of MB), so the
    // backup copies the three files, not just the .db: restoring means putting
    // .bak, .bak-wal and .bak-shm back as tracker.db*.
    for (const ext of ["", "-wal", "-shm"])
      if (fs.existsSync(config.dbPath + ext))
        fs.copyFileSync(config.dbPath + ext, `${config.dbPath}.bak${ext}`);
    // Order matters: move the LIVE trio aside FIRST, a lock (antivirus,
    // second instance) then aborts with everything intact. The old sequence
    // deleted the live WAL before the rename, so a locked .db lost its
    // uncheckpointed transactions.
    const old = `${config.dbPath}.old`;
    // A leftover .old means a previous attempt died between the two renames:
    // THAT file is the real database, restore it instead of deleting it.
    if (fs.existsSync(old) && !fs.existsSync(config.dbPath)) {
      for (const ext of ["", "-wal", "-shm"])
        if (fs.existsSync(old + ext)) fs.renameSync(old + ext, config.dbPath + ext);
      console.warn("[db] recovered the database left by an interrupted import");
    }
    for (const ext of ["", "-wal", "-shm"]) fs.rmSync(old + ext, { force: true });
    // sidecars move WITH their database: deleting them before the swap was
    // the very data loss this reorder is about
    const moved: string[] = [];
    for (const ext of ["", "-wal", "-shm"])
      if (fs.existsSync(config.dbPath + ext)) {
        fs.renameSync(config.dbPath + ext, old + ext);
        moved.push(ext);
      }
    try {
      fs.renameSync(staged, config.dbPath);
      // the new database owns the name now: the old sidecars must not be
      // reattached to it (their content is preserved in .old* and .bak*)
      for (const ext of ["-wal", "-shm"]) fs.rmSync(old + ext, { force: true });
      fs.rmSync(old, { force: true }); // superseded by the .bak trio
    } catch (e) {
      // put the previous database (and its WAL) back before reporting
      try {
        for (const ext of moved) fs.renameSync(old + ext, config.dbPath + ext);
      } catch {
        /* the .bak trio still holds everything */
      }
      throw e;
    }
    console.log(
      `[db] staged import applied (previous database saved as ${path.basename(config.dbPath)}.bak)`
    );
  } catch (e) {
    // The staged file is KEPT: it is the user's upload, possibly gigabytes,
    // and the usual cause is a lock, not a bad file (the upload already checked
    // the SQLite header), so the swap retries at the next start. Deleting it
    // here forced a full re-upload for a transient lock.
    const code = (e as NodeJS.ErrnoException).code;
    console.error(
      `[db] staged import NOT applied: ${e instanceof Error ? e.message : String(e)}`
    );
    console.error(
      code === "EBUSY" || code === "EPERM"
        ? `[db] another instance still has the database open. Close it (a second ` +
            `app window, or a dev server on the same data folder) and start again: ` +
            `your import is kept. Delete ${path.basename(staged)} to cancel it.`
        : `[db] your import is kept and will be retried at the next start. Delete ` +
            `${staged} to cancel it.`
    );
    console.error(
      `[db] your previous database (with its WAL) was restored in place; a ` +
        `full backup also exists as ${path.basename(config.dbPath)}.bak*`
    );
  }
}
