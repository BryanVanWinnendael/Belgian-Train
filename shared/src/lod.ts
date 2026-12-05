/**
 * Level of detail for one train marker. The three opacities always sum to ~1 so
 * crossing a threshold cross-fades instead of popping.
 */
export interface LodState {
  level: 'L0' | 'L1' | 'L2';
  dotOpacity: number;
  pillOpacity: number;
  carsOpacity: number;
}

const DOT_FADE_START = 9.0;
const DOT_FADE_END = 9.5;

export function metersPerPixel(lat: number, zoom: number): number {
  return (78271.5 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
}

export function trainLengthPx(lengthM: number, lat: number, zoom: number): number {
  return lengthM / metersPerPixel(lat, zoom);
}

const clamp = (value: number, min = 0, max = 1): number => Math.max(min, Math.min(max, value));

export function lodFor(lengthM: number, lat: number, zoom: number, carLodMinPx = 28): LodState {
  const dot = 1 - clamp((zoom - DOT_FADE_START) / (DOT_FADE_END - DOT_FADE_START));
  const pillBase = clamp((zoom - DOT_FADE_START) / (DOT_FADE_END - DOT_FADE_START));
  const lengthPx = trainLengthPx(lengthM, lat, zoom);
  // Cross-fade over the last 8 px before the car threshold.
  const cars = clamp((lengthPx - (carLodMinPx - 8)) / 8);
  const pill = pillBase * (1 - cars);
  const level = cars >= 0.5 ? 'L2' : zoom < DOT_FADE_END ? 'L0' : 'L1';
  return { level, dotOpacity: dot * (1 - cars), pillOpacity: pill, carsOpacity: cars };
}

/** Readable text angle in [-90, 90]: never upside down. */
export function readableAngle(bearing: number): number {
  let angle = ((bearing % 360) + 360) % 360;
  if (angle > 90 && angle < 270) angle -= 180;
  return Math.round(angle * 10) / 10;
}
