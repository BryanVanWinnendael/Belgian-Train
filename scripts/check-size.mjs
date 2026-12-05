// Size budget for the production web build (docs/PERFORMANCE.md):
//   - every JS/CSS file ≤ 500 KB gzip (one request each)
//   - initial JS ≤ 700 KB gzip: the entry script, its modulepreloads and the MapLibre worker,
//     i.e. everything that must arrive before the first map paint. Dynamic imports (the
//     deck.gl train overlay) are not initial; the total including them is printed as well.
// Usage: node scripts/check-size.mjs [web/dist]. Fails with exit code 1 when over budget.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import process from 'node:process';
import { gzipSync } from 'node:zlib';

const root = process.argv[2] ?? 'web/dist';
const PER_REQUEST = 500 * 1024;
const INITIAL_JS = 700 * 1024;

const assets = join(root, 'assets');
if (!existsSync(assets)) {
  console.error(`check-size: ${assets} not found; run \`npm run build\` first`);
  process.exit(1);
}

const html = readFileSync(join(root, 'index.html'), 'utf8');
const initialNames = new Set(
  [...html.matchAll(/(?:src|href)="\/assets\/([^"]+\.m?js)"/g)].map((match) => match[1]),
);

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
const rows = readdirSync(assets)
  .filter((name) => ['.js', '.mjs', '.css'].includes(extname(name)))
  .map((name) => {
    const body = readFileSync(join(assets, name));
    const isJs = /\.m?js$/.test(name);
    const initial = isJs && (initialNames.has(name) || basename(name).startsWith('maplibre-gl-worker'));
    return { name, raw: body.length, gz: gzipSync(body, { level: 9 }).length, isJs, initial };
  })
  .sort((a, b) => b.gz - a.gz);

const failures = [];
for (const row of rows) {
  const over = row.gz > PER_REQUEST;
  if (over) failures.push(`${row.name} is ${kb(row.gz)} gzip (budget ${kb(PER_REQUEST)})`);
  const tag = row.initial ? 'initial' : row.isJs ? 'lazy' : 'css';
  console.log(`${over ? '✗' : '✓'} ${row.name.padEnd(40)} ${tag.padEnd(8)} ${kb(row.raw).padStart(10)} ${kb(row.gz).padStart(10)} gz`);
}
const sum = (list) => list.reduce((total, row) => total + row.gz, 0);
const initialJs = sum(rows.filter((row) => row.initial));
const totalJs = sum(rows.filter((row) => row.isJs));
console.log(`initial JS ${kb(initialJs)} gzip (budget ${kb(INITIAL_JS)}); all JS incl. lazy chunks ${kb(totalJs)} gzip`);
if (initialJs > INITIAL_JS) failures.push(`initial JS is ${kb(initialJs)} gzip (budget ${kb(INITIAL_JS)})`);

if (failures.length) {
  console.error(`\nsize budget exceeded:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
