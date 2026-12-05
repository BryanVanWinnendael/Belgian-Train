import { describe, expect, it } from 'vitest';
import { makeGeometry } from '../src/geo.js';
import { carPlacements, headDistanceAt, makeTripGeometry } from '../src/trip.js';
import type { TrainView } from '../src/types.js';

const LAT = 50.8;
const LON_PER_M = 1 / (111_320 * Math.cos((LAT * Math.PI) / 180));
const LAT_PER_M = 1 / 110_574;

function curvedTrip() {
  // 40 m north, then 60 m east, with an intermediate curve point.
  const start = { lon: 4.4, lat: LAT };
  const corner = { lon: 4.4, lat: LAT + 40 * LAT_PER_M };
  const bend = { lon: 4.4 + 2 * LON_PER_M, lat: corner.lat + 2 * LAT_PER_M };
  const end = { lon: 4.4 + 60 * LON_PER_M, lat: corner.lat };
  const first = makeGeometry('a', [start, corner], false);
  const second = makeGeometry('b', [corner, bend, end], false);
  return makeTripGeometry('trip', [
    { geometry: first, fromStopId: 'A', toStopId: 'B' },
    { geometry: second, fromStopId: 'B', toStopId: 'C' },
  ]);
}

describe('trip geometry and car placement', () => {
  it('concatenates segments without duplicating the joint', () => {
    const trip = curvedTrip();
    expect(trip.sections).toHaveLength(2);
    expect(trip.lengthM).toBeGreaterThan(99);
    expect(trip.lengthM).toBeLessThan(102);
    expect(trip.points.filter((point) => point.lon === 4.4 && point.lat === LAT)).toHaveLength(1);
    expect(trip.sections[1]!.startM).toBeCloseTo(40, 0);
  });

  it('places cars behind the head at real lengths', () => {
    const trip = curvedTrip();
    const cars = carPlacements(trip, 90, [26, 26, 26]);
    expect(cars).toHaveLength(3);
    expect(cars[0]!.distanceM).toBeCloseTo(90 - (25.6 / 2), 0);
    expect(cars[1]!.distanceM).toBeCloseTo(90 - 26 - 25.6 / 2, 0);
    expect(cars[2]!.distanceM).toBeCloseTo(90 - 52 - 25.6 / 2, 0);
    expect(cars[0]!.lengthM).toBeCloseTo(25.6, 1);
  });

  it('takes bearings from the polyline so cars follow the curve', () => {
    const trip = curvedTrip();
    // Car 0 in the east-going part, car 2 in the north-going part.
    const cars = carPlacements(trip, 90, [26, 26, 26]);
    expect(cars[0]!.bearing).toBeGreaterThan(60);
    expect(cars[0]!.bearing).toBeLessThan(120);
    expect(cars[2]!.bearing).toBeGreaterThan(-10);
    expect(cars[2]!.bearing).toBeLessThan(10);
  });

  it('crosses a segment boundary', () => {
    const trip = curvedTrip();
    const cars = carPlacements(trip, 68, [26, 26, 26]);
    // The second car centre is before the 40 m joint, the first after it.
    expect(cars[0]!.distanceM).toBeGreaterThan(40);
    expect(cars[1]!.distanceM).toBeLessThan(40);
  });

  it('clamps the rear cars at the trip start instead of extrapolating backwards', () => {
    const trip = curvedTrip();
    const cars = carPlacements(trip, 12, [26, 26, 26, 26]);
    expect(cars.every((car) => car.distanceM >= 0)).toBe(true);
    // The first car is still allowed to sit at 0 when the whole train is at the start.
    expect(cars[0]!.distanceM).toBe(0);
    expect(cars[1]!.distanceM).toBe(0);
  });

  it('maps a dwelling train to the stop distance and moving trains between s0 and s1', () => {
    const base = {
      id: 't',
      label: 'IC 1',
      category: 'IC',
      headsign: '',
      state: 'MOVING' as const,
      delaySec: 0,
      cancelled: false,
      segment: null,
      tripId: 'trip',
      s0Meters: 100,
      s1Meters: 300,
      depMs: 1_000,
      arrMs: 3_000,
      atStopId: null,
      nextStopId: null,
      speedKmh: 0,
      updatedMs: 0,
      serviceDate: '2026-06-16',
    } satisfies TrainView;
    expect(headDistanceAt(base, 2_000)).toBe(200);
    expect(headDistanceAt(base, 5_000)).toBe(300);
    expect(headDistanceAt({ ...base, state: 'AT_STATION', atStopId: 'X' }, 2_000)).toBe(100);
  });
});
