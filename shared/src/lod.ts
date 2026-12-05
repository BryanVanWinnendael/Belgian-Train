/**
 * Level of detail for one train marker. Exactly one representation is visible at a time:
 * a cross-fade showed a dot and a pill (or a pill and cars) for the same train at once.
 */
export interface LodState {
  level: 'L0' | 'L1' | 'L2';
  dotOpacity: number;
  pillOpacity: number;
  carsOpacity: number;
}

/** Dots below this zoom, pills (or cars) from it. The web dot layer uses it as its maxzoom. */
export const DOT_MAX_ZOOM = 9.25;

export function metersPerPixel(lat: number, zoom: number): number {
  return (78271.5 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
}

export function trainLengthPx(lengthM: number, lat: number, zoom: number): number {
  return lengthM / metersPerPixel(lat, zoom);
}

export function lodFor(lengthM: number, lat: number, zoom: number, carLodMinPx = 28): LodState {
  const level = trainLengthPx(lengthM, lat, zoom) >= carLodMinPx ? 'L2' : zoom < DOT_MAX_ZOOM ? 'L0' : 'L1';
  return {
    level,
    dotOpacity: level === 'L0' ? 1 : 0,
    pillOpacity: level === 'L1' ? 1 : 0,
    carsOpacity: level === 'L2' ? 1 : 0,
  };
}

/** Readable text angle in [-90, 90]: never upside down. */
export function readableAngle(bearing: number): number {
  let angle = ((bearing % 360) + 360) % 360;
  if (angle > 90 && angle < 270) angle -= 180;
  return Math.round(angle * 10) / 10;
}
