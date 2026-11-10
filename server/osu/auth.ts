/**
 * The two OAuth tokens: the app's own (client credentials) for everything
 * public, and the user's (authorization code), needed only by the country
 * leaderboards.
 */
import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { getState, setState } from "../db/db.js";
import { netFetch, retryAfterMs } from "./http.js";
import { RetryableError } from "./rateLimiter.js";

/** Call after an OAuth client change: forgets all tokens. */
export function resetAuthTokens(): void {
  token = null;
  userToken = null;
}

let token: { value: string; expiresAt: number } | null = null;

/** Drops the cached app token: the next request asks for a fresh one. */
export function forgetAppToken(): void {
  token = null;
}

export async function getToken(): Promise<string> {
  if (token && Date.now() < token.expiresAt - 60_000) return token.value;
  const res = await netFetch(config.oauthTokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": config.userAgent,
    },
    body: JSON.stringify({
      client_id: config.osuClientId,
      client_secret: config.osuClientSecret,
      grant_type: "client_credentials",
      scope: "public",
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    // 429 here is usually Cloudflare (error 1015) blocking the whole zone:
    // honor Retry-After (30 s typically), the exponential backoff alone
    // retried too fast and kept the block alive
    if (res.status === 429)
      throw new RetryableError(`oauth 429: ${body}`, retryAfterMs(res));
    if (res.status >= 500)
      throw new RetryableError(`oauth ${res.status}: ${body}`);
    throw new Error(
      `OAuth failed (${res.status}): check OSU_CLIENT_ID/OSU_CLIENT_SECRET in .env: ${body}`
    );
  }
  const json = (await res.json()) as { access_token: string; expires_in: number };
  token = {
    value: json.access_token,
    expiresAt: Date.now() + json.expires_in * 1000,
  };
  return token.value;
}

// Required ONLY for country leaderboards (type=country), which require a
// connected osu!supporter account. Everything else keeps client credentials.

let userToken: { value: string; expiresAt: number } | null = null;

/** Drops the cached user token: the next country request refreshes it. */
export function forgetUserToken(): void {
  userToken = null;
}

// A random state, checked by the callback: without it a crafted callback URL
// could link a stranger's osu! account to the tracker.
export function getAuthorizeUrl(): string {
  const state = randomBytes(16).toString("hex");
  setState("oauth_state", state);
  const p = new URLSearchParams({
    client_id: config.osuClientId,
    redirect_uri: config.authRedirectUri,
    response_type: "code",
    scope: "public identify",
    state,
  });
  return `https://osu.ppy.sh/oauth/authorize?${p.toString()}`;
}

export function isUserConnected(): boolean {
  return Boolean(getState("user_refresh_token"));
}

async function userTokenRequest(body: Record<string, string>): Promise<void> {
  const res = await netFetch(config.oauthTokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": config.userAgent,
    },
    body: JSON.stringify({
      client_id: config.osuClientId,
      client_secret: config.osuClientSecret,
      ...body,
    }),
  });
  if (!res.ok) {
    const txt = await res.text();
    if (res.status === 401) setState("user_refresh_token", "");
    // 429 here is Cloudflare guarding the oauth endpoint (its strictest
    // rule): it MUST back off like any API request, a plain error made the
    // country sweep re-attempt the refresh on every map, which kept the
    // block alive at any request rate.
    if (res.status === 429)
      throw new RetryableError(`user oauth 429: ${txt}`, retryAfterMs(res));
    if (res.status >= 500) throw new RetryableError(`user oauth ${res.status}`);
    throw new Error(`User OAuth (${res.status}): ${txt}`);
  }
  const json = (await res.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };
  userToken = {
    value: json.access_token,
    expiresAt: Date.now() + json.expires_in * 1000,
  };
  setState("user_refresh_token", json.refresh_token);
}

export async function exchangeAuthCode(code: string): Promise<void> {
  await userTokenRequest({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.authRedirectUri,
  });
}

let userTokenFailedAt = 0;

export async function getUserToken(): Promise<string> {
  if (userToken && Date.now() < userToken.expiresAt - 60_000)
    return userToken.value;
  const refresh = getState("user_refresh_token");
  if (!refresh)
    throw new Error(
      `osu! account not connected: open http://localhost:${config.port}/api/auth/login`
    );
  // After a failed refresh, do NOT re-attempt for every queued map: one try
  // per cooldown window. The sweep stops on this error and the periodic tick
  // retries later.
  if (Date.now() - userTokenFailedAt < 5 * 60_000)
    throw new Error(
      "user token refresh failed recently: backing off, auto-retry in a few minutes"
    );
  try {
    await userTokenRequest({ grant_type: "refresh_token", refresh_token: refresh });
  } catch (e) {
    userTokenFailedAt = Date.now();
    throw e;
  }
  return userToken!.value;
}
