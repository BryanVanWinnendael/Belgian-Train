/**
 * Build the final MapLibre styles from the committed Liberty base style and
 * the two palettes. Run with `npm run style:build` after updating the base.
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyPalette } from './palette.js';
import { lightPalette } from './palette.light.js';
import { darkPalette } from './palette.dark.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const outDir = join(here, '../../public/style');
mkdirSync(outDir, { recursive: true });

const base = JSON.parse(readFileSync(join(here, 'liberty.base.json'), 'utf8'));
for (const palette of [lightPalette, darkPalette]) {
  const style = applyPalette(base, palette);
  writeFileSync(join(outDir, `belgian.${palette.name}.json`), JSON.stringify(style));
}
console.log(`wrote belgian.light.json and belgian.dark.json to ${outDir}`);
