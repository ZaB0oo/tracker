import type { DatabaseSync } from "node:sqlite";

/**
 * Standardised mod multiplier of a score.
 *
 * The API exposes it as `total_score_without_mods`, but only on lazer scores
 * that carry mods, most of a long-time player's history has nothing to
 * divide by. Rather than hardcode ppy's multiplier table (it drifts), values
 * are LEARNED from the scores that do carry the field: exact combination
 * first (settings included, a DT 1.35x is not a DT 1.5x), else the product of
 * the individual multipliers. Combinations whose observed multiplier is not
 * constant (e.g. DA, scored against how far the map's values moved) are
 * dropped from the index.
 */

export interface MultiplierIndex {
  /** exact mods JSON (as stored) -> multiplier */
  byCombo: Map<string, number>;
  /** single acronym -> multiplier, for combinations never observed */
  bySingle: Map<string, number>;
}

/** Observed multipliers are ratios of integers: 0.9849974 and 0.9850037 are
 * the same value seen through two different scores. */
const SAME = 0.002;

export function buildMultiplierIndex(db: DatabaseSync): MultiplierIndex {
  const rows = db
    .prepare(
      `SELECT mods,
              MIN(CAST(total_score AS REAL) / nomod_score) lo,
              MAX(CAST(total_score AS REAL) / nomod_score) hi
       FROM scores
       WHERE nomod_score > 0
       GROUP BY mods`
    )
    .all() as { mods: string; lo: number; hi: number }[];

  const byCombo = new Map<string, number>();
  const bySingle = new Map<string, number>();
  for (const r of rows) {
    // not a function of the mods alone (Difficulty Adjust & friends): unknown
    if (!(r.hi - r.lo <= SAME)) continue;
    const value = roundMult((r.lo + r.hi) / 2);
    byCombo.set(r.mods, value);
    const mods = parseMods(r.mods);
    if (mods.length === 1 && mods[0].settings == null && mods[0].acronym)
      bySingle.set(mods[0].acronym, value);
  }
  return { byCombo, bySingle };
}

function parseMods(json: string): { acronym?: string; settings?: unknown }[] {
  try {
    const v: unknown = JSON.parse(json || "[]");
    return Array.isArray(v) ? (v as { acronym?: string; settings?: unknown }[]) : [];
  } catch {
    return [];
  }
}

/**
 * Scores whose multiplier disagrees with the median of their mods combination:
 * osu! recomputed them after we stored them, and a stored score is not re-read
 * on its own. Combinations that really vary (DA) are flagged too, re-reading
 * those changes nothing.
 */
export function findStaleMultipliers(
  db: DatabaseSync
): { id: number; beatmap_id: number; ruleset: number }[] {
  const rows = db
    .prepare(
      `SELECT id, beatmap_id, ruleset, mods,
              CAST(total_score AS REAL) / nomod_score AS ratio
       FROM scores
       WHERE nomod_score > 0`
    )
    .all() as { id: number; beatmap_id: number; ruleset: number; mods: string; ratio: number }[];
  const byMods = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byMods.get(r.mods);
    if (list) list.push(r);
    else byMods.set(r.mods, [r]);
  }
  const stale: { id: number; beatmap_id: number; ruleset: number }[] = [];
  for (const list of byMods.values()) {
    const sorted = list.map((r) => r.ratio).sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    for (const { id, beatmap_id, ruleset, ratio } of list)
      if (Math.abs(ratio - median) > SAME) stale.push({ id, beatmap_id, ruleset });
  }
  return stale;
}

/**
 * Multiplier for a mods JSON, or null when it cannot be known without guessing.
 * `direct` is the value the API allowed us to compute for that very score and
 * always wins.
 */
export function multiplierFor(
  modsJson: string,
  idx: MultiplierIndex,
  direct?: number | null
): number | null {
  if (direct != null && Number.isFinite(direct)) return direct;
  const mods = parseMods(modsJson);
  if (mods.length === 0) return 1; // no mods: 1.00 by definition
  const exact = idx.byCombo.get(modsJson);
  if (exact != null) return exact;
  // product fallback, only when every mod is a plain one with a known value
  let product = 1;
  for (const m of mods) {
    if (m.settings != null || !m.acronym) return null;
    const v = idx.bySingle.get(m.acronym);
    if (v == null) return null;
    product *= v;
  }
  return roundMult(product);
}

/** 4-decimal rounding of a multiplier. JS twin of MULT_SQL: ROUND(x * 10000)
 * / 10000 and NOT ROUND(x, 4), the two disagree on half-way values. */
export function roundMult(x: number): number {
  return Math.round(x * 10000) / 10000;
}
/** SQL twin of roundMult(total_score / nomod_score), tested in twins.test.ts */
export const MULT_SQL =
  "ROUND(10000.0 * CAST(total_score AS REAL) / nomod_score) / 10000.0";

/**
 * Fills scores.mod_multiplier. Called once by the migration and again whenever
 * rows are left without one (a combination can become known later, as soon as
 * one lazer score carrying the field uses it).
 */
export function backfillModMultipliers(db: DatabaseSync): number {
  // the value the API hands us, wherever it is available
  db.exec(
    `UPDATE scores
        SET mod_multiplier = ${MULT_SQL}
      WHERE mod_multiplier IS NULL
        AND nomod_score > 0`
  );
  const idx = buildMultiplierIndex(db);
  const todo = db
    .prepare(
      "SELECT mods, COUNT(*) n FROM scores WHERE mod_multiplier IS NULL GROUP BY mods"
    )
    .all() as { mods: string; n: number }[];
  const upd = db.prepare(
    "UPDATE scores SET mod_multiplier = ? WHERE mods = ? AND mod_multiplier IS NULL"
  );
  let filled = 0;
  for (const t of todo) {
    const v = multiplierFor(t.mods, idx);
    if (v == null) continue;
    upd.run(v, t.mods);
    filled += t.n;
  }
  return filled;
}
