import { describe, expect, it } from 'vitest';
import { makeGeometry, pointAtDistanceRaw, segmentIndex } from '../src/geo.js';

/** The linear scan segmentIndex replaced: the first index >= 1 reaching target, capped at the last. */
function linearIndex(cumulativeM: number[], target: number): number {
  let index = 1;
  while (index < cumulativeM.length - 1 && cumulativeM[index]! < target) index += 1;
  return index;
}

describe('segmentIndex', () => {
  it('matches the linear scan, including repeated distances and both ends', () => {
    const cumulative = [0, 10, 10, 25, 40, 40, 41, 100];
    for (let target = -5; target <= 110; target += 0.5) {
      expect(segmentIndex(cumulative, target)).toBe(linearIndex(cumulative, target));
    }
  });

  it('handles one- and two-point lines', () => {
    expect(segmentIndex([0], 5)).toBe(1);
    expect(segmentIndex([0, 50], 20)).toBe(1);
  });
});

describe('pointAtDistanceRaw', () => {
  it('interpolates along the line and clamps past the ends', () => {
    const line = makeGeometry('t', [{ lon: 4, lat: 50 }, { lon: 4.01, lat: 50 }, { lon: 4.01, lat: 50.01 }], false);
    const first = line.cumulativeM[1]!;
    expect(pointAtDistanceRaw(line, first / 2).lon).toBeCloseTo(4.005, 6);
    expect(pointAtDistanceRaw(line, -10)).toEqual({ lon: 4, lat: 50 });
    expect(pointAtDistanceRaw(line, line.lengthM + 10)).toEqual({ lon: 4.01, lat: 50.01 });
  });
});
