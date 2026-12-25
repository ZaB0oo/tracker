/** The osu! API v2 calls the tracker makes. Each one waits its turn in the rate limiter. */
import { config } from "../config.js";
import { forgetAppToken, forgetUserToken, getToken, getUserToken } from "./auth.js";
import { limiter, netFetch, NotFoundError, retryAfterMs } from "./http.js";
import { type Priority, RetryableError } from "./rateLimiter.js";
import type { ApiBeatmap, ApiBeatmapset, BeatmapsetSearchResponse, SoloScore } from "./types.js";

/**
 * A map's COUNTRY leaderboard (country of the connected account), best first.
 * Requires osu!supporter. Empty if the map has no country score.
 */
export async function getCountryTopScores(
  beatmapId: number,
  priority: Priority = "low",
  modeName = "osu"
): Promise<SoloScore[]> {
  return limiter.schedule(async () => {
    const auth = await getUserToken();
    const res = await netFetch(
      `${config.apiBase}/beatmaps/${beatmapId}/scores?mode=${modeName}&type=country`,
      {
        headers: {
          Authorization: `Bearer ${auth}`,
          Accept: "application/json",
          "User-Agent": config.userAgent,
          "x-api-version": config.apiVersion,
        },
      }
    );
    if (res.status === 404) return [];
    if (res.status === 401) {
      forgetUserToken();
      throw new RetryableError("401, refreshing user token");
    }
    if (res.status === 403)
      throw new Error(
        "403 on type=country: country leaderboards require an osu!supporter account"
      );
    if (res.status === 429)
      throw new RetryableError(`429: country LB ${beatmapId}`, retryAfterMs(res));
    if (res.status >= 500) throw new RetryableError(`HTTP ${res.status}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} on country LB ${beatmapId}`);
    const json = (await res.json()) as {
      scores: SoloScore[];
    };
    return json.scores;
  }, priority);
}

/** Authenticated + rate-limited GET. 404 => NotFoundError (map never played, etc.).
 * cost: what osu! bills the call, in requests (see RateLimiter). */
async function apiGet<T>(pathAndQuery: string, priority: Priority, cost = 1): Promise<T> {
  return limiter.schedule(async () => {
    const auth = await getToken();
    const res = await netFetch(`${config.apiBase}${pathAndQuery}`, {
      headers: {
        Authorization: `Bearer ${auth}`,
        Accept: "application/json",
        "User-Agent": config.userAgent,
        "x-api-version": config.apiVersion,
      },
    });
    if (res.status === 404) throw new NotFoundError(pathAndQuery);
    if (res.status === 401) {
      forgetAppToken(); // expired/revoked token -> retry with a fresh one
      throw new RetryableError("401, refreshing token");
    }
    if (res.status === 429)
      // the path names the throttled endpoint in the sync-bar message,
      // essential to tell an API-wide block from a per-endpoint rule
      throw new RetryableError(`429: ${pathAndQuery}`, retryAfterMs(res));
    if (res.status >= 500) throw new RetryableError(`HTTP ${res.status}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${pathAndQuery}`);
    return (await res.json()) as T;
  }, priority, cost);
}

/** The maps I ever played, any mode, fails included, most played first: 100 per page. */
export async function getMostPlayed(
  userId: number,
  offset: number,
  priority: Priority = "low"
): Promise<{ beatmap_id: number }[]> {
  return apiGet(`/users/${userId}/beatmapsets/most_played?limit=100&offset=${offset}`, priority);
}

/**
 * The diffs of these sets I passed in `ruleset`, diff reduction mods (EZ, NF,
 * HT) included. osu! bills it one request per set (RequestCost in osu-web).
 * excludeConverts: native diffs only, otherwise converts played in `ruleset` too.
 */
export async function getBeatmapsPassed(
  userId: number,
  setIds: number[],
  ruleset: number,
  excludeConverts: boolean,
  priority: Priority = "low"
): Promise<number[]> {
  if (setIds.length > 50) throw new Error("50 sets max per request");
  const sets = setIds.map((id) => `beatmapset_ids[]=${id}`).join("&");
  const res = await apiGet<{ beatmaps_passed: { id: number }[] }>(
    `/users/${userId}/beatmaps-passed?${sets}&ruleset_id=${ruleset}&exclude_converts=${excludeConverts}&no_diff_reduction=false`,
    priority,
    setIds.length
  );
  return res.beatmaps_passed.map((b) => b.id);
}

/**
 * My global leaderboard position on a map (GET /beatmaps/{id}/scores/users/{id}).
 * null = genuinely not on the leaderboard (404 / no position); other errors
 * are rethrown so callers never mistake an outage for "unranked".
 */
export async function getUserBeatmapPosition(
  beatmapId: number,
  userId: number,
  priority: Priority = "high",
  modeName = "osu"
): Promise<number | null> {
  try {
    for (let attempt = 1; ; attempt++) {
      const res = await apiGet<{ position?: number | null; score?: unknown }>(
        `/beatmaps/${beatmapId}/scores/users/${userId}?mode=${modeName}`,
        priority
      );
      if (res.position != null) return res.position;
      if (res.score == null) return null; // no score at all: genuinely unranked
      // A 200 that carries the SCORE but no position: osu! could not compute
      // the leaderboard right then (transient on their side). This is NOT
      // "outside the top 100": the endpoint reports the absolute position
      // (#4523 included), so a real drop out of the top 100 still comes back
      // as a number. Treating this null as a result recorded false losses
      // (seen live: two held #29 "dropped" to outside-top-100 in one sweep
      // pass, three seconds apart, Discord announced both). Retry a couple
      // of times through the limiter, then fail so the caller requeues.
      if (attempt >= 3)
        throw new RetryableError(
          `beatmap ${beatmapId}: score present but no position (leaderboard not computed)`
        );
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

/** All my scores on a diff (top score per mods combo, history included). */
export async function getUserBeatmapScores(
  beatmapId: number,
  userId: number,
  priority: Priority = "low",
  rulesetName = "osu" // converts: the played ruleset, not the map's mode
): Promise<SoloScore[]> {
  try {
    const res = await apiGet<{ scores: SoloScore[] }>(
      `/beatmaps/${beatmapId}/scores/users/${userId}/all?ruleset=${rulesetName}`,
      priority
    );
    // beatmap_id missing from the items on this endpoint -> we reinject it
    return res.scores.map((s) => ({ ...s, beatmap_id: beatmapId }));
  } catch (e) {
    if (e instanceof NotFoundError) return [];
    throw e;
  }
}

/** Recent scores (24h window on the API side). */
/** Official "Best performance" list (top plays by pp), pages of 50. */
export async function getBestScores(
  userId: number,
  limit = 50,
  offset = 0,
  modeName = "osu"
): Promise<SoloScore[]> {
  return apiGet<SoloScore[]>(
    `/users/${userId}/scores/best?mode=${modeName}&limit=${limit}&offset=${offset}`,
    "high"
  );
}

export async function getRecentScores(
  userId: number,
  limit = 50,
  offset = 0,
  modeName = "osu"
): Promise<SoloScore[]> {
  return apiGet<SoloScore[]>(
    `/users/${userId}/scores/recent?mode=${modeName}&include_fails=0&limit=${limit}&offset=${offset}`,
    "high"
  );
}

/**
 * Nomod attributes of a CONVERT (std map played in taiko/catch/mania):
 * per-mode star rating and max combo, cached forever in convert_attrs by the
 * caller. null on failure.
 */
export async function getConvertAttrs(
  beatmapId: number,
  rulesetName: string,
  priority: Priority = "low"
): Promise<{ starRating: number | null; maxCombo: number | null } | null> {
  try {
    return await limiter.schedule(async () => {
      const auth = await getToken();
      const res = await netFetch(
        `${config.apiBase}/beatmaps/${beatmapId}/attributes`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${auth}`,
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": config.userAgent,
          },
          body: JSON.stringify({ ruleset: rulesetName }),
        }
      );
      if (!res.ok) throw new Error(`attributes: HTTP ${res.status}`);
      const j = (await res.json()) as {
        attributes?: { star_rating?: number; max_combo?: number };
      };
      return {
        starRating: j.attributes?.star_rating ?? null,
        maxCombo: j.attributes?.max_combo ?? null,
      };
    }, priority);
  } catch {
    return null;
  }
}

/** Batch beatmap lookup (max 50 ids / request), used for max_combo/SR enrichment. */
interface ApiPack {
  tag: string;
  name: string;
  date?: string;
  ruleset_id: number | null;
  url?: string;
}
/** Official pack listing, one page (100/page, cursor-paginated). */
export async function getPacks(
  type: string,
  cursorString: string | null,
  priority: Priority = "low"
): Promise<{ beatmap_packs: ApiPack[]; cursor_string: string | null }> {
  const cursor = cursorString
    ? `&cursor_string=${encodeURIComponent(cursorString)}`
    : "";
  return apiGet(`/beatmaps/packs?type=${type}${cursor}`, priority);
}

/** One pack's beatmapset ids. */
export async function getPackSets(
  tag: string,
  priority: Priority = "low"
): Promise<number[]> {
  const j = await apiGet<{ beatmapsets?: { id: number }[] }>(
    `/beatmaps/packs/${encodeURIComponent(tag)}?legacy_only=0`,
    priority
  );
  return (j.beatmapsets ?? []).map((s) => s.id);
}

/** One score by its (lazer) id, used to resolve a pasted score link/id. */
export async function getScoreById(
  id: number,
  priority: Priority = "high"
): Promise<SoloScore | null> {
  try {
    return await apiGet<SoloScore>(`/scores/${id}`, priority);
  } catch {
    return null;
  }
}

export async function getBeatmapsByIds(
  ids: number[],
  priority: Priority = "low"
): Promise<ApiBeatmap[]> {
  if (ids.length === 0) return [];
  if (ids.length > 50) throw new Error("50 ids max per request");
  const qs = ids.map((id) => `ids[]=${id}`).join("&");
  const res = await apiGet<{ beatmaps: ApiBeatmap[] }>(`/beatmaps?${qs}`, priority);
  return res.beatmaps;
}

/**
 * Direct lookup of a beatmapset by id (with all its diffs).
 * Also works for DMCA sets invisible in the search.
 * null if the set was entirely removed from osu!.
 */
export async function getBeatmapsetById(
  id: number,
  priority: Priority = "low"
): Promise<ApiBeatmapset | null> {
  try {
    return await apiGet<ApiBeatmapset>(
      `/beatmapsets/${id}`,
      priority
    );
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

/** Paginated beatmapset search (catalog via API). s = "ranked" | "loved". */
export async function searchBeatmapsets(
  category: "ranked" | "loved",
  cursorString: string | null,
  priority: Priority = "low",
  sort: "ranked_asc" | "ranked_desc" = "ranked_asc",
  query?: string,
  mode = 0
): Promise<BeatmapsetSearchResponse> {
  const cursor = cursorString
    ? `&cursor_string=${encodeURIComponent(cursorString)}`
    : "";
  const q = query ? `&q=${encodeURIComponent(query)}` : "";
  return apiGet<BeatmapsetSearchResponse>(
    `/beatmapsets/search?m=${mode}&s=${category}&sort=${sort}&nsfw=true${q}${cursor}`,
    priority
  );
}
