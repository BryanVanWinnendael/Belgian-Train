import { describe, expect, it } from 'vitest';
import { lodFor, metersPerPixel, readableAngle, trainLengthPx } from '../src/lod.js';

const LAT = 50.8;
const LENGTH = 78;

describe('level of detail', () => {
  it('uses dots at country zoom with no text', () => {
    const state = lodFor(LENGTH, LAT, 7.5);
    expect(state.level).toBe('L0');
    expect(state.dotOpacity).toBe(1);
    expect(state.pillOpacity).toBe(0);
    expect(state.carsOpacity).toBe(0);
  });

  it('uses pills at city zoom', () => {
    const state = lodFor(LENGTH, LAT, 11);
    expect(state.level).toBe('L1');
    expect(state.dotOpacity).toBe(0);
    expect(state.pillOpacity).toBe(1);
    expect(state.carsOpacity).toBe(0);
    expect(trainLengthPx(LENGTH, LAT, 11)).toBeLessThan(28);
  });

  it('switches to true-scale cars at street zoom', () => {
    const state = lodFor(LENGTH, LAT, 16);
    expect(state.level).toBe('L2');
    expect(state.carsOpacity).toBe(1);
    expect(trainLengthPx(LENGTH, LAT, 16)).toBeGreaterThan(28);
  });

  it('cross-fades and never sums above one', () => {
    for (let zoom = 6; zoom <= 17; zoom += 0.25) {
      const state = lodFor(LENGTH, LAT, zoom);
      expect(state.dotOpacity + state.pillOpacity).toBeLessThanOrEqual(1.0001);
      expect(state.dotOpacity).toBeGreaterThanOrEqual(0);
      expect(state.pillOpacity).toBeGreaterThanOrEqual(0);
    }
  });

  it('cross-fades around the car threshold instead of popping', () => {
    const threshold = 28;
    const zoomForThreshold = Math.log2((threshold * 78271.5 * Math.cos((LAT * Math.PI) / 180)) / LENGTH);
    const low = lodFor(LENGTH, LAT, zoomForThreshold - 0.6);
    const high = lodFor(LENGTH, LAT, zoomForThreshold + 0.6);
    expect(high.carsOpacity).toBeGreaterThan(low.carsOpacity);
    expect(high.pillOpacity).toBeLessThan(low.pillOpacity);
  });

  it('accounts for latitude in the metres-per-pixel scale', () => {
    expect(metersPerPixel(51, 12)).toBeLessThan(metersPerPixel(50, 12));
  });

  it('keeps text right-side up', () => {
    expect(readableAngle(0)).toBe(0);
    expect(readableAngle(180)).toBe(0);
    expect(readableAngle(200)).toBe(20);
    expect(readableAngle(-200)).toBe(-20);
    expect(readableAngle(90)).toBe(90);
  });
});
