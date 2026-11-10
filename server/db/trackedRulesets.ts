/** Which game modes the tracker follows: enabled in the settings, then started one by one. */
import { withConvertSource } from "../logic/rulesets.js";
import { getState } from "./db.js";

/**
 * Rulesets the tracker is following, opted in/out from Settings (each one has
 * real API cost). std can be disabled like the others, its processes stop,
 * the views stay readable. At least one ruleset is always kept (the settings
 * route enforces it; empty state falls back to std).
 */
export function getActiveRulesets(): number[] {
  const raw = getState("active_rulesets") ?? "0";
  const set = new Set(
    raw
      .split(",")
      .map(Number)
      .filter((n) => [0, 1, 2, 3].includes(n))
  );
  if (set.size === 0) set.add(0);
  return [...set].sort();
}

/**
 * Rulesets whose sync has been EXPLICITLY started (per-mode "Start initial
 * sync" button). Activation in Settings only unlocks the views: no catalog
 * enumeration, backfill, polling or sweep runs for a mode before its start.
 * std (0) is always started.
 */
export function getStartedRulesets(): number[] {
  return getActiveRulesets().filter(
    (r) => getState(`ruleset_started_${r}`) === "1"
  );
}

/**
 * `IN (…)` list of ruleset ids, valid even when the list is empty (a fresh
 * install has nothing started until the user asks): `IN ()` is a syntax error,
 * `IN (-1)` matches nothing.
 */
export function sqlIn(rulesets: number[]): string {
  return rulesets.join(",") || "-1";
}

/**
 * Rulesets whose CATALOG must be kept up to date: the started ones plus the
 * convert source (see withConvertSource). Catalog only, scores, polling,
 * sweeps and views stay on getStartedRulesets().
 */
export function catalogRulesets(): number[] {
  return withConvertSource(getStartedRulesets());
}
