import type { Request } from "express";
import { keysWhere, parseRulesetParam, poolWhere, statusIn } from "../logic/rulesets.js";

/** What a view looks at, as read from its request. */
export interface ViewScope {
  /** the game mode */
  R: number;
  /**
   * SQL condition (alias b) for the mode's maps, converts in or out, narrowed
   * by the mania key filter so every panel follows 4K/7K/Other like the Maps table
   */
  POOL: string;
  /** SQL list for the All / Ranked / Loved scope: `b.status IN ${STATUSES}` */
  STATUSES: string;
  /** cache key of the three above */
  key: string;
}

/**
 * Reads ?ruleset, ?pool, ?keys and ?scope. The SQL strings are canonical: junk
 * query values collapse onto the defaults, which makes `key` a safe cache key.
 */
export function viewScope(req: Request): ViewScope {
  const R = parseRulesetParam(req.query.ruleset);
  const pool = poolWhere(R, String(req.query.pool ?? ""));
  const keys = keysWhere(R, req.query.keys ? String(req.query.keys) : undefined);
  const POOL = keys ? `${pool} AND ${keys}` : pool;
  const STATUSES = statusIn(String(req.query.scope ?? ""));
  return { R, POOL, STATUSES, key: `${R}|${POOL}|${STATUSES}` };
}
