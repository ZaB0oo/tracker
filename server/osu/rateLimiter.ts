/**
 * Global rate limiter for the osu! API.
 *
 * - Max rate: `rpm` requests/minute, smoothed (min interval = 60000/rpm ms).
 *   Never any burst: this is the strict reading of the "60/min" terms of use.
 * - Two priority levels: "high" (polling of new scores) always goes before
 *   "low" (backfill).
 * - Cost: a request osu! bills as N (beatmaps-passed: one per set asked)
 *   holds the next start back N intervals, like osu!'s own throttle does.
 * - Backoff: on 429 we honor Retry-After (otherwise exponential backoff), on
 *   5xx/network exponential backoff with jitter, max `maxRetries` attempts.
 */

export type Priority = "high" | "low";

interface Job<T> {
  run: () => Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
  cost: number;
}

export class RetryableError extends Error {
  constructor(message: string, public retryAfterMs?: number) {
    super(message);
  }
}

export class RateLimiter {
  private high: Job<unknown>[] = [];
  private low: Job<unknown>[] = [];
  private running = false;
  private lastStart = 0;
  private lastCost = 1;
  private penaltyUntil = 0;
  private _minIntervalMs: number;
  /** Observer of retryable failures: lets the UI say "throttled, waiting Ns"
   * instead of looking dead while every request sits out a 429 penalty. */
  onBackoff: ((waitMs: number, reason: string) => void) | null = null;
  /**
   * Adaptive slowdown. Cloudflare's 1015 window can sit FAR below the
   * configured rate (IP reputation, the game's traffic on the same IP…):
   * resuming at full speed after each 30 s penalty just re-triggered the
   * block every ~40 s. Each 429 doubles the request spacing (up to x16),
   * each success decays it ~5 %, the pace settles just under whatever the
   * other side currently tolerates, then drifts back to the configured rate.
   */
  private slowFactor = 1;

  /** Current pace with the adaptive slowdown applied (~req/min). */
  get effectiveRpm(): number {
    return Math.max(1, Math.round(60_000 / (this._minIntervalMs * this.slowFactor)));
  }

  constructor(
    rpm: number,
    private maxRetries = 8,
    private now: () => number = Date.now,
    private sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms))
  ) {
    // 60 req/min is the documented osu! limit: hard ceiling, no override
    this._minIntervalMs = Math.ceil(60_000 / Math.min(rpm, 60));
  }

  get queueSizes() {
    return { high: this.high.length, low: this.low.length };
  }

  schedule<T>(fn: () => Promise<T>, priority: Priority = "low", cost = 1): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job: Job<T> = { run: () => this.withRetries(fn, cost), resolve, reject, cost };
      (priority === "high" ? this.high : this.low).push(job as Job<unknown>);
      void this.pump();
    });
  }

  private async withRetries<T>(fn: () => Promise<T>, cost: number): Promise<T> {
    let attempt = 0;
    // The loop runs INSIDE the job's slot: retries go back through the global rate.
    for (;;) {
      try {
        const r = await fn();
        // slow decay on purpose: ramping back too fast re-trips the block
        // (double back in ~35 requests, not 14)
        this.slowFactor = Math.max(1, this.slowFactor * 0.98);
        return r;
      } catch (e) {
        attempt++;
        if (!(e instanceof RetryableError) || attempt > this.maxRetries) throw e;
        // An explicit, substantial Retry-After is the server saying exactly
        // when to come back: honoring the wait IS the compliance, and
        // doubling the pace penalty on top only crippled the queue for
        // minutes after the window cleared. The adaptive slowdown stays
        // for the rapid-fire 429s WITHOUT honest guidance (Cloudflare
        // 1015), where resuming at full speed re-triggered the block
        // every ~40 s.
        if (
          e.message.includes("429") &&
          !(e.retryAfterMs != null && e.retryAfterMs >= 60_000)
        )
          this.slowFactor = Math.min(this.slowFactor * 2, 16);
        const backoff =
          e.retryAfterMs ??
          Math.min(60_000, 1000 * 2 ** attempt) + Math.random() * 500;
        this.penaltyUntil = Math.max(this.penaltyUntil, this.now() + backoff);
        this.onBackoff?.(backoff, e.message);
        await this.waitForSlot(cost); // a retry is billed again
      }
    }
  }

  private async waitForSlot(cost: number): Promise<void> {
    for (;;) {
      const now = this.now();
      const next = Math.max(
        this.lastStart + this._minIntervalMs * this.slowFactor * this.lastCost,
        this.penaltyUntil
      );
      if (now >= next) {
        this.lastStart = now;
        this.lastCost = cost;
        return;
      }
      await this.sleep(next - now);
    }
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const job = this.high.shift() ?? this.low.shift();
        if (!job) break;
        await this.waitForSlot(job.cost);
        try {
          job.resolve(await job.run());
        } catch (e) {
          job.reject(e);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
