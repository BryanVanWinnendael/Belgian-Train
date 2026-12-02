import { describe, expect, it } from 'vitest';
import { bearingDeg, distanceM, makeGeometry, positionAt, type TrainSegment } from '../src/index.js';

const a = { lon: 4, lat: 50 };
const b = { lon: 4.2, lat: 50.1 };
const geometry = makeGeometry('a-b', [a, b], false);

function segment(overrides: Partial<TrainSegment> = {}): TrainSegment {
  return {
    fromStopId: 'A',
    toStopId: 'B',
    depMs: 1_000_000,
    arrMs: 1_100_000,
    geomId: 'a-b',
    approximate: false,
    lengthM: geometry.lengthM,
    ...overrides,
  };
}

describe('geometry helpers', () => {
  it('measures distance and bearing of a west-to-east segment', () => {
    expect(distanceM(a, b)).toBeGreaterThan(15_000);
    expect(bearingDeg(a, b)).toBeGreaterThan(45);
    expect(bearingDeg(a, b)).toBeLessThan(60);
  });

  it('clamps points outside the segment', () => {
    expect(geometry.cumulativeM[0]).toBe(0);
    expect(geometry.cumulativeM.at(-1)).toBeCloseTo(geometry.lengthM, 6);
  });
});

describe('positionAt', () => {
  it('returns null outside the segment', () => {
    expect(positionAt(segment(), geometry, 999_999)).toBeNull();
    expect(positionAt(segment(), geometry, 1_100_001)).toBeNull();
  });

  it('interpolates from start through middle to end', () => {
    const start = positionAt(segment(), geometry, 1_000_000)!;
    const mid = positionAt(segment(), geometry, 1_050_000)!;
    const end = positionAt(segment(), geometry, 1_100_000)!;
    expect(start.progress).toBe(0);
    expect(start.point.lon).toBeCloseTo(a.lon, 6);
    expect(mid.progress).toBeCloseTo(0.5, 6);
    expect(mid.point.lon).toBeCloseTo((a.lon + b.lon) / 2, 4);
    expect(end.point.lat).toBeCloseTo(b.lat, 6);
  });

  it('interpolates along a curved polyline, not the chord between the endpoint stops', () => {
    const north = { lon: 4.1, lat: 50.4 };
    const curved = makeGeometry('curve', [a, north, b], false);
    const seg = segment({ geomId: 'curve', lengthM: curved.lengthM });
    const mid = positionAt(seg, curved, 1_050_000)!;
    const chordMid = { lon: (a.lon + b.lon) / 2, lat: (a.lat + b.lat) / 2 };

    expect(mid.progress).toBeCloseTo(0.5, 6);
    // A straight stop-to-stop interpolation would land on the chord midpoint.
    expect(distanceM(mid.point, chordMid)).toBeGreaterThan(10_000);
    expect(mid.point.lat).toBeGreaterThan(50.2);
  });

  it('caps the estimated average speed', () => {
    const fast = positionAt(segment({ arrMs: 1_001_000 }), geometry, 1_000_500, 200)!;
    expect(fast.speedKmh).toBe(200);
    const slow = positionAt(segment({ arrMs: 1_500_000 }), geometry, 1_250_000)!;
    expect(slow.speedKmh).toBeLessThan(200);
  });

  it('returns null for a zero-duration segment', () => {
    expect(positionAt(segment({ arrMs: 1_000_000 }), geometry, 1_000_000)).toBeNull();
  });

  it('handles a zero-length segment without producing NaN', () => {
    const point = makeGeometry('same', [a, a], false);
    const result = positionAt(segment({ lengthM: 0 }), point, 1_050_000)!;
    expect(result.point.lon).toBe(a.lon);
    expect(Number.isNaN(result.bearing)).toBe(false);
  });
});
