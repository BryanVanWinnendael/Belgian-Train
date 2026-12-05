/** iRail allows 3 requests/s per IP plus 5 burst requests (docs.irail.be, "Request limits"). */
export const IRAIL_MAX_RPS = 3;
export const IRAIL_BURST = 5;

/**
 * One token bucket for every iRail request the process makes (liveboards, vehicles,
 * compositions), so the total never exceeds the configured rate. A 429 blocks the
 * bucket for the retry period before any new token is handed out.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private blockedUntil = 0;

  constructor(
    readonly ratePerSecond: number,
    private readonly capacity = Math.max(1, Math.min(IRAIL_BURST, Math.ceil(ratePerSecond * 2))),
    private readonly clock: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.lastRefill = clock();
  }

  /** Synchronous testable variant: true when one token was available now. */
  tryTake(now = this.clock()): boolean {
    if (now < this.blockedUntil) return false;
    const elapsed = Math.max(0, now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.ratePerSecond);
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  penalize(retryAfterMs: number, now = this.clock()): void {
    this.blockedUntil = Math.max(this.blockedUntil, now + Math.max(0, retryAfterMs));
  }

  get blockedForMs(): number {
    return Math.max(0, this.blockedUntil - this.clock());
  }

  async acquire(): Promise<void> {
    for (;;) {
      const now = this.clock();
      if (this.tryTake(now)) return;
      const wait = Math.max(50, this.blockedUntil - now, (1 / this.ratePerSecond) * 1000);
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 5000)));
    }
  }
}
