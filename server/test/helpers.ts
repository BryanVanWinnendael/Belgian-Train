import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Station } from '@belgiantrain/shared';
import { loadConfig, type Config } from '../src/config.js';
import { Engine } from '../src/engine/engine.js';
import { parseOsmXml } from '../src/geometry/osm.js';
import { graphFromWays, nearestNode, type RailGraph } from '../src/geometry/railGraph.js';
import { GeometryService } from '../src/geometry/service.js';
import { IrailClient } from '../src/irail/client.js';
import { IrailFeed } from '../src/irail/feed.js';
import { fixtureFetch, loadFixture } from '../src/irail/fixture.js';
import type { Schedule } from '../src/irail/types.js';

export const FIXTURE = 'fixtures/irail.json';

/** Short ids for geometry tests; the iRail ids of the same stations are in fixtures/irail.json. */
export const SHORT_IDS: Record<string, string> = {
  BRU: 'BE.NMBS.008814001',
  BRN: 'BE.NMBS.008812005',
  ANT: 'BE.NMBS.008821006',
  LIE: 'BE.NMBS.008841004',
  GEN: 'BE.NMBS.008892007',
};

export function tempDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'belgiantrain-'));
}

function fixtureStations(): Station[] {
  return loadFixture(FIXTURE).stations;
}

/** Stations only, keyed BRU/BRN/ANT/LIE/GEN. */
export function shortSchedule(): Schedule {
  const byIrail = new Map(fixtureStations().map((station) => [station.id, station]));
  const stations = new Map<string, Station>();
  for (const [short, id] of Object.entries(SHORT_IDS)) {
    const station = byIrail.get(id)!;
    stations.set(short, { ...station, id: short });
  }
  return { stations, tripsById: new Map() };
}

/** Rail graph from fixtures/rail.osm with stations pre-snapped under the given ids. */
export function graphFixture(keys: 'short' | 'irail' = 'short'): RailGraph {
  const { nodes, edges } = graphFromWays(parseOsmXml(readFileSync('fixtures/rail.osm', 'utf8')));
  const stations: Record<string, number> = {};
  const byIrail = new Map(fixtureStations().map((station) => [station.id, station]));
  for (const [short, id] of Object.entries(SHORT_IDS)) {
    const station = byIrail.get(id)!;
    const index = nearestNode(nodes, [station.lat, station.lon], 10);
    if (index !== null) stations[keys === 'short' ? short : id] = index;
  }
  return { nodes, edges, stations };
}

/** Engine over the iRail fixture, warmed up at `nowMs` like the server does at boot. */
export async function fixtureEngine(nowMs: number, options: { graph?: boolean } = {}) {
  const dataDir = tempDataDir();
  if (options.graph !== false) writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graphFixture('irail')));
  const config: Config = { ...loadConfig({ IRAIL_FIXTURE: FIXTURE }), dataDir };
  const clock = () => nowMs;
  const client = new IrailClient(config, { fetch: fixtureFetch(loadFixture(FIXTURE), clock), limiter: null, clock });
  let geometry: GeometryService | null = null;
  const feed = new IrailFeed({
    client,
    mode: 'fixture',
    clock,
    dataDir,
    log: () => undefined,
    persist: false,
    hooks: { warmTrip: (trip) => geometry!.warmTrip(trip), forgetTrip: (id) => geometry!.forgetTrip(id) },
  });
  await feed.loadStations();
  geometry = new GeometryService(config, () => feed.schedule, () => undefined);
  await feed.warmUp();
  const engine = new Engine(config, () => feed.schedule, geometry, (date) => feed.tripsFor(date));
  return { config, feed, geometry, engine, client };
}
