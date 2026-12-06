import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../lib/config.js';
import { parseOsmXml, parseOverpassJson } from '../lib/geometry/osm.js';
import { bridgeGaps, graphFromWays, nearestNode, nodesWithin, shortestPath, type RailGraph } from '../lib/geometry/railGraph.js';
import { GeometryService } from '../lib/geometry/service.js';
import type { Trip } from '../lib/irail/types.js';
import { graphFixture, shortSchedule, tempDataDir } from './helpers.js';

const osm = readFileSync('fixtures/rail.osm', 'utf8');

describe('bridgeGaps', () => {
  // ~0.00001° lat ≈ 1.1 m. Way A ends 3 m short of way B; way C runs parallel to A, 4.5 m away.
  const a = { coords: [[50, 4], [50.001, 4]] as Array<[number, number]> };
  const b = { coords: [[50.001027, 4], [50.002, 4]] as Array<[number, number]> };
  const c = { coords: [[50, 4.000063], [50.002, 4.000063]] as Array<[number, number]> };

  it('links a track end to a nearby island so routing goes through', () => {
    const { nodes, edges } = graphFromWays([a, b]);
    const graph: RailGraph = { nodes, edges, stations: {} };
    expect(shortestPath(graph, 0, 3)).toBeNull();
    expect(bridgeGaps(nodes, edges)).toBe(1);
    expect(shortestPath({ nodes, edges, stations: {} }, 0, 3)).toEqual([0, 1, 2, 3]);
  });

  it('never adds a crossover inside one connected network or beyond the limit', () => {
    // A and C share a start node via a short link, so they are one component already.
    const link = { coords: [[50, 4], [50, 4.000063]] as Array<[number, number]> };
    const { nodes, edges } = graphFromWays([a, c, link]);
    const before = edges.length;
    expect(bridgeGaps(nodes, edges)).toBe(0);
    expect(edges.length).toBe(before);
    const far = graphFromWays([a, { coords: [[50.0016, 4], [50.002, 4]] }]);
    expect(bridgeGaps(far.nodes, far.edges)).toBe(0);
  });
});

describe('shortestPath with candidate sets', () => {
  it('starts on the near track instead of detouring via a far crossover', () => {
    // Two parallel tracks 5 m apart, joined only at the far end (1 km away).
    const east = { coords: [[50, 4.00007], [50.009, 4.00007], [50.009, 4]] as Array<[number, number]> };
    const west = { coords: [[50, 4], [50.001, 4], [50.009, 4]] as Array<[number, number]> };
    const { nodes, edges } = graphFromWays([east, west]);
    const graph: RailGraph = { nodes, edges, stations: {} };
    const eastStart = 0;
    const westMid = nodes.findIndex(([lat, lon]) => lat === 50.001 && lon === 4);
    expect(shortestPath(graph, eastStart, westMid)!.length).toBeGreaterThan(3); // detour
    const sources = nodesWithin(nodes, nodes[eastStart]!, 30);
    expect(shortestPath(graph, sources, westMid)).toHaveLength(2); // west start → west mid
  });
});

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
  it('routes on the OSM graph and persists routed segments in the binary cache', () => {
    const schedule = shortSchedule();
    const dataDir = tempDataDir();
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graphFixture()));
    const config = { ...loadConfig({}), dataDir };
    const logs: string[] = [];
    const service = new GeometryService(config, () => schedule, (message) => logs.push(message));

    const geometry = service.get('BRU', 'ANT');
    expect(geometry.approximate).toBe(false);
    expect(geometry.points.length).toBe(4);
    expect(geometry.lengthM).toBeGreaterThan(40_000);
    expect(logs.some((line) => line.includes('geometry osm BRU → ANT'))).toBe(true);
    expect(logs.some((line) => line.includes('totals osm=1 straight=0'))).toBe(true);

    service.save();
    expect(existsSync(join(dataDir, 'cache', 'geometry.bin'))).toBe(true);
    // A second instance reads the cached route without needing the graph.
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify({ nodes: [], edges: [], stations: {} }));
    const reloaded = new GeometryService({ ...config }, () => schedule, () => undefined);
    expect(reloaded.get('BRU', 'ANT')).toMatchObject({ approximate: false });
    expect(reloaded.statsSnapshot()).toEqual({ osm: 0, straight: 0 });
  });

  it('warms every segment of a trip before it is published', async () => {
    const schedule = shortSchedule();
    const dataDir = tempDataDir();
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graphFixture()));
    const service = new GeometryService({ ...loadConfig({}), dataDir }, () => schedule, () => undefined);
    const trip = { id: 'T', stops: [{ stopId: 'BRU' }, { stopId: 'BRN' }, { stopId: 'ANT' }] } as Trip;
    await service.warmTrip(trip);
    expect(service.statsSnapshot()).toEqual({ osm: 2, straight: 0 });
    await service.warmTrip(trip);
    expect(service.statsSnapshot()).toEqual({ osm: 2, straight: 0 });
  });

  it('falls back to a flagged straight line when no graph is available, and does not store it', () => {
    const schedule = shortSchedule();
    const dataDir = tempDataDir();
    const service = new GeometryService({ ...loadConfig({}), dataDir }, () => schedule, () => undefined);
    const geometry = service.get('BRU', 'ANT');
    expect(geometry.approximate).toBe(true);
    expect(geometry.points).toHaveLength(2);
    service.save();
    expect(existsSync(join(dataDir, 'cache', 'geometry.bin'))).toBe(false);
  });

  it('falls back to a straight line when a station is beyond the snap threshold', () => {
    const schedule = shortSchedule();
    const dataDir = tempDataDir();
    // A fake station far from all railway nodes.
    schedule.stations.set('FAR', { id: 'FAR', name: 'Far', lat: 49, lon: 2.6 });
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graphFixture()));
    const config = { ...loadConfig({}), dataDir, maxSnapDistanceM: 100 };
    const service = new GeometryService(config, () => schedule, () => undefined);
    expect(service.get('BRU', 'FAR').approximate).toBe(true);
  });
});

describe('geometry diagnostics', () => {
  it('can force straight lines for debugging and screenshots', () => {
    const schedule = shortSchedule();
    const dataDir = tempDataDir();
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graphFixture()));
    const base = { ...loadConfig({}), dataDir };

    const straight = new GeometryService({ ...base, geometryMode: 'straight' }, () => schedule, () => undefined);
    const forcedStraight = straight.get('BRN', 'ANT');
    expect(forcedStraight.approximate).toBe(true);
    expect(forcedStraight.points).toHaveLength(2);
    expect(straight.levelOf(forcedStraight.id)).toBe('straight');

    const auto = new GeometryService(base, () => schedule, () => undefined);
    const routed = auto.get('BRN', 'ANT');
    expect(routed.approximate).toBe(false);
    expect(routed.points.length).toBeGreaterThan(2);
    expect(auto.levelOf(routed.id)).toBe('osm');
  });

  it('warns loudly at startup when the rail graph is missing', () => {
    const config = { ...loadConfig({}), dataDir: tempDataDir() };
    const warnings: string[] = [];
    new GeometryService(config, () => shortSchedule(), () => undefined, (message) => warnings.push(message));
    expect(warnings.some((line) => line.includes('RAIL GRAPH MISSING'))).toBe(true);
  });

  it('reports snap distance and disconnected components for a failed route', () => {
    const schedule = shortSchedule();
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
