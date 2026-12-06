import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Station } from '@belgiantrain/shared';
import { parseOsmXml } from '../lib/geometry/osm.js';
import { graphFromWays, nearestNode, type RailGraph } from '../lib/geometry/railGraph.js';
import { loadFixture } from '../lib/irail/fixture.js';
import type { Schedule } from '../lib/irail/types.js';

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
