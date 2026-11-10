/** New bests of the last minutes, for the toasts of the web UI. */
import { getDb } from "../db/db.js";
import type { BestEvent } from "../notify/bestPosts.js";
import { logError } from "./status.js";

/**
 * Live best feed for the UI (toast, tile pulse, desktop notification): the
 * same events the Discord path notifies, kept in a small ring buffer served
 * with the status. Ids are monotone within the process; the client keeps the
 * last id seen and only reacts to newer entries (and initialises to the
 * current max on load, so a page refresh never replays old bests).
 */
export interface BestFeedEntry {
  id: number;
  at: string;
  beatmapId: number;
  setId: number;
  ruleset: number;
  /** "Artist - Title [Diff]" */
  label: string;
  grade: string;
  accuracy: number;
  pp: number | null;
  firstClear: boolean;
  countryFirst: boolean;
  globalRank: number | null;
}

let bestFeedSeq = 0;

export const bestFeed: BestFeedEntry[] = [];

const BEST_FEED_MAX = 50;

/** feed only carries bests that JUST happened: the toast is a "right now"
 * signal. After a restart or a long process, the poll catches up on scores
 * set while the app was busy or closed; toasting those minutes or hours
 * later reads as notifications firing "at the end of the process". Discord
 * keeps notifying them (its posts show the score's own timestamp). */
const BEST_FEED_FRESH_MS = 30 * 60_000;

export function pushBestFeed(e: BestEvent): void {
  try {
    const age = Date.now() - Date.parse(e.endedAt);
    if (Number.isFinite(age) && age > BEST_FEED_FRESH_MS) return;
    const m = getDb()
      .prepare(
        `SELECT st.artist || ' - ' || st.title || ' [' || b.version || ']' AS label,
                b.beatmapset_id AS setId
         FROM beatmaps b JOIN beatmapsets st ON st.id = b.beatmapset_id
         WHERE b.id = ?`
      )
      .get(e.beatmapId) as { label: string; setId: number } | undefined;
    bestFeed.push({
      id: ++bestFeedSeq,
      at: new Date().toISOString(),
      beatmapId: e.beatmapId,
      setId: m?.setId ?? 0,
      ruleset: e.ruleset,
      label: m?.label ?? `map ${e.beatmapId}`,
      grade: e.grade,
      accuracy: e.accuracy,
      pp: e.pp ?? e.ppLocal ?? null,
      firstClear: e.firstClear,
      countryFirst: e.countryFirst === true,
      globalRank: e.globalRank ?? null,
    });
    if (bestFeed.length > BEST_FEED_MAX)
      bestFeed.splice(0, bestFeed.length - BEST_FEED_MAX);
  } catch (err) {
    logError(err, `best feed map ${e.beatmapId}`);
  }
}
