import { distanceM, pointAtDistance } from './geo.js';
import type { GeoPoint, SegmentGeometry, TripGeometry, TripSection, TrainView } from './types.js';

/** Concatenate segment geometries into one immutable polyline for the whole trip. */
export function makeTripGeometry(
  tripId: string,
  parts: Array<{ geometry: SegmentGeometry; fromStopId: string; toStopId: string }>,
): TripGeometry {
  const points: GeoPoint[] = [];
  const cumulativeM: number[] = [];
  const sections: TripSection[] = [];
  let offset = 0;
  for (const part of parts) {
    const geometry = part.geometry;
    sections.push({
      startM: offset,
      endM: offset + geometry.lengthM,
      approximate: geometry.approximate,
      fromStopId: part.fromStopId,
      toStopId: part.toStopId,
    });
    geometry.points.forEach((point, index) => {
      // Drop the duplicated joint between consecutive segments.
      if (points.length > 0 && index === 0) return;
      points.push(point);
      cumulativeM.push(offset + (geometry.cumulativeM[index] ?? 0));
    });
    offset += geometry.lengthM;
  }
  return {
    id: tripId,
    tripId,
    points,
    cumulativeM,
    lengthM: offset,
    approximate: sections.some((section) => section.approximate),
    sections,
  };
}

/** Head distance along the trip for a train at `nowMs`. */
export function headDistanceAt(train: TrainView, nowMs: number): number {
  if (train.state === 'AT_STATION' || train.depMs >= train.arrMs) return train.s0Meters;
  const progress = Math.max(0, Math.min(1, (nowMs - train.depMs) / (train.arrMs - train.depMs)));
  return train.s0Meters + (train.s1Meters - train.s0Meters) * progress;
}

export interface CarPlacement {
  /** Centre distance along the trip, clamped to the start of the trip. */
  distanceM: number;
  position: GeoPoint;
  bearing: number;
  lengthM: number;
}

/**
 * Places every car behind the head. Car i is centred at
 * head - (length of all cars in front) - half its own length, so the rear of
 * the train is clamped to the trip start instead of extrapolated backwards.
 */
export function carPlacements(
  trip: TripGeometry,
  headDistance: number,
  lengths: number[],
  gapM = 0.4,
): CarPlacement[] {
  const head = Math.max(0, Math.min(headDistance, trip.lengthM));
  let front = 0;
  return lengths.map((rawLength) => {
    const lengthM = Math.max(0.5, rawLength - gapM);
    const centre = Math.max(0, head - front - lengthM / 2);
    const { point, bearing } = pointAtDistance(trip, centre);
    front += lengthM + gapM;
    return { distanceM: centre, position: point, bearing, lengthM };
  });
}

/** Trip start and head distances, used when a train is dwelling at a stop. */
export function tripLength(trip: TripGeometry): number {
  return trip.lengthM;
}

export function distanceBetweenPoints(a: GeoPoint, b: GeoPoint): number {
  return distanceM(a, b);
}
