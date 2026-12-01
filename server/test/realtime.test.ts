import { readFile } from 'node:fs/promises';
import bindings from 'gtfs-realtime-bindings';
import { describe, expect, it } from 'vitest';
import { gtfsSecondsToEpoch, gtfsTimeToEpoch } from '@belgiantrain/shared';
import { loadConfig } from '../src/config.js';
import { parseGtfsZip } from '../src/gtfs/parse.js';
import { applyTripUpdate } from '../src/realtime/propagate.js';
import { generateMockFeed } from '../src/realtime/mock.js';
import { RealtimeStore, decodeTripUpdates, readTripUpdates } from '../src/realtime/poller.js';
import type { TripUpdateInput } from '../src/realtime/types.js';

async function fixtureTrip() {
  const schedule = await parseGtfsZip(await readFile('fixtures/gtfs.zip'));
  return { schedule, trip: schedule.tripsById.get('IC3033')! };
}

const date = '2026-06-16';
const update = (stopUpdates: TripUpdateInput['stopUpdates'], scheduleRelationship?: TripUpdateInput['scheduleRelationship']): TripUpdateInput => ({
  tripId: 'IC3033',
  startDate: date,
  scheduleRelationship,
  stopUpdates,
});

describe('GTFS-RT delay propagation', () => {
  it('carries a delay forward until the next update', async () => {
    const { trip } = await fixtureTrip();
    const result = applyTripUpdate(
      trip,
      update([{ stopSequence: 2, arrival: { delay: 300 }, departure: { delay: 300 } }]),
      date,
    );
    expect(result.stops[0]).toMatchObject({ predArrSec: 8 * 3600, predDepSec: 8 * 3600 });
    expect(result.stops[1]?.predDepSec).toBe(8 * 3600 + 9 * 60 + 300);
    expect(result.stops[2]?.predArrSec).toBe(8 * 3600 + 30 * 60 + 300);
    expect(result.delaySec).toBe(300);
    expect(result.delaysSec).toEqual([0, 300, 300]);
  });

  it('accepts absolute time as well as delay', async () => {
    const { trip } = await fixtureTrip();
    const absolute = gtfsSecondsToEpoch(date, trip.stops[1]!.arrSec) + 120;
    const result = applyTripUpdate(trip, update([{ stopSequence: 2, arrival: { time: absolute } }]), date);
    expect(result.stops[1]?.predArrSec).toBe(trip.stops[1]!.arrSec + 120);
    expect(result.stops[1]?.predDepSec).toBe(trip.stops[1]!.depSec + 120);
  });

  it('skips stops and cancels trips', async () => {
    const { trip } = await fixtureTrip();
    const skipped = applyTripUpdate(trip, update([{ stopSequence: 2, scheduleRelationship: 'SKIPPED' }]), date);
    expect(skipped.stops[1]?.skipped).toBe(true);
    const cancelled = applyTripUpdate(trip, update([], 'CANCELED'), date);
    expect(cancelled.cancelled).toBe(true);
  });

  it('treats NO_DATA as schedule and ignores unmatched stops', async () => {
    const { trip } = await fixtureTrip();
    const result = applyTripUpdate(
      trip,
      update([
        { stopSequence: 999, departure: { delay: 999 } },
        { stopId: 'BRN', scheduleRelationship: 'NO_DATA', departure: { delay: 999 } },
      ]),
      date,
    );
    expect(result.stops[1]?.predDepSec).toBe(trip.stops[1]!.depSec);
    expect(result.delaySec).toBe(0);
  });

  it('enforces the sanity rules', async () => {
    const { trip } = await fixtureTrip();
    const result = applyTripUpdate(
      trip,
      update([{ stopSequence: 2, arrival: { delay: -3600 }, departure: { delay: -7200 } }]),
      date,
    );
    expect(result.stops[1]!.predDepSec).toBeGreaterThanOrEqual(trip.stops[1]!.depSec);
    expect(result.stops[1]!.predDepSec).toBeGreaterThanOrEqual(result.stops[1]!.predArrSec!);
    for (let i = 1; i < result.stops.length; i += 1) {
      expect(result.stops[i]!.predArrSec).toBeGreaterThanOrEqual(result.stops[i - 1]!.predDepSec!);
    }
  });

  it('reads the scripted fixture feed', async () => {
    const raw = JSON.parse(await readFile('fixtures/trip-updates.json', 'utf8')) as TripUpdateInput[];
    const { schedule, trip } = await fixtureTrip();
    const byId = new Map(raw.map((item) => [item.tripId, item]));
    const result = applyTripUpdate(trip, byId.get('IC3033')!, date);
    expect(result.stops[2]?.skipped).toBe(true);
    expect(result.delaySec).toBe(420);
    expect(schedule.tripsById.has('UNKNOWN-1')).toBe(false);
  });
});

describe('mock realtime', () => {
  it('is deterministic for a seed and produces plausible delays', async () => {
    const schedule = await parseGtfsZip(await readFile('fixtures/gtfs.zip'));
    const now = gtfsTimeToEpoch(date, '08:15:00') * 1000;
    const first = generateMockFeed(schedule, now, 42);
    const second = generateMockFeed(schedule, now, 42);
    expect([...first.trips.keys()]).toEqual([...second.trips.keys()]);
    expect(first.trips.size).toBeGreaterThan(0);
    const delays = [...first.trips.values()]
      .flatMap((trip) => trip.stopUpdates)
      .map((stop) => stop.departure?.delay ?? 0);
    expect(delays.every((delay) => delay >= -60 && delay <= 540)).toBe(true);
  });
});

describe('realtime store robustness', () => {
  const config = () => loadConfig({ GTFS_STATIC_PATH: 'fixtures/gtfs.zip', RT_POLL_INTERVAL_SEC: '30' });

  it('keeps the last good feed on HTTP errors and reports staleness', async () => {
    const schedule = await parseGtfsZip(await readFile('fixtures/gtfs.zip'));
    const store = new RealtimeStore({ ...config(), mockRealtime: true }, () => schedule, () => undefined);
    await store.poll(1000);
    expect(store.statusAt(1000).stale).toBe(false);
    const future = 1000 + 10 * 60_000;
    await store.poll(future, (async () => new Response('', { status: 429 })) as typeof fetch);
    expect(store.statusAt(future).lastFetchMs).toBe(future); // mock poll succeeded
    const live = new RealtimeStore({ ...config(), mockRealtime: false, rtTripUpdatesUrl: 'https://example.test/rt' }, () => schedule, () => undefined);
    await live.poll(1000, (async () => new Response('', { status: 403 })) as typeof fetch);
    expect(live.statusAt(1000 + 10 * 60_000).stale).toBe(true);
    expect(live.status.lastFetchMs).toBeNull();
  });

  it('survives malformed protobuf', () => {
    expect(() => decodeTripUpdates(new Uint8Array([0xff, 0xff, 0xff]))).toThrow();
  });

  it('decodes a protobuf trip update', async () => {
    const { schedule, trip } = await fixtureTrip();
    const protobuf = bindings as unknown as {
      transit_realtime: { FeedMessage: { encode(message: unknown): { finish(): Uint8Array } } };
    };
    const bytes = protobuf.transit_realtime.FeedMessage.encode({
      header: { gtfsRealtimeVersion: '2.0', timestamp: 100 },
      entity: [
        {
          id: '1',
          tripUpdate: {
            trip: { tripId: 'IC3033', startDate: '20260616' },
            stopTimeUpdate: [{ stopSequence: 2, departure: { delay: 120 } }],
          },
        },
      ],
    }).finish();
    const updates = readTripUpdates(decodeTripUpdates(bytes));
    expect(updates[0]?.tripId).toBe('IC3033');
    expect(updates[0]?.stopUpdates[0]?.departure?.delay).toBe(120);
    const store = new RealtimeStore(
      { ...config(), mockRealtime: false, rtTripUpdatesUrl: 'https://example.test/rt' },
      () => schedule,
      () => undefined,
    );
    expect(store.predictionFor(trip, date).delaySec).toBe(0); // no feed fetched yet
  });
});
