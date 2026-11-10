import type { Request } from "express";
import { keysWhere, parseRulesetParam, poolWhere, statusIn } from "../../logic/rulesets.js";

/**
 * What a dashboard request looks at, read from its query string:
 *  - R: the game mode;
 *  - POOL: SQL condition (alias b) for the mode's maps, converts in or out,
 *    narrowed by the mania key filter so every panel follows 4K/7K/Other
 *    exactly like the Maps table;
 *  - STATUSES: SQL list for the All / Ranked / Loved scope.
 * Both strings are canonical: junk query values collapse onto the defaults,
 * which makes them safe cache keys.
 */
export function dashboardScope(req: Request): { R: number; POOL: string; STATUSES: string } {
  const R = parseRulesetParam(req.query.ruleset);
  const pool = poolWhere(R, String(req.query.pool ?? ""));
  const keys = keysWhere(R, req.query.keys ? String(req.query.keys) : undefined);
  return {
    R,
    POOL: keys ? `${pool} AND ${keys}` : pool,
    STATUSES: statusIn(String(req.query.scope ?? "")),
  };
}
