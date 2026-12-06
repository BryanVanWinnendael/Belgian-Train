import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GeoPoint, SegmentGeometry, TripGeometry } from '@belgiantrain/shared';
import { loadConfig } from '../lib/config.js';
import { decodeGeometryCache, encodeGeometryCache, geometryCachePath } from '../lib/geometry/codec.js';
import { GeometryService } from '../lib/geometry/service.js';
import { shortSchedule, tempDataDir } from './helpers.js';

// Points are stored as float32 (~1 m precision), so compare coordinates approximately.
function expectPointsClose(actual: Array<GeoPoint | undefined>, expected: GeoPoint[]) {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((point, i) => {
    expect(actual[i]?.lon).toBeCloseTo(point.lon, 5);
    expect(actual[i]?.lat).toBeCloseTo(point.lat, 5);
  });
}

function segment(): SegmentGeometry {
  return {
    id: 'BRU__ANT',
    points: [
      { lon: 4.35, lat: 50.85 },
      { lon: 4.42, lat: 50.9 },
      { lon: 4.44, lat: 51.0 },
      { lon: 4.4, lat: 51.2 },
    ],
    cumulativeM: [0, 6_500, 18_200, 42_000],
    lengthM: 42_000,
    approximate: false,
  };
}

function trip(part: SegmentGeometry): TripGeometry {
  return {
    id: 'IC3033',
    tripId: 'IC3033',
    points: part.points,
    cumulativeM: part.cumulativeM,
    lengthM: part.lengthM,
    approximate: false,
    sections: [
      { startM: 0, endM: 18_200, approximate: false, fromStopId: 'BRU', toStopId: 'BRN' },
      { startM: 18_200, endM: 42_000, approximate: false, fromStopId: 'BRN', toStopId: 'ANT' },
    ],
  };
}

describe('binary geometry cache', () => {
  it('round-trips curved polylines, cumulative distances and trip sections', () => {
    const part = segment();
    const buffer = encodeGeometryCache([part], [trip(part)]);
    const decoded = decodeGeometryCache(buffer);
    const decodedSegment = decoded.segments.get(part.id)!;
    expectPointsClose(decodedSegment.points, part.points);
    expect(decodedSegment.cumulativeM).toEqual(part.cumulativeM);
    expect(decodedSegment.lengthM).toBe(42_000);
    const decodedTrip = decoded.trips.get('IC3033')!;
    expect(decodedTrip.sections).toHaveLength(2);
    expect(decodedTrip.sections[1]).toMatchObject({ fromStopId: 'BRN', toStopId: 'ANT', startM: 18_200 });
    expectPointsClose([decodedTrip.points[3]], [{ lon: 4.4, lat: 51.2 }]);
  });

  it('rejects a corrupt cache instead of serving garbage geometry', () => {
    expect(() => decodeGeometryCache(Buffer.from('not a cache'))).toThrow();
  });

  it('serves cached segments without the rail graph', () => {
    const dataDir = tempDataDir();
    const config = loadConfig({ DATA_DIR: dataDir });
    const part = segment();
    mkdirSync(join(dataDir, 'cache'), { recursive: true });
    writeFileSync(geometryCachePath(dataDir), encodeGeometryCache([part], []));

    const geometry = new GeometryService(config, () => shortSchedule(), () => undefined);
    const hit = geometry.get('BRU', 'ANT');
    expect(hit).toMatchObject({ id: part.id, cumulativeM: part.cumulativeM, lengthM: 42_000, approximate: false });
    expectPointsClose(hit.points, part.points);

    // No graph in this data dir: a miss is a straight line.
    const miss = geometry.get('BRU', 'GEN');
    expect(miss.approximate).toBe(true);
    expect(miss.points).toHaveLength(2);
  });
});
