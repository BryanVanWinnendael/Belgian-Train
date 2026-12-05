import type { TrainView } from '@belgiantrain/shared';
import lineColors from './style/line-colors.json' with { type: 'json' };

export type Rgb = [number, number, number];
export type Rgba = [number, number, number, number];

const FALLBACK_COLORS: Rgb[] = [
  [31, 78, 156], [46, 139, 87], [224, 122, 46], [192, 57, 43], [230, 167, 0],
  [125, 60, 152], [58, 166, 216], [123, 192, 67], [47, 143, 157], [160, 82, 45],
  [142, 68, 173], [61, 107, 142],
];
const COLORS = lineColors as Record<string, string>;

function hexToRgb(hex: string): Rgb {
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  const parsed = Number.parseInt(full, 16);
  return Number.isFinite(parsed)
    ? [(parsed >> 16) & 255, (parsed >> 8) & 255, parsed & 255]
    : [54, 95, 156];
}

function hash(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function lineRgb(train: Pick<TrainView, 'category' | 'label'>): Rgb {
  const exact = COLORS[train.category];
  if (exact) return hexToRgb(exact);
  const prefix = train.label.split(/\s+/)[0] ?? '';
  if (COLORS[prefix]) return hexToRgb(COLORS[prefix]!);
  // Deterministic distinct fallback for unknown lines.
  return FALLBACK_COLORS[hash(train.label) % FALLBACK_COLORS.length]!;
}

/** Line colour as a CSS hex string, shared with the detail card badge. */
export function lineHex(category: string, label: string): string {
  return `#${lineRgb({ category, label })
    .map((channel) => channel.toString(16).padStart(2, '0'))
    .join('')}`;
}

export function readableText(rgb: Rgb): Rgba {
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.55 ? [24, 24, 24, 255] : [255, 255, 255, 255];
}
