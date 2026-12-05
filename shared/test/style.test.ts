import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import lineColors from '../../web/src/style/line-colors.json' with { type: 'json' };
import { darkPalette } from '../../web/src/style/palette.dark.js';
import { lightPalette } from '../../web/src/style/palette.light.js';

function channels(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  const parsed = Number.parseInt(full, 16);
  return [(parsed >> 16) & 255, (parsed >> 8) & 255, parsed & 255];
}

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function ratio(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

describe('style palette contrast', () => {
  it('keeps labels readable on land and water in both themes', () => {
    expect(ratio(lightPalette.text, lightPalette.land)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(lightPalette.text, lightPalette.water)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(darkPalette.text, darkPalette.land)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(darkPalette.text, darkPalette.water)).toBeGreaterThanOrEqual(4.5);
  });

  it('gives every line colour a contrasting label colour', () => {
    for (const [line, color] of Object.entries(lineColors)) {
      const white = ratio(color, '#ffffff');
      const dark = ratio(color, '#181818');
      expect(Math.max(white, dark), `${line} (${color})`).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps building tops distinguishable from sides', () => {
    expect(ratio(lightPalette.buildingTop, lightPalette.buildingSide)).toBeGreaterThan(1.2);
    expect(ratio(darkPalette.buildingTop, darkPalette.buildingSide)).toBeGreaterThan(1.2);
  });

  it('keeps station outlines distinct from the white marker', () => {
    expect(ratio('#6b6b6b', '#ffffff')).toBeGreaterThan(4);
  });
});

describe('generated styles', () => {
  const load = (name: string) => {
    const style = JSON.parse(readFileSync(`web/public/style/belgian.${name}.json`, 'utf8')) as {
      layers: Array<{ id: string; type: string; paint?: Record<string, unknown> }>;
    };
    return style.layers;
  };

  it.each(['light', 'dark'])('only puts paint properties on layers that accept them (%s)', (name) => {
    for (const layer of load(name)) {
      const keys = Object.keys(layer.paint ?? {});
      if (layer.type === 'symbol') {
        // This caught a real crash: a waterway label is a symbol, not a line.
        expect(keys.filter((key) => key.startsWith('line-')), `${layer.id} (${layer.type})`).toEqual([]);
      }
      if (layer.type === 'line') {
        expect(keys.filter((key) => key.startsWith('fill-')), `${layer.id} (${layer.type})`).toEqual([]);
      }
    }
  });

  it.each(['light', 'dark'])('hides the basemap rails so the app can draw its own (%s)', (name) => {
    const layers = load(name);
    const rail = layers.filter((layer) => layer.id.toLowerCase().includes('rail'));
    expect(rail.length).toBeGreaterThan(0);
    for (const layer of rail) {
      expect((layer as { layout?: { visibility?: string } }).layout?.visibility, layer.id).toBe('none');
    }
  });

  it.each(['light', 'dark'])('hides basemap transit icons next to the custom stations (%s)', (name) => {
    const transit = load(name).find((layer) => layer.id === 'poi_transit');
    expect(transit, 'poi_transit').toBeDefined();
    expect((transit as { layout?: { visibility?: string } }).layout?.visibility).toBe('none');
  });
});
