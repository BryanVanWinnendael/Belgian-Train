import { gtfsSecondsToEpoch } from '@belgiantrain/shared';
import type { Prediction } from '../engine/engine.js';
import type { ParsedTrip } from '../gtfs/types.js';
import type { StopUpdateInput, TripUpdateInput } from './types.js';

/**
 * GTFS-RT delay propagation: an update applies at its stop and carries forward
 * until the next update. Heuristics are documented in DECISIONS.md.
 */
export function applyTripUpdate(trip: ParsedTrip, update: TripUpdateInput, serviceDate: string): Prediction {
  const stops = trip.stops;
  const skipped = stops.map(() => false);
  const delaysArr = stops.map(() => 0);
  const delaysDep = stops.map(() => 0);
  const matched = new Set<number>();
  const zeroAt = gtfsSecondsToEpoch(serviceDate, 0);

  if (update.scheduleRelationship === 'CANCELED') {
    return {
      stops: stops.map((stop) => ({
        stopId: stop.stopId,
        predArrSec: stop.arrSec,
        predDepSec: stop.depSec,
        skipped: false,
        shapeDist: stop.shapeDist,
      })),
      cancelled: true,
      delaySec: 0,
      delaysSec: delaysDep,
    };
  }

  const match = (candidate: StopUpdateInput): number => {
    if (candidate.stopSequence !== undefined) {
      const index = stops.findIndex((stop, i) => stop.seq === candidate.stopSequence && !matched.has(i));
      if (index >= 0) return index;
    }
    if (candidate.stopId) {
      return stops.findIndex((stop, i) => stop.stopId === candidate.stopId && !matched.has(i));
    }
    return -1;
  };

  const updates: Array<{ index: number; data: StopUpdateInput }> = [];
  for (const candidate of update.stopUpdates) {
    const index = match(candidate);
    if (index >= 0) {
      matched.add(index);
      updates.push({ index, data: candidate });
    }
  }
  updates.sort((a, b) => a.index - b.index);

  let carryArr = 0;
  let carryDep = 0;
  let firstDelay = 0;
  let cursor = 0;
  for (let i = 0; i < stops.length; i += 1) {
    const stop = stops[i]!;
    const next = updates[cursor];
    if (next?.index === i) {
      cursor += 1;
      if (next.data.scheduleRelationship === 'SKIPPED') {
        skipped[i] = true;
      } else if (next.data.scheduleRelationship !== 'NO_DATA') {
        const arr = eventDelay(next.data.arrival, stop.arrSec, zeroAt);
        const dep = eventDelay(next.data.departure, stop.depSec, zeroAt);
        if (arr !== undefined) carryArr = arr;
        if (dep !== undefined) carryDep = dep;
        if (arr !== undefined && dep === undefined) carryDep = arr;
        if (dep !== undefined && arr === undefined) carryArr = dep;
        if (firstDelay === 0) firstDelay = carryDep;
      }
    }
    delaysArr[i] = carryArr;
    delaysDep[i] = carryDep;
  }

  let previousDep = Number.NEGATIVE_INFINITY;
  const predicted = stops.map((stop, i) => {
    let predArr = stop.arrSec + delaysArr[i]!;
    let predDep = stop.depSec + delaysDep[i]!;
    predDep = Math.max(predDep, stop.depSec); // never earlier than scheduled departure
    predArr = Math.max(predArr, previousDep); // times must not decrease along the trip
    predDep = Math.max(predDep, predArr); // departure not before arrival
    previousDep = predDep;
    return {
      stopId: stop.stopId,
      predArrSec: predArr,
      predDepSec: predDep,
      skipped: skipped[i] === true,
      shapeDist: stop.shapeDist,
    };
  });

  return { stops: predicted, cancelled: false, delaySec: firstDelay, delaysSec: delaysDep };
}

function eventDelay(event: { time?: number; delay?: number } | undefined, scheduledSec: number, zeroAt: number): number | undefined {
  if (!event) return undefined;
  if (event.delay !== undefined && event.delay !== null) return event.delay;
  if (event.time !== undefined && event.time !== null) return event.time - zeroAt - scheduledSec;
  return undefined;
}
