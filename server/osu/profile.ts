/** The connected account's profile, stored per mode for the stat tiles and the share card. */
import { config } from "../config.js";
import { getState, setState } from "../db/db.js";
import { rulesetDef } from "../logic/rulesets.js";
import { forgetUserToken, getUserToken } from "./auth.js";
import { limiter, netFetch } from "./http.js";

/** osu! profile stats used by the share card (subset of GET /me statistics). */
interface ProfileStats {
  play_count: number;
  play_time: number; // seconds
  total_hits: number;
  level: number;
  medals: number;
  global_rank: number | null;
  country_rank: number | null;
  pp: number;
  accuracy: number; // hit accuracy in percent
  ranked_score: number;
  total_score: number;
  followers: number;
  join_date: string; // ISO
  supporter: boolean;
}

/** Connected account profile (username, avatar, country, stats), via GET /me. */
/**
 * Profile of the connected account. `mode` (osu/taiko/fruits/mania) selects the
 * ruleset the `statistics` belong to, /me alone answers for the account's
 * default mode only, which would put osu! pp on a mania card.
 */
export async function fetchUserProfile(mode?: string): Promise<{
  username: string;
  avatar_url: string;
  cover_url: string;
  country_code: string;
  stats: ProfileStats;
  daily_challenge: DailyChallenge | null;
} | null> {
  return limiter.schedule(async () => {
    const auth = await getUserToken();
    const res = await netFetch(`${config.apiBase}/me${mode ? `/${mode}` : ""}`, {
      headers: {
        Authorization: `Bearer ${auth}`,
        Accept: "application/json",
        "User-Agent": config.userAgent,
      },
    });
    if (!res.ok) throw new Error(`GET /me${mode ? `/${mode}` : ""}: HTTP ${res.status}`);
    const j = (await res.json()) as {
      username: string;
      avatar_url: string;
      cover_url?: string;
      cover?: { url?: string; custom_url?: string };
      country_code?: string;
      country?: { code?: string };
      statistics?: {
        play_count?: number;
        play_time?: number;
        total_hits?: number;
        level?: { current?: number };
        global_rank?: number | null;
        country_rank?: number | null;
        pp?: number;
        hit_accuracy?: number;
        ranked_score?: number;
        total_score?: number;
      };
      user_achievements?: unknown[];
      follower_count?: number;
      join_date?: string;
      is_supporter?: boolean;
      daily_challenge_user_stats?: {
        playcount?: number;
        daily_streak_current?: number;
        daily_streak_best?: number;
        weekly_streak_current?: number;
        weekly_streak_best?: number;
        top_10p_placements?: number;
        top_50p_placements?: number;
      };
    };
    return {
      username: j.username,
      avatar_url: j.avatar_url,
      cover_url: j.cover_url ?? j.cover?.custom_url ?? j.cover?.url ?? "",
      country_code: j.country_code ?? j.country?.code ?? "",
      stats: {
        play_count: j.statistics?.play_count ?? 0,
        play_time: j.statistics?.play_time ?? 0,
        total_hits: j.statistics?.total_hits ?? 0,
        level: j.statistics?.level?.current ?? 0,
        medals: j.user_achievements?.length ?? 0,
        global_rank: j.statistics?.global_rank ?? null,
        country_rank: j.statistics?.country_rank ?? null,
        pp: j.statistics?.pp ?? 0,
        accuracy: j.statistics?.hit_accuracy ?? 0,
        ranked_score: j.statistics?.ranked_score ?? 0,
        total_score: j.statistics?.total_score ?? 0,
        followers: j.follower_count ?? 0,
        join_date: j.join_date ?? "",
        supporter: j.is_supporter ?? false,
      },
      // account-wide (the API repeats it identically for every mode)
      daily_challenge: j.daily_challenge_user_stats
        ? {
            playcount: j.daily_challenge_user_stats.playcount ?? 0,
            daily_current: j.daily_challenge_user_stats.daily_streak_current ?? 0,
            daily_best: j.daily_challenge_user_stats.daily_streak_best ?? 0,
            weekly_current: j.daily_challenge_user_stats.weekly_streak_current ?? 0,
            weekly_best: j.daily_challenge_user_stats.weekly_streak_best ?? 0,
            top10p: j.daily_challenge_user_stats.top_10p_placements ?? 0,
            top50p: j.daily_challenge_user_stats.top_50p_placements ?? 0,
          }
        : null,
    };
  }, "high");
}

/** osu!'s Daily Challenge stats, straight from the profile. */
interface DailyChallenge {
  playcount: number;
  daily_current: number;
  daily_best: number;
  weekly_current: number;
  weekly_best: number;
  top10p: number;
  top50p: number;
}

/** Stored user_profile JSON, the fields the app reads from it. */
export interface StoredProfile {
  /** when this copy was fetched from the API (drives the 1h refresh) */
  fetched_at?: string;
  username?: string;
  avatar_url?: string;
  cover_url?: string;
  country_code?: string;
  stats?: {
    pp?: number;
    global_rank?: number | null;
    country_rank?: number | null;
    join_date?: string;
  };
  daily_challenge?: DailyChallenge | null;
}

/** Profile of the connected account (null if absent or malformed). */
/** State key of the cached profile: std keeps the historical key. */
export function profileKey(ruleset = 0): string {
  return ruleset === 0 ? "user_profile" : `user_profile_m${ruleset}`;
}

export function getStoredProfile(ruleset = 0): StoredProfile | null {
  try {
    return JSON.parse(getState(profileKey(ruleset)) || "null") as StoredProfile | null;
  } catch {
    return null;
  }
}

/** Country code of the connected account, read from the stored profile. */
export function getStoredCountryCode(): string | null {
  return getStoredProfile()?.country_code || null;
}

// one in-flight refresh per ruleset: the auth route and the poll can both
// ask at once, a second concurrent call is a no-op
const profileRefreshInFlight = new Set<number>();

/**
 * Fetches the connected profile for the mode and stores it, freshness
 * stamped. Failures leave the stored profile as it was (the auth route's
 * staleness check retries on its next hit). Requires a connected account.
 */
export async function refreshStoredProfile(ruleset = 0): Promise<void> {
  if (profileRefreshInFlight.has(ruleset)) return;
  profileRefreshInFlight.add(ruleset);
  try {
    const p = await fetchUserProfile(
      ruleset === 0 ? undefined : rulesetDef(ruleset).apiName
    );
    if (p)
      setState(
        profileKey(ruleset),
        JSON.stringify({ ...p, fetched_at: new Date().toISOString() })
      );
  } catch {
    /* keep the stale copy */
  } finally {
    profileRefreshInFlight.delete(ruleset);
  }
}

/** Log out of the account: forgets refresh token and profile. */
export function logoutUser(): void {
  forgetUserToken();
  setState("user_refresh_token", "");
  // every mode's cached profile, not just std's
  for (const r of [0, 1, 2, 3]) setState(profileKey(r), "");
}
