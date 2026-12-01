import bindings from 'gtfs-realtime-bindings';
import type { FeedMode } from '@belgiantrain/shared';
import type { Config } from '../config.js';
import { scheduledPrediction, type Prediction } from '../engine/engine.js';
import type { ParsedTrip, Schedule } from '../gtfs/types.js';
import { generateMockFeed } from './mock.js';
import { applyTripUpdate } from './propagate.js';
import type { RtFeedData, ScheduleRelationship, StopRelationship, TripUpdateInput } from './types.js';

interface DecodedEvent {
  time?: number | { toString(): string } | null;
  delay?: number | { toString(): string } | null;
}

interface DecodedStopUpdate {
  stopId?: string | null;
  stopSequence?: number | { toString(): string } | null;
  scheduleRelationship?: number | null;
  arrival?: DecodedEvent | null;
  departure?: DecodedEvent | null;
}

interface DecodedTripUpdate {
  trip?: { tripId?: string | null; startDate?: string | null; scheduleRelationship?: number | null } | null;
  stopTimeUpdate?: DecodedStopUpdate[] | null;
}

interface DecodedFeed {
  entity?: Array<{ tripUpdate?: DecodedTripUpdate | null }> | null;
}

const FeedMessage = (
  bindings as unknown as { transit_realtime: { FeedMessage: { decode(input: Uint8Array): DecodedFeed } } }
).transit_realtime.FeedMessage;

const TRIP_RELATIONSHIPS: ScheduleRelationship[] = ['SCHEDULED', 'ADDED', 'UNSCHEDULED', 'CANCELED', 'REPLACEMENT'];
const STOP_RELATIONSHIPS: StopRelationship[] = ['SCHEDULED', 'SKIPPED', 'NO_DATA'];
const asNumber = (value: unknown): number | undefined => {
  if (value === undefined || value === null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export function decodeTripUpdates(bytes: Uint8Array): DecodedFeed {
  return FeedMessage.decode(bytes);
}

export function readTripUpdates(feed: DecodedFeed): TripUpdateInput[] {
  const result: TripUpdateInput[] = [];
  for (const entity of feed.entity ?? []) {
    const update = entity.tripUpdate;
    const tripId = update?.trip?.tripId;
    if (!update || !tripId) continue;
    result.push({
      tripId,
      startDate: update.trip?.startDate ?? undefined,
      scheduleRelationship: TRIP_RELATIONSHIPS[update.trip?.scheduleRelationship ?? 0] ?? 'SCHEDULED',
      stopUpdates: (update.stopTimeUpdate ?? []).map((stop) => ({
        stopId: stop.stopId ?? undefined,
        stopSequence: asNumber(stop.stopSequence),
        scheduleRelationship: STOP_RELATIONSHIPS[stop.scheduleRelationship ?? 0] ?? 'SCHEDULED',
        arrival: {
          time: asNumber(stop.arrival?.time),
          delay: asNumber(stop.arrival?.delay),
        },
        departure: {
          time: asNumber(stop.departure?.time),
          delay: asNumber(stop.departure?.delay),
        },
      })),
    });
  }
  return result;
}

export class RealtimeStore {
  readonly mode: FeedMode;
  private data: RtFeedData | null = null;
  private lastFetchMs: number | null = null;
  private lastModified: string | null = null;
  private backoffMs = 1000;
  private errors = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly config: Config,
    private readonly getSchedule: () => Schedule,
    private readonly log: (message: string) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.mode = config.mockRealtime ? 'mock' : config.rtTripUpdatesUrl ? 'live' : 'schedule-only';
  }

  start(): void {
    if (this.mode === 'schedule-only') return;
    this.scheduleNext(0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  private scheduleNext(delayMs: number): void {
    this.timer = setTimeout(() => {
      void this.poll().then(() =>
        this.scheduleNext(this.errors > 0 ? this.backoffMs : this.config.rtPollIntervalSec * 1000),
      );
    }, delayMs);
    this.timer.unref();
  }

  async poll(nowMs: number = this.now(), fetchImpl: typeof fetch = fetch): Promise<void> {
    try {
      if (this.mode === 'mock') {
        this.data = generateMockFeed(this.getSchedule(), nowMs, Math.floor(nowMs / (this.config.rtPollIntervalSec * 1000)));
      } else if (this.mode === 'live') {
        await this.fetchLive(fetchImpl);
      } else {
        return;
      }
      this.errors = 0;
      this.backoffMs = 1000;
      this.lastFetchMs = nowMs;
    } catch (error) {
      this.errors += 1;
      this.backoffMs = Math.min(this.backoffMs * 2, 120_000);
      this.log(`realtime poll failed (${this.errors}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async fetchLive(fetchImpl: typeof fetch): Promise<void> {
    const headers: Record<string, string> = {};
    if (this.config.apiKey) headers['Ocp-Apim-Subscription-Key'] = this.config.apiKey;
    if (this.lastModified) headers['If-Modified-Since'] = this.lastModified;
    const response = await fetchImpl(this.config.rtTripUpdatesUrl, { headers });
    if (response.status === 304) return; // data unchanged; lastFetchMs still refreshed
    if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500) {
      throw new Error(`GTFS-RT returned HTTP ${response.status}`);
    }
    if (!response.ok) throw new Error(`GTFS-RT returned HTTP ${response.status}`);
    const updates = readTripUpdates(decodeTripUpdates(new Uint8Array(await response.arrayBuffer())));
    const schedule = this.getSchedule();
    const trips = new Map<string, TripUpdateInput>();
    let unmatched = 0;
    let added = 0;
    for (const update of updates) {
      if (update.scheduleRelationship === 'ADDED' || !schedule.tripsById.has(update.tripId)) {
        unmatched += 1;
        if (update.scheduleRelationship === 'ADDED') added += 1;
        continue;
      }
      trips.set(update.tripId, update);
    }
    this.lastModified = response.headers.get('last-modified') ?? this.lastModified;
    this.data = { fetchedAtMs: Date.now(), trips, unmatched, added };
    this.log(`realtime feed: ${trips.size} trip updates, ${unmatched} unmatched`);
  }

  predictionFor(trip: ParsedTrip, serviceDate: string): Prediction {
    const update = this.data?.trips.get(trip.id);
    if (!update || (update.startDate && update.startDate !== serviceDate)) return scheduledPrediction(trip);
    return applyTripUpdate(trip, update, serviceDate);
  }

  statusAt(nowMs: number = this.now()): { lastFetchMs: number | null; ageSec: number | null; stale: boolean; unmatched: number } {
    const ageSec = this.lastFetchMs === null ? null : Math.max(0, (nowMs - this.lastFetchMs) / 1000);
    const threshold = Math.max(90, this.config.rtPollIntervalSec * 3);
    return {
      lastFetchMs: this.lastFetchMs,
      ageSec,
      stale: this.mode !== 'schedule-only' && (ageSec === null || ageSec > threshold),
      unmatched: this.data?.unmatched ?? 0,
    };
  }

  get status(): { lastFetchMs: number | null; ageSec: number | null; stale: boolean; unmatched: number } {
    return this.statusAt();
  }
}
