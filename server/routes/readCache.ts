import { scoresVersion } from "../logic/scoreSql.js";

/**
 * Cache of a read endpoint whose answer only changes when the data does. An
 * entry is tied to the scores version (every score or catalog write bumps it,
 * see bumpScoresVersion), optionally to an age, and the least recently used
 * entries go first.
 *
 *   const cached = readCache<Payload>({ max: 16 });
 *   res.json(cached(scope.key, () => build(scope)));
 */
export function readCache<T>(opts: {
  max: number;
  /** also rebuild after this long, for answers that move without a score (ranks, imports) */
  ttlMs?: number;
  /** what the entry depends on, when the scores version is not the whole story */
  version?: () => string;
}): (key: string, build: () => T) => T {
  const entries = new Map<string, { version: string; at: number; value: T }>();
  return (key, build) => {
    // read BEFORE building: a write landing during the build must retire the entry
    const version = (opts.version ?? scoresVersion)();
    const hit = entries.get(key);
    if (hit && hit.version === version && (opts.ttlMs == null || Date.now() - hit.at < opts.ttlMs)) {
      // LRU touch: re-insert so a live entry is not first in line for eviction
      entries.delete(key);
      entries.set(key, hit);
      return hit.value;
    }
    const value = build();
    entries.set(key, { version, at: Date.now(), value });
    while (entries.size > opts.max) entries.delete(entries.keys().next().value!);
    return value;
  };
}
