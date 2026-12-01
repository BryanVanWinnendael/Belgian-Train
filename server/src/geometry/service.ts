import { distanceM, makeGeometry, type GeoPoint, type SegmentGeometry } from '@belgiantrain/shared';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.js';
import type { Schedule } from '../gtfs/types.js';
import { nearestNode, shortestPath, type Node as GraphNode, type RailGraph } from './railGraph.js';

export function geometryId(from: string, to: string): string {
  return `${encodeURIComponent(from)}__${encodeURIComponent(to)}`;
}

export function parseGeometryId(id: string): { from: string; to: string } | null {
  const match = /^([^_]+)__(.+)$/.exec(id);
  if (!match) return null;
  return { from: decodeURIComponent(match[1]!), to: decodeURIComponent(match[2]!) };
}

type RouteCache = Record<string, Array<[number, number]>>;

/**
 * Geometry preference per stop pair: shapes.txt → cached OSM rail route → straight line.
 * OSM routes are computed lazily from data/rail-graph.json and persisted to data/rail-routes.json.
 */
export class GeometryService {
  private readonly cache = new Map<string, SegmentGeometry>();
  private graph: RailGraph | null | undefined;
  private routes: RouteCache | null = null;

  constructor(
    private readonly config: Config,
    private readonly getSchedule: () => Schedule,
    private readonly log: (msg: string) => void,
  ) {}

  get(from: string, to: string, shapeId: string | null = null, fromDist?: number | null, toDist?: number | null): SegmentGeometry {
    const id = geometryId(from, to);
    const cached = this.cache.get(id);
    if (cached) return cached;

    const schedule = this.getSchedule();
    const a = schedule.stations.get(from);
    const b = schedule.stations.get(to);
    if (!a || !b) {
      const empty = makeGeometry(id, [], true);
      this.cache.set(id, empty);
      return empty;
    }

    let geometry = shapeId ? this.fromShape(shapeId, a, b, id, fromDist ?? null, toDist ?? null) : undefined;
    geometry ??= this.fromOsm(from, to, a, b, id);
    geometry ??= makeGeometry(id, [{ lon: a.lon, lat: a.lat }, { lon: b.lon, lat: b.lat }], true);
    this.cache.set(id, geometry);
    return geometry;
  }

  getById(id: string): SegmentGeometry | null {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const pair = parseGeometryId(id);
    return pair ? this.get(pair.from, pair.to) : null;
  }

  private fromShape(
    shapeId: string,
    a: { lat: number; lon: number },
    b: { lat: number; lon: number },
    id: string,
    fromDist: number | null,
    toDist: number | null,
  ): SegmentGeometry | undefined {
    const shape = this.getSchedule().shapes.get(shapeId);
    if (!shape || shape.length < 2) return undefined;
    const points: GeoPoint[] = shape.map((point) => ({ lon: point.lon, lat: point.lat }));
    // Prefer the feed's own shape_dist_traveled so shape cuts line up with stop_times values.
    const declared = shape.map((point) => point.dist);
    const cumulative = declared.every((dist) => dist !== null)
      ? (declared as number[])
      : cumulativeDistances(points);
    const total = cumulative[cumulative.length - 1] ?? 0;

    let start = fromDist;
    let end = toDist;
    if (start === null || end === null) {
      start = cumulative[nearestIndex(points, a)] ?? 0;
      end = cumulative[nearestIndex(points, b)] ?? total;
    }
    const cut = pointsBetween(points, cumulative, start, end);
    if (cut.length < 2) return undefined;
    return makeGeometry(id, cut, false);
  }

  private fromOsm(
    from: string,
    to: string,
    a: { lat: number; lon: number },
    b: { lat: number; lon: number },
    id: string,
  ): SegmentGeometry | undefined {
    const routes = this.readRoutes();
    const cached = routes[`${from}__${to}`];
    if (cached && cached.length >= 2) {
      return makeGeometry(id, cached.map(([lat, lon]) => ({ lon, lat })), false);
    }
    const graph = this.loadGraph();
    if (!graph) return undefined;
    const fromNode = this.stationNode(graph, from, a);
    const toNode = this.stationNode(graph, to, b);
    if (fromNode === null || toNode === null) return undefined;
    const path = shortestPath(graph, fromNode, toNode);
    if (!path || path.length < 2) return undefined;
    const points = path.map((index) => graph.nodes[index]!);
    routes[`${from}__${to}`] = points.map(([lat, lon]) => [lat, lon]);
    this.persistRoutes(routes);
    this.log(`OSM rail route computed for ${from} → ${to} (${path.length} nodes)`);
    return makeGeometry(id, points.map(([lat, lon]) => ({ lon, lat })), false);
  }

  private stationNode(graph: RailGraph, stopId: string, station: { lat: number; lon: number }): number | null {
    const known = graph.stations[stopId];
    if (known !== undefined && graph.nodes[known]) return known;
    const node: GraphNode = [station.lat, station.lon];
    return nearestNode(graph.nodes, node, this.config.maxSnapDistanceM);
  }

  private loadGraph(): RailGraph | null {
    if (this.graph !== undefined) return this.graph;
    const file = join(this.config.dataDir, 'rail-graph.json');
    try {
      if (!existsSync(file)) {
        this.graph = null;
        this.log('rail graph not found; using straight-line fallback (run scripts/build-rail-graph)');
        return null;
      }
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as RailGraph;
      this.graph = Array.isArray(parsed.nodes) && Array.isArray(parsed.edges) ? parsed : null;
    } catch (error) {
      this.graph = null;
      this.log(`could not read rail graph: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.graph;
  }

  private readRoutes(): RouteCache {
    if (this.routes) return this.routes;
    const file = join(this.config.dataDir, 'rail-routes.json');
    try {
      this.routes = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as RouteCache) : {};
    } catch {
      this.routes = {};
    }
    return this.routes;
  }

  private persistRoutes(routes: RouteCache): void {
    if (!existsSync(this.config.dataDir)) mkdirSync(this.config.dataDir, { recursive: true });
    writeFileSync(join(this.config.dataDir, 'rail-routes.json'), JSON.stringify(routes));
  }
}

function cumulativeDistances(points: GeoPoint[]): number[] {
  const cumulative = [0];
  for (let i = 1; i < points.length; i += 1) {
    cumulative.push(cumulative[i - 1]! + distanceM(points[i - 1]!, points[i]!));
  }
  return cumulative;
}

function nearestIndex(points: GeoPoint[], target: { lat: number; lon: number }): number {
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < points.length; i += 1) {
    const d = distanceM(points[i]!, target);
    if (d < bestDistance) {
      bestDistance = d;
      best = i;
    }
  }
  return best;
}

/** Cut a polyline between two distances; reverses the line when the trip runs the other way. */
export function pointsBetween(points: GeoPoint[], cumulative: number[], fromM: number, toM: number): GeoPoint[] {
  if (points.length < 2) return points;
  if (fromM > toM) {
    const reversed = [...points].reverse();
    const total = cumulative[cumulative.length - 1] ?? 0;
    // Mirror the caller's cumulative array instead of recomputing, so declared GTFS
    // shape distances and measured metres stay interchangeable.
    const reversedCumulative = [...cumulative].reverse().map((distance) => total - distance);
    return pointsBetween(reversed, reversedCumulative, total - fromM, total - toM);
  }
  const total = cumulative[cumulative.length - 1] ?? 0;
  const start = Math.max(0, Math.min(fromM, total));
  const end = Math.max(0, Math.min(toM, total));
  const result: GeoPoint[] = [interpolate(points, cumulative, start)];
  for (let i = 0; i < points.length; i += 1) {
    const d = cumulative[i]!;
    if (d > start && d < end) result.push(points[i]!);
  }
  result.push(interpolate(points, cumulative, end));
  return result;
}

function interpolate(points: GeoPoint[], cumulative: number[], distance: number): GeoPoint {
  let index = 1;
  while (index < cumulative.length - 1 && cumulative[index]! < distance) index += 1;
  const a = points[index - 1]!;
  const b = points[index] ?? a;
  const span = cumulative[index]! - cumulative[index - 1]!;
  const f = span > 0 ? (distance - cumulative[index - 1]!) / span : 0;
  return { lon: a.lon + (b.lon - a.lon) * f, lat: a.lat + (b.lat - a.lat) * f };
}
