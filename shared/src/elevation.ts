/** Height in metres from a Terrarium-encoded DEM pixel. */
export function terrariumMetres(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

/** Web-Mercator tile and the pixel inside it (256 px tiles) for a point at `zoom`. */
export function tilePixel(lon: number, lat: number, zoom: number): { x: number; y: number; px: number; py: number } {
  const n = 2 ** zoom;
  const rad = (lat * Math.PI) / 180;
  const fx = ((lon + 180) / 360) * n;
  const fy = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  const x = Math.floor(fx);
  const y = Math.floor(fy);
  return { x, y, px: Math.min(255, Math.floor((fx - x) * 256)), py: Math.min(255, Math.floor((fy - y) * 256)) };
}

/** Total metres climbed and descended along a height profile. */
export function climbAndDescent(heights: number[]): { climb: number; descent: number } {
  let climb = 0;
  let descent = 0;
  for (let i = 1; i < heights.length; i += 1) {
    const step = heights[i]! - heights[i - 1]!;
    if (step > 0) climb += step;
    else descent -= step;
  }
  return { climb, descent };
}
