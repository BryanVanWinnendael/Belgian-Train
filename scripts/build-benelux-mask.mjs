// Build the Benelux country overlay + inverted mask from Natural Earth admin-0.
// Usage: node scripts/build-benelux-mask.mjs [path-to-ne_50m_admin_0_countries.geojson]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const source = process.argv[2] ?? join(process.env.TEMP ?? '/tmp', 'ne50.geojson');
const world = JSON.parse(readFileSync(source, 'utf8'));
const targets = new Set(['BE', 'NL', 'LU']);
const features = world.features.filter((feature) => targets.has(feature.properties?.ISO_A2));

if (features.length !== 3) {
  throw new Error(`expected BE, NL and LU, found ${features.map((f) => f.properties?.ISO_A2).join(',')}`);
}

const polygons = [];
for (const feature of features) {
  if (feature.geometry.type === 'Polygon') polygons.push(feature.geometry.coordinates);
  else if (feature.geometry.type === 'MultiPolygon') polygons.push(...feature.geometry.coordinates);
}

const outer = [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]];
// Inverted world: one outer ring with each Benelux polygon as a hole.
const mask = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Outside Benelux' },
      geometry: { type: 'Polygon', coordinates: [outer, ...polygons.map((polygon) => polygon[0])] },
    },
  ],
};

const countries = {
  type: 'FeatureCollection',
  features: features.map((feature) => ({
    type: 'Feature',
    properties: { name: feature.properties.NAME, iso: feature.properties.ISO_A2 },
    geometry: feature.geometry,
  })),
};

const outDir = join(process.cwd(), 'web/public/data');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'benelux-mask.geojson'), JSON.stringify(mask));
writeFileSync(join(outDir, 'benelux-countries.geojson'), JSON.stringify(countries));
console.log(`wrote ${polygons.length} country polygons to ${outDir}`);
