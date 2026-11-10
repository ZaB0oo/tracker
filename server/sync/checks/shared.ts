/**
 * The /beatmaps/{id}/scores endpoints have their OWN, much stricter
 * Cloudflare rule (~15-20 req/min tolerated in practice, on an hour-scale
 * bucket): running the sweeps at the full API rate tripped it every minute,
 * and each 429 slowed every other task through the global penalty. The
 * background sweeps therefore space their leaderboard checks, a shared gate,
 * as the country and global sweeps hit the same endpoint class. 12/min is
 * plenty: re-checking 20k held #1s every 48 h needs ~7/min on average.
 * Immediate post-score checks (1-2 maps) stay unspaced.
 */
const LB_SWEEP_SPACING_MS = 5000;

let lastLbSweepAt = 0;

export async function lbSweepGate(): Promise<void> {
  const wait = lastLbSweepAt + LB_SWEEP_SPACING_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastLbSweepAt = Date.now();
}

/**
 * Default age (hours) before a held country #1 / held global top-100 is
 * re-checked: 7 days. The re-checks are ~90 % of the app's API traffic (one
 * leaderboard request per held map per cycle, tens of thousands of maps for
 * a completionist), and osu! counts the TOTAL number of requests, not the
 * rate. At 48 h that was ~25k requests a day per install. Own new bests are
 * still checked immediately; only snipes by others wait up to the delay.
 * Configurable per install in the settings.
 */
export const DEFAULT_RECHECK_HOURS = 7 * 24;

// Belt counter shared by both check functions: an empty leaderboard answer
// on a held state requeues the map, until the BELT_MAX-th consecutive empty
// answer, which parks it: the check is stamped with the held state kept (no false loss, no
// phantom snipe) and the stale-held requeue retries after the configured
// delay. ponytail: in-memory, resets on restart; a durably delisted map
// keeps its held state until then, a "delisted" event would be the upgrade.
export const BELT_MAX = 5;

export const beltHits = new Map<string, number>();

/** true = requeue again, false = give up for now */
export function beltHit(key: string): boolean {
  const n = (beltHits.get(key) ?? 0) + 1;
  if (n < BELT_MAX) {
    beltHits.set(key, n);
    return true;
  }
  beltHits.delete(key);
  return false;
}
