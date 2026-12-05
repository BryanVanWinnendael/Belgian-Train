/**
 * Routes every station pair of the trips the server has seen (data/irail-trips.json) and
 * adds them to `data/cache/geometry.bin`. The server does this itself as trips arrive; this
 * script just warms the cache ahead of time, e.g. after building a new rail graph.
 *
 * Usage: npm run build:geometry
 */
import { existsSync, statSync } from 'node:fs';
import { loadConfig } from '../server/src/config.js';
import { geometryCachePath } from '../server/src/geometry/codec.js';
import { GeometryService } from '../server/src/geometry/service.js';
import { loadStations, savedTrips } from './irail-data.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const config = loadConfig();
const started = performance.now();
const schedule = await loadStations(config);
const trips = savedTrips(config);
if (trips.length === 0) {
  console.warn('no saved trips in data/irail-trips.json; run the server for a while first');
}

const geometry = new GeometryService(config, () => schedule, () => undefined, (msg) => console.warn(msg));
let done = 0;
for (const trip of trips) {
  await geometry.warmTrip(trip);
  done += 1;
  if (done % 500 === 0) console.log(`  ${done}/${trips.length} trips`);
}
geometry.save();

const file = geometryCachePath(config.dataDir);
const sizeMb = existsSync(file) ? (statSync(file).size / (1024 * 1024)).toFixed(1) : '0';
const stats = geometry.statsSnapshot();
const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(
  `geometry cache: ${geometry.segmentEntries().length} segments (${stats.osm} newly routed, ${stats.straight} straight), ` +
    `${sizeMb} MB → ${file} (${seconds} s)`,
);
