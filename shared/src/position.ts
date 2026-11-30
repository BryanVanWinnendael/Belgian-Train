import { pointAtDistance } from './geo.js';
import type { GeoPoint, SegmentGeometry, TrainSegment } from './types.js';

export interface EstimatedPosition {
  point: GeoPoint;
  bearing: number;
  speedKmh: number;
  progress: number;
}

/**
 * The single interpolation function used by both the server (tests, snapshots)
 * and the browser (per-frame animation). Linear progress by default.
 */
export function positionAt(
  segment: TrainSegment,
  geometry: SegmentGeometry,
  nowMs: number,
  maxSpeedKmh = 200,
): EstimatedPosition | null {
  const durationMs = segment.arrMs - segment.depMs;
  if (durationMs <= 0 || nowMs < segment.depMs || nowMs > segment.arrMs) return null;
  const progress = Math.max(0, Math.min(1, (nowMs - segment.depMs) / durationMs));
  const { point, bearing } = pointAtDistance(geometry, progress * segment.lengthM);
  const speedKmh = Math.min((segment.lengthM / (durationMs / 1000)) * 3.6, maxSpeedKmh);
  return { point, bearing, speedKmh, progress };
}

export function delayBucketMinutes(delaySec: number): number {
  if (delaySec < 60) return 0;
  if (delaySec < 300) return 1;
  if (delaySec < 900) return 5;
  return 15;
}
