import { relevantServiceDates } from '@belgiantrain/shared';
import { serviceActiveOn } from '../gtfs/parse.js';
import type { Schedule } from '../gtfs/types.js';
import type { RtFeedData, StopUpdateInput, TripUpdateInput } from './types.js';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic for a given seed so tests and demos are reproducible. */
export function generateMockFeed(schedule: Schedule, nowMs: number, seed = 1): RtFeedData {
  const random = mulberry32(seed);
  const dates = relevantServiceDates(nowMs);
  const trips = new Map<string, TripUpdateInput>();
  let added = 0;

  for (const date of dates) {
    for (const trip of schedule.trips) {
      if (!serviceActiveOn(schedule, trip.serviceId, date) || trip.stops.length === 0) continue;
      const roll = random();
      const stopUpdates: StopUpdateInput[] = [];
      if (roll < 0.03) {
        trips.set(trip.id, { tripId: trip.id, startDate: date, scheduleRelationship: 'CANCELED', stopUpdates });
        continue;
      }
      const index = Math.floor(random() * trip.stops.length);
      const delay = Math.round((random() * 10 - 1) * 60); // -60s .. +540s
      stopUpdates.push({
        stopSequence: trip.stops[index]!.seq,
        arrival: { delay },
        departure: { delay },
      });
      if (trip.stops.length > 2 && random() < 0.05) {
        const skipIndex = (index + 1) % trip.stops.length;
        stopUpdates.push({ stopSequence: trip.stops[skipIndex]!.seq, scheduleRelationship: 'SKIPPED' });
      }
      trips.set(trip.id, { tripId: trip.id, startDate: date, stopUpdates });
    }
  }

  // Simulate one ADDED trip; it cannot be matched to the static feed and must be counted, not crash.
  if (random() < 0.5) {
    added += 1;
    trips.set(`ADDED-${seed}`, { tripId: `ADDED-${seed}`, scheduleRelationship: 'ADDED', stopUpdates: [] });
  }
  return { fetchedAtMs: nowMs, trips, unmatched: 0, added };
}
