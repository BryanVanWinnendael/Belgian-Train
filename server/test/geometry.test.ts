import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { parseOsmXml, parseOverpassJson } from '../src/geometry/osm.js';
import { graphFromWays, nearestNode, shortestPath, type RailGraph } from '../src/geometry/railGraph.js';
import { pointsBetween } from '../src/geometry/service.js';
import { GeometryService } from '../src/geometry/service.js';
import { parseGtfsZip } from '../src/gtfs/parse.js';

const osm = readFileSync('fixtures/rail.osm', 'utf8');

function tempDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'belgiantrain-'));
}

async function fixtureSchedule() {
  return parseGtfsZip(readFileSync('fixtures/gtfs.zip'));
}

function graphFixture(): RailGraph {
  const ways = parseOsmXml(osm);
  const { nodes, edges } = graphFromWays(ways);
  const stations: Record<string, number> = {};
  const coords: Record<string, [number, number]> = {
    BRU: [50.8359, 4.3367],
    BRN: [50.86, 4.36],
    ANT: [51.2172, 4.421],
    LIE: [50.6243, 5.5667],
    GEN: [51.0198, 3.7095],
  };
  for (const [id, point] of Object.entries(coords)) {
    const index = nearestNode(nodes, point, 10);
    if (index !== null) stations[id] = index;
  }
  return { nodes, edges, stations };
}

describe('OSM import', () => {
  it('parses rail ways from OSM XML and ignores abandoned lines', () => {
    const ways = parseOsmXml(osm);
    expect(ways).toHaveLength(3);
    expect(ways.every((way) => way.tags.railway === 'rail')).toBe(true);
    expect(ways.map((way) => way.coords.length)).toEqual([4, 3, 3]);
  });

  it('parses Overpass JSON with node refs or inline geometry', () => {
    const ways = parseOverpassJson(
      JSON.stringify({
        elements: [
          { type: 'node', id: 1, lat: 50.0, lon: 4.0 },
          { type: 'node', id: 2, lat: 50.1, lon: 4.1 },
          { type: 'way', id: 10, nodes: [1, 2], tags: { railway: 'rail' } },
          { type: 'way', id: 11, tags: { railway: 'rail' }, geometry: [{ lat: 50, lon: 4 }, { lat: 50.2, lon: 4.2 }] },
          { type: 'way', id: 12, nodes: [1, 2], tags: { railway: 'disused' } },
        ],
      }),
    );
    expect(ways).toHaveLength(2);
    expect(ways[0]?.coords).toEqual([
      [50, 4],
      [50.1, 4.1],
    ]);
  });
});

describe('rail graph routing', () => {
  it('merges shared nodes and finds the shortest path across a branch', () => {
    const graph = graphFixture();
    expect(graph.edges).toHaveLength(7); // 3 + 2 + 2 edges, shared BRU node
    const bru = graph.stations.BRU!;
    const ant = graph.stations.ANT!;
    const lie = graph.stations.LIE!;
    const gen = graph.stations.GEN!;

    const toAnt = shortestPath(graph, bru, ant)!;
    const toLie = shortestPath(graph, bru, lie)!;
    const toGen = shortestPath(graph, bru, gen)!;
    expect(toAnt.length).toBe(4);
    expect(toLie.length).toBe(3);
    expect(toGen.length).toBe(3);
    expect(toAnt[0]).toBe(bru);
    expect(toAnt[toAnt.length - 1]).toBe(ant);
    // BRN is on the way to Antwerpen but not to Liège/Gent.
    expect(toAnt).toContain(graph.stations.BRN);
    expect(toLie).not.toContain(graph.stations.BRN);
  });

  it('snaps within the threshold and rejects stations that are too far', () => {
    const graph = graphFixture();
    expect(nearestNode(graph.nodes, [50.8359, 4.3367], 50)).toBe(graph.stations.BRU);
    expect(nearestNode(graph.nodes, [0, 0], 300)).toBeNull();
  });
});

describe('geometry preference', () => {
  it('cuts the trip shape between shape distances and reverses it for the return trip', async () => {
    const schedule = await fixtureSchedule();
    const config = { ...loadConfig({}), dataDir: tempDataDir() };
    const service = new GeometryService(config, () => schedule, () => undefined);

    const forward = service.get('BRN', 'ANT', 'sh_bru_ant', 3000, 43000);
    expect(forward.approximate).toBe(false);
    expect(forward.lengthM).toBeCloseTo(40_000, -3);
    expect(forward.points[0]?.lat).toBeCloseTo(50.86, 2);

    const backward = service.get('ANT', 'BRN', 'sh_bru_ant', 43000, 3000);
    expect(backward.approximate).toBe(false);
    expect(backward.points[0]?.lat).toBeCloseTo(51.2172, 3);
    expect(backward.points[backward.points.length - 1]?.lat).toBeCloseTo(50.86, 2);
  });

  it('routes on the OSM graph when no shape exists and persists the route', async () => {
    const schedule = await fixtureSchedule();
    const dataDir = tempDataDir();
    const graph = graphFixture();
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graph));
    const config = { ...loadConfig({}), dataDir };
    const logs: string[] = [];
    const service = new GeometryService(config, () => schedule, (message) => logs.push(message));

    const geometry = service.get('BRU', 'ANT');
    expect(geometry.approximate).toBe(false);
    expect(geometry.points.length).toBe(4);
    expect(geometry.lengthM).toBeGreaterThan(40_000);

    const routes = JSON.parse(readFileSync(join(dataDir, 'rail-routes.json'), 'utf8')) as Record<string, unknown>;
    expect(routes.BRU__ANT).toBeDefined();
    expect(logs.some((line) => line.includes('geometry osm BRU → ANT'))).toBe(true);
    expect(logs.some((line) => line.includes('totals shape=0 osm=1 straight=0'))).toBe(true);

    // Second service instance reads the persisted route without needing the graph.
    const reloaded = new GeometryService({ ...config }, () => schedule, () => undefined);
    expect(reloaded.get('BRU', 'ANT')).toMatchObject({ approximate: false });
  });

  it('falls back to a flagged straight line when no shape or graph is available', async () => {
    const schedule = await fixtureSchedule();
    const config = { ...loadConfig({}), dataDir: tempDataDir() };
    const service = new GeometryService(config, () => schedule, () => undefined);
    const geometry = service.get('BRU', 'ANT');
    expect(geometry.approximate).toBe(true);
    expect(geometry.points).toHaveLength(2);
  });

  it('falls back to a straight line when a station is beyond the snap threshold', async () => {
    const schedule = await fixtureSchedule();
    const dataDir = tempDataDir();
    const graph = graphFixture();
    // A fake station far from all railway nodes.
    schedule.stations.set('FAR', { id: 'FAR', name: 'Far', lat: 49, lon: 2.6 });
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graph));
    const config = { ...loadConfig({}), dataDir, maxSnapDistanceM: 100 };
    const service = new GeometryService(config, () => schedule, () => undefined);
    expect(service.get('BRU', 'FAR').approximate).toBe(true);
  });
});

describe('geometry diagnostics and shape cache keys', () => {
  it('returns the same shape geometry by id and does not leak it into the shape-less pair', async () => {
    const schedule = await fixtureSchedule();
    const config = { ...loadConfig({}), dataDir: tempDataDir() };
    const service = new GeometryService(config, () => schedule, () => undefined);

    const shaped = service.get('BRN', 'ANT', 'sh_bru_ant', 3000, 43000);
    expect(shaped.id).not.toBe('BRN__ANT');
    expect(service.getById(shaped.id)).toBe(shaped);
    expect(service.levelOf(shaped.id)).toBe('shape');

    const unshaped = service.get('BRN', 'ANT');
    expect(unshaped.id).toBe('BRN__ANT');
    expect(unshaped.approximate).toBe(true);
    expect(service.statsSnapshot()).toEqual({ shape: 1, osm: 0, straight: 1 });
  });

  it('can force a geometry level for debugging and screenshots', async () => {
    const schedule = await fixtureSchedule();
    const dataDir = tempDataDir();
    const graph = graphFixture();
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graph));
    const base = { ...loadConfig({}), dataDir };

    const straight = new GeometryService({ ...base, geometryMode: 'straight' }, () => schedule, () => undefined);
    const forcedStraight = straight.get('BRN', 'ANT', 'sh_bru_ant', 3000, 43000);
    expect(forcedStraight.approximate).toBe(true);
    expect(forcedStraight.points).toHaveLength(2);

    const osm = new GeometryService({ ...base, geometryMode: 'osm' }, () => schedule, () => undefined);
    const forcedOsm = osm.get('BRN', 'ANT', 'sh_bru_ant', 3000, 43000);
    expect(forcedOsm.approximate).toBe(false);
    expect(forcedOsm.points.length).toBeGreaterThan(2);
    expect(osm.levelOf(forcedOsm.id)).toBe('osm');
  });

  it('warns loudly at startup when the rail graph is missing', async () => {
    const schedule = await fixtureSchedule();
    const config = { ...loadConfig({}), dataDir: tempDataDir() };
    const warnings: string[] = [];
    new GeometryService(config, () => schedule, () => undefined, (message) => warnings.push(message));
    expect(warnings.some((line) => line.includes('RAIL GRAPH MISSING'))).toBe(true);
  });

  it('reports snap distance and disconnected components for a failed route', async () => {
    const schedule = await fixtureSchedule();
    const dataDir = tempDataDir();
    const graph: RailGraph = {
      nodes: [
        [50.8359, 4.3367],
        [50.84, 4.34],
        [51.2172, 4.421],
        [51.22, 4.43],
      ],
      edges: [
        [0, 1, 500],
        [2, 3, 500],
      ],
      stations: { BRU: 0, ANT: 2 },
    };
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graph));
    const config = { ...loadConfig({}), dataDir };
    const warnings: string[] = [];
    const service = new GeometryService(config, () => schedule, () => undefined, (message) => warnings.push(message));

    const diagnosis = service.diagnose('BRU', 'ANT');
    expect(diagnosis.from.snapped).toBe(true);
    expect(diagnosis.from.component).toBe(0);
    expect(diagnosis.to.component).toBe(1);
    expect(diagnosis.sameComponent).toBe(false);

    const geometry = service.get('BRU', 'ANT');
    expect(geometry.approximate).toBe(true);
    expect(warnings.some((line) => line.includes('graph is disconnected'))).toBe(true);

    schedule.stations.set('FAR', { id: 'FAR', name: 'Far', lat: 49, lon: 2.6 });
    const far = service.diagnose('BRU', 'FAR');
    expect(far.from.snapped).toBe(true);
    expect(far.to.snapped).toBe(false);
    expect(far.to.nearestDistanceM).toBeGreaterThan(100_000);
  });
});

describe('pointsBetween', () => {
  it('keeps endpoints and order for a forward cut and swaps them for a reverse cut', () => {
    const points = [
      { lon: 0, lat: 0 },
      { lon: 0, lat: 0.01 },
      { lon: 0, lat: 0.02 },
      { lon: 0, lat: 0.03 },
    ];
    const cumulative = [0, 1112, 2224, 3336];
    const forward = pointsBetween(points, cumulative, 1000, 2500);
    expect(forward[0]?.lat).toBeLessThan(0.01);
    expect(forward[forward.length - 1]?.lat).toBeGreaterThan(0.02);
    const reverse = pointsBetween(points, cumulative, 2500, 1000);
    expect(reverse[0]?.lat).toBeCloseTo(forward[forward.length - 1]!.lat, 6);
    expect(reverse[reverse.length - 1]?.lat).toBeCloseTo(forward[0]!.lat, 6);
  });
});
