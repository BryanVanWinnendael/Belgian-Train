import type { Config } from '../config.js';
import { TokenBucket } from './limiter.js';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface IrailResponse {
  status: number;
  body: unknown;
  cacheControl: string;
}

export class RateLimitedError extends Error {
  constructor() {
    super('iRail rate limit (HTTP 429)');
  }
}

/**
 * The only place that talks to api.irail.be. Every request waits for the shared token
 * bucket, sends the configured User-Agent, and backs off on 429 (`retry-after`).
 * Offline fixtures pass their own fetch and no limiter.
 */
export class IrailClient {
  readonly limiter: TokenBucket | null;
  private readonly fetchImpl: FetchLike;
  private readonly clock: () => number;
  readonly stats = { requests: 0, errors: 0, rateLimited: 0, lastFetchMs: null as number | null };

  constructor(
    private readonly config: Config,
    options: { fetch?: FetchLike; limiter?: TokenBucket | null; clock?: () => number } = {},
  ) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.limiter = options.limiter === undefined ? new TokenBucket(config.iRailMaxRps) : options.limiter;
    this.clock = options.clock ?? Date.now;
  }

  get requestsPerSec(): number {
    return this.limiter?.ratePerSecond ?? 0;
  }

  async get(path: string, params: Record<string, string>): Promise<IrailResponse> {
    await this.limiter?.acquire();
    const base = this.config.iRailBaseUrl.replace(/\/$/, '');
    const query = new URLSearchParams({ ...params, format: 'json', lang: 'en' });
    this.stats.requests += 1;
    let response: Response;
    try {
      response = await this.fetchImpl(`${base}${path}?${query.toString()}`, {
        headers: { 'User-Agent': this.config.iRailUserAgent, Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      this.stats.errors += 1;
      throw error;
    }
    if (response.status === 429) {
      this.stats.rateLimited += 1;
      const retryAfter = Number(response.headers.get('retry-after'));
      this.limiter?.penalize(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5000);
      throw new RateLimitedError();
    }
    const cacheControl = response.headers.get('cache-control') ?? '';
    // Unknown vehicles/stations: a normal answer, not an outage.
    if (response.status === 404 || response.status === 400) {
      this.stats.lastFetchMs = this.clock();
      return { status: response.status, body: null, cacheControl };
    }
    if (!response.ok) {
      this.stats.errors += 1;
      throw new Error(`iRail ${path} returned HTTP ${response.status}`);
    }
    const body: unknown = await response.json();
    this.stats.lastFetchMs = this.clock();
    return { status: response.status, body, cacheControl };
  }
}
