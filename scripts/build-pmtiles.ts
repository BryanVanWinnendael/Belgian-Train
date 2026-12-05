/**
 * Converts the large offline GeoJSON layers to PMTiles so the browser range-reads small
 * tiles instead of downloading and parsing 14 MB (rails) / 63 MB (buildings) of JSON.
 * Skips a layer whose GeoJSON is missing. Usage: npm run build:pmtiles
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../server/src/config.js';
import { buildPmtiles, type BuildOptions } from './pmtiles.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const { dataDir } = loadConfig();

const layers: Array<{ input: string; output: string; options: BuildOptions }> = [
  // The rail layers start at zoom 6; MapLibre overzooms beyond 14.
  {
    input: 'rail-lines.geojson',
    output: 'rail-lines.pmtiles',
    options: { layer: 'rails', minZoom: 5, maxZoom: 14, keep: ['railway', 'usage', 'service', 'tunnel'] },
  },
  // Building extrusions start at zoom 13.
  {
    input: 'buildings.geojson',
    output: 'buildings.pmtiles',
    options: { layer: 'buildings', minZoom: 13, maxZoom: 15, keep: ['height', 'min_height'] },
  },
];

for (const { input, output, options } of layers) {
  const source = join(dataDir, input);
  if (!existsSync(source)) {
    console.log(`skip ${input}: not found (see README for how to generate it)`);
    continue;
  }
  const started = performance.now();
  const { buffer, tiles } = buildPmtiles(JSON.parse(readFileSync(source, 'utf8')), options);
  writeFileSync(join(dataDir, output), buffer);
  const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
  console.log(
    `${output}: ${tiles} tiles, ${mb(buffer.length)} MB (from ${mb(statSync(source).size)} MB GeoJSON, ` +
      `${((performance.now() - started) / 1000).toFixed(1)} s)`,
  );
}
