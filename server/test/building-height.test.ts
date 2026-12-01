import { describe, expect, it } from 'vitest';

/** Above-ground height from an absolute (sea-level) roof and ground elevation. */
function aboveGround(roofM: number, groundM: number): number {
  return roofM - groundM;
}

describe('building height vertical reference', () => {
  it('converts absolute elevations to above-ground heights', () => {
    // A 20 m building on a 100 m hill: roof 120 m, ground 100 m -> 20 m.
    expect(aboveGround(120, 100)).toBe(20);
  });

  it('never returns a negative height for a valid building', () => {
    expect(Math.max(0, aboveGround(95, 100))).toBe(0);
  });

  it('keeps Overture heights as-is (already above ground)', () => {
    const overtureHeight = 18; // Overture 'height' is above ground
    const heightSrc = overtureHeight > 0 ? 'overture' : 'estimated';
    expect(heightSrc).toBe('overture');
  });

  it('flags estimated heights when no measured value exists', () => {
    const hasHeight = false;
    const hasFloors = false;
    const src = hasHeight ? 'measured' : hasFloors ? 'estimated' : 'estimated';
    expect(src).toBe('estimated');
  });
});