import { describe, expect, it } from 'vitest';
import { climbAndDescent, terrariumMetres, tilePixel } from '../src/elevation.js';

describe('elevation', () => {
  it('decodes Terrarium pixels', () => {
    expect(terrariumMetres(128, 0, 0)).toBe(0);
    expect(terrariumMetres(128, 100, 128)).toBe(100.5);
    expect(terrariumMetres(127, 255, 0)).toBe(-1);
  });

  it('finds the tile and pixel for a point', () => {
    expect(tilePixel(0, 0, 1)).toEqual({ x: 1, y: 1, px: 0, py: 0 });
    // Brussels-Central at zoom 10 lies in tile 524/343.
    const t = tilePixel(4.3571, 50.8455, 10);
    expect([t.x, t.y]).toEqual([524, 343]);
    expect(t.px).toBeGreaterThanOrEqual(0);
    expect(t.py).toBeLessThan(256);
  });

  it('sums climb and descent separately', () => {
    expect(climbAndDescent([10, 30, 20, 50, 50])).toEqual({ climb: 50, descent: 10 });
    expect(climbAndDescent([])).toEqual({ climb: 0, descent: 0 });
  });
});
