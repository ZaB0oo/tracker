export interface ProfileStats {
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
  join_date: string;
  supporter: boolean;
}

/** osu!'s Daily Challenge stats, straight from the profile */
export interface DailyChallenge {
  playcount: number;
  daily_current: number;
  daily_best: number;
  weekly_current: number;
  weekly_best: number;
  top10p: number;
  top50p: number;
}

export interface AuthStatus {
  connected: boolean;
  profile: {
    username: string;
    avatar_url: string;
    country_code?: string;
    stats?: ProfileStats;
    daily_challenge?: DailyChallenge | null;
  } | null;
}

/** ruleset: the returned profile stats (pp, ranks, accuracy…) are per mode. */
export async function fetchAuthStatus(ruleset = 0): Promise<AuthStatus> {
  const res = await fetch(`/api/auth/status?ruleset=${ruleset}`);
  if (!res.ok) throw new Error(`auth: HTTP ${res.status}`);
  return res.json();
}

export async function postLogout(): Promise<void> {
  await fetch("/api/auth/logout", { method: "POST" });
}

/** Banner + avatar proxied as data URLs (embeddable in the share-card SVG). */
export async function fetchProfileImages(): Promise<{
  avatar: string | null;
  cover: string | null;
}> {
  const res = await fetch("/api/profile-images");
  if (!res.ok) return { avatar: null, cover: null };
  return res.json();
}
