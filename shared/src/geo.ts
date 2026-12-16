import type { GeoPoint, SegmentGeometry } from './types.js';

const EARTH_RADIUS_M = 6_371_000;
const toRad = (deg: number): number => (deg * Math.PI) / 180;
const toDeg = (rad: number): number => (rad * 180) / Math.PI;

export function distanceM(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDeg(a: GeoPoint, b: GeoPoint): number {
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const dLon = toRad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function makeGeometry(id: string, points: GeoPoint[], approximate: boolean): SegmentGeometry {
  const cumulativeM = [0];
  for (let i = 1; i < points.length; i += 1) {
    const point = points[i];
    const previous = points[i - 1];
    if (point && previous) cumulativeM.push(cumulativeM[i - 1]! + distanceM(previous, point));
  }
  return { id, points, cumulativeM, lengthM: cumulativeM[cumulativeM.length - 1] ?? 0, approximate };
}

/**
 * First index >= 1 whose cumulative distance reaches `target` (capped at the last index).
 * Binary search: trip tracks have thousands of points and this runs per train per frame.
 */
export function segmentIndex(cumulativeM: number[], target: number): number {
  let low = 1;
  let high = Math.max(1, cumulativeM.length - 1);
  while (low < high) {
    const mid = (low + high) >> 1;
    if (cumulativeM[mid]! < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Point and tangent bearing at a distance along a polyline. */
export function pointAtDistance(geometry: SegmentGeometry, metres: number): { point: GeoPoint; bearing: number } {
  const { points, cumulativeM, lengthM } = geometry;
  if (points.length === 0) return { point: { lon: 0, lat: 0 }, bearing: 0 };
  const target = Math.max(0, Math.min(metres, lengthM));
  const index = segmentIndex(cumulativeM, target);
  const start = points[index - 1]!;
  const end = points[index] ?? start;
  const span = cumulativeM[index]! - cumulativeM[index - 1]!;
  const f = span > 0 ? (target - cumulativeM[index - 1]!) / span : 0;
  const point = { lon: start.lon + (end.lon - start.lon) * f, lat: start.lat + (end.lat - start.lat) * f };
  // Small tangent window; fall back to the segment direction at the ends.
  const before = pointAtDistanceRaw(geometry, target - 5);
  const after = pointAtDistanceRaw(geometry, target + 5);
  const bearing = distanceM(before, after) > 0.01 ? bearingDeg(before, after) : bearingDeg(start, end);
  return { point, bearing };
}

/** Point at a distance along a polyline, without the bearing. */
export function pointAtDistanceRaw(geometry: SegmentGeometry, metres: number): GeoPoint {
  const { points, cumulativeM, lengthM } = geometry;
  if (points.length === 0) return { lon: 0, lat: 0 };
  const target = Math.max(0, Math.min(metres, lengthM));
  const index = segmentIndex(cumulativeM, target);
  const start = points[index - 1]!;
  const end = points[index] ?? start;
  const span = cumulativeM[index]! - cumulativeM[index - 1]!;
  const f = span > 0 ? (target - cumulativeM[index - 1]!) / span : 0;
  return { lon: start.lon + (end.lon - start.lon) * f, lat: start.lat + (end.lat - start.lat) * f };
}

/** Nearest point on a polyline. */
export function nearestOnPath(point: GeoPoint, points: GeoPoint[]): { index: number; distanceM: number } {
  let best = { index: 0, distanceM: Number.POSITIVE_INFINITY };
  for (let i = 0; i < points.length; i += 1) {
    const current = points[i];
    if (!current) continue;
    const d = distanceM(point, current);
    if (d < best.distanceM) best = { index: i, distanceM: d };
  }
  return best;
}
