/**
 * What every osu! request goes through: one rate limiter for the whole app
 * (60 requests a minute at the very most), a hard timeout, and network
 * failures turned into retries.
 */
import { config } from "../config.js";
import { RateLimiter, RetryableError } from "./rateLimiter.js";

export const limiter = new RateLimiter(config.apiRpm);

/**
 * fetch that converts NETWORK failures (DNS, dropped connection: "fetch
 * failed") into a RetryableError with the URL: the rate limiter retries with
 * backoff instead of failing outright, and the logged error says on what.
 */
/** Hard deadline on every API request: Node's fetch has none by default,
 * and the limiter runs its jobs ONE at a time, so a single hung connection
 * (Cloudflare stall, network drop mid-request) froze the entire queue and
 * the app looked dead for hours (seen live: 2 h without one DB write). A
 * timed-out request becomes a retryable network error like any other: the
 * limiter backs off and the queue keeps moving. */
const FETCH_TIMEOUT_MS = 30_000;

export async function netFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new RetryableError(`network: ${msg} (${url})`);
  }
}

/** 429 penalty: Retry-After when given, else the 30 s Cloudflare asks for. */
export function retryAfterMs(res: Response): number {
  const ra = Number(res.headers.get("Retry-After"));
  return Number.isFinite(ra) && ra > 0 ? ra * 1000 : 30_000;
}

export class NotFoundError extends Error {}
