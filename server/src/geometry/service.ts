import { distanceM, makeGeometry, type GeoPoint, type SegmentGeometry } from '@belgiantrain/shared';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.js';
import type { Schedule } from '../gtfs/types.js';
import {
  componentsOf,
  nearestNodeInfo,
  shortestPath,
  type Node as GraphNode,
  type RailGraph,
} from './railGraph.js';

export type GeometryLevel = 'shape' | 'osm' | 'straight';

export interface GeometryStats {
  shape: number;
  osm: number;
  straight: number;
}

export interface GeometryIdParts {
  from: string;
  to: string;
  shapeId: string | null;
  fromDist: number | null;
  toDist: number | null;
}

export interface SnapInfo {
  stopId: string;
  name: string;
  snapped: boolean;
  /** Distance to the nearest graph node, even when it did not snap. */
  nearestDistanceM: number | null;
  maxSnapDistanceM: number;
  component: number | null;
  componentSize: number | null;
}

export interface GeometryDiagnosis {
  graphLoaded: boolean;
  graphNodes: number;
  graphEdges: number;
  from: SnapInfo;
  to: SnapInfo;
  sameComponent: boolean | null;
}

export function geometryId(
  from: string,
  to: string,
  shapeId: string | null = null,
  fromDist: number | null = null,
  toDist: number | null = null,
): string {
  const base = `${encodeURIComponent(from)}__${encodeURIComponent(to)}`;
  if (!shapeId) return base;
  const params = new URLSearchParams({ s: shapeId });
  if (fromDist !== null || toDist !== null) {
    params.set('f', fromDist === null ? '' : String(fromDist));
    params.set('t', toDist === null ? '' : String(toDist));
  }
  return `${base}@${params.toString()}`;
}

export function parseGeometryId(id: string): GeometryIdParts | null {
  const marker = id.indexOf('@');
  const base = marker >= 0 ? id.slice(0, marker) : id;
  const match = /^([^_]+)__(.+)$/.exec(base);
  if (!match) return null;
  const params = marker >= 0 ? new URLSearchParams(id.slice(marker + 1)) : null;
  const f = params?.get('f');
  const t = params?.get('t');
  return {
    from: decodeURIComponent(match[1]!),
    to: decodeURIComponent(match[2]!),
    shapeId: params?.get('s') ?? null,
    fromDist: f ? Number(f) : null,
    toDist: t ? Number(t) : null,
  };
}

interface ResolvedNode {
  index: number | null;
  distanceM: number;
  source: 'graph' | 'snap' | 'none';
}

type RouteCache = Record<string, Array<[number, number]>>;

/**
 * Geometry preference per trip segment: the GTFS shape cut at the two stops →
 * cached/route-planned OSM rail graph → straight line flagged as approximate.
 *
 * Level counts are logged at startup and every time a new segment is resolved, so it is
 * obvious when the demo fixture graph or a missing graph forces straight lines.
 */
export class GeometryService {
  private readonly cache = new Map<string, SegmentGeometry>();
  private readonly levels = new Map<string, GeometryLevel>();
  private readonly stats: GeometryStats = { shape: 0, osm: 0, straight: 0 };
  private readonly graphFile: string;
  private graph: RailGraph | null | undefined;
  private routes: RouteCache | null = null;

  constructor(
    private readonly config: Config,
    private readonly getSchedule: () => Schedule,
    private readonly log: (msg: string) => void,
    private readonly warn: (msg: string) => void = log,
  ) {
    this.graphFile = join(config.dataDir, 'rail-graph.json');
    this.logStartup();
  }

  get(
    from: string,
    to: string,
    shapeId: string | null = null,
    fromDist: number | null = null,
    toDist: number | null = null,
  ): SegmentGeometry {
    const id = geometryId(from, to, shapeId, fromDist, toDist);
    const cached = this.cache.get(id);
    if (cached) return cached;

    const schedule = this.getSchedule();
    const a = schedule.stations.get(from);
    const b = schedule.stations.get(to);
    if (!a || !b) {
      const empty = makeGeometry(id, [], true);
      this.cache.set(id, empty);
      this.levels.set(id, 'straight');
      this.stats.straight += 1;
      this.log(`geometry straight ${from} → ${to}: unknown station; totals ${this.statsLine()}`);
      return empty;
    }

    let geometry: SegmentGeometry | undefined;
    let level: GeometryLevel = 'straight';
    const mode = this.config.geometryMode;
    if (shapeId && (mode === 'auto' || mode === 'shape')) {
      geometry = this.fromShape(shapeId, a, b, id, fromDist, toDist);
      if (geometry) level = 'shape';
    }
    if (!geometry && (mode === 'auto' || mode === 'osm')) {
      geometry = this.fromOsm(from, to, a, b, id);
      if (geometry) level = 'osm';
    }
    geometry ??= makeGeometry(id, [{ lon: a.lon, lat: a.lat }, { lon: b.lon, lat: b.lat }], true);

    this.cache.set(id, geometry);
    this.levels.set(id, level);
    this.stats[level] += 1;
    const km = (geometry.lengthM / 1000).toFixed(1);
    const suffix = geometry.approximate ? ' (approximate straight line)' : '';
    this.log(
      `geometry ${level} ${from} → ${to}: ${geometry.points.length} pts, ${km} km${suffix}; totals ${this.statsLine()}`,
    );
    return geometry;
  }

  getById(id: string): SegmentGeometry | null {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const parts = parseGeometryId(id);
    return parts ? this.get(parts.from, parts.to, parts.shapeId, parts.fromDist, parts.toDist) : null;
  }

  levelOf(id: string): GeometryLevel | null {
    return this.levels.get(id) ?? null;
  }

  statsSnapshot(): GeometryStats {
    return { ...this.stats };
  }

  /** Explains snap distance and connectivity for a stop pair, whether or not a route exists. */
  diagnose(from: string, to: string): GeometryDiagnosis {
    const schedule = this.getSchedule();
    const graph = this.loadGraph();
    const describe = (stopId: string): SnapInfo => {
      const station = schedule.stations.get(stopId);
      const base: SnapInfo = {
        stopId,
        name: station?.name ?? stopId,
        snapped: false,
        nearestDistanceM: null,
        maxSnapDistanceM: this.config.maxSnapDistanceM,
        component: null,
        componentSize: null,
      };
      if (!graph || !station) return base;
      const node = this.resolveStationNode(graph, stopId, station);
      if (node.index === null) return { ...base, nearestDistanceM: node.distanceM };
      const components = componentsOf(graph);
      const component = components.component[node.index] ?? null;
      return {
        ...base,
        snapped: true,
        nearestDistanceM: node.distanceM,
        component,
        componentSize: component === null ? null : (components.sizes[component] ?? null),
      };
    };
    const a = describe(from);
    const b = describe(to);
    return {
      graphLoaded: graph !== null,
      graphNodes: graph?.nodes.length ?? 0,
      graphEdges: graph?.edges.length ?? 0,
      from: a,
      to: b,
      sameComponent:
        a.component !== null && b.component !== null ? a.component === b.component : null,
    };
  }

  private logStartup(): void {
    const schedule = this.getSchedule();
    let tripsWithShape = 0;
    for (const trip of schedule.tripsById.values()) if (trip.shapeId) tripsWithShape += 1;
    this.log(
      `geometry: ${schedule.shapes.size} shape(s) from shapes.txt, ${tripsWithShape}/${schedule.tripsById.size} trips have shape_id`,
    );

    if (existsSync(this.graphFile)) {
      const sizeMb = (statSync(this.graphFile).size / (1024 * 1024)).toFixed(1);
      this.log(`geometry: rail graph found (${sizeMb} MB) at ${this.graphFile}; loading lazily`);
      if (statSync(this.graphFile).size < 100_000) {
        this.warn(
          `geometry: rail graph at ${this.graphFile} is only ${sizeMb} MB and is probably the demo fixture. ` +
            'Build a Belgium-wide graph (scripts/build-rail-graph or scripts/osm-pbf-to-rail-json.py) or most segments will be straight lines.',
        );
      }
    } else {
      this.warn(
        `geometry: RAIL GRAPH MISSING at ${this.graphFile}. Every segment without a shapes.txt shape will be a straight line. ` +
          'Build it with: npm run rail-graph -- --url https://overpass-api.de/api/interpreter',
      );
    }
    this.log(
      `geometry preference: ${this.config.geometryMode === 'auto' ? 'shapes.txt → OSM rail graph → straight line (approximate)' : `forced mode=${this.config.geometryMode}`}; totals ${this.statsLine()}`,
    );
  }

  private statsLine(): string {
    return `shape=${this.stats.shape} osm=${this.stats.osm} straight=${this.stats.straight}`;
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
    const measured = cumulativeDistances(points);

    // Prefer the feed's own shape_dist_traveled so shape cuts line up with stop_times values.
    // Feeds sometimes declare it in kilometres; scale when the declared total is far below geometry.
    const declared = shape.map((point) => point.dist);
    let cumulative = measured;
    let scale = 1;
    if (declared.every((dist) => dist !== null)) {
      const declaredCumulative = declared as number[];
      const declaredTotal = declaredCumulative[declaredCumulative.length - 1] ?? 0;
      const measuredTotal = measured[measured.length - 1] ?? 0;
      if (declaredTotal > 0 && measuredTotal > 0 && declaredTotal < measuredTotal / 2) scale = 1000;
      cumulative = declaredCumulative.map((dist) => dist * scale);
    }
    const total = cumulative[cumulative.length - 1] ?? 0;

    const scaledFrom = fromDist === null ? null : fromDist * scale;
    const scaledTo = toDist === null ? null : toDist * scale;
    let start = scaledFrom;
    let end = scaledTo;
    if (start === null || end === null) {
      start = cumulative[nearestIndex(points, a)] ?? 0;
      end = cumulative[nearestIndex(points, b)] ?? total;
    }
    const cut = pointsBetween(points, cumulative, start, end);
    if (cut.length < 2) return undefined;
    const geometry = makeGeometry(id, cut, false);
    // Two stops that resolve to the same shape point would otherwise "move" zero metres.
    return geometry.lengthM > 1 ? geometry : undefined;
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

    const fromNode = this.resolveStationNode(graph, from, a);
    const toNode = this.resolveStationNode(graph, to, b);
    if (fromNode.index === null || toNode.index === null) {
      this.logSnapFailure(from, a, fromNode);
      this.logSnapFailure(to, b, toNode);
      return undefined;
    }
    const path = shortestPath(graph, fromNode.index, toNode.index);
    if (!path || path.length < 2) {
      const components = componentsOf(graph);
      const fromComponent = components.component[fromNode.index] ?? -1;
      const toComponent = components.component[toNode.index] ?? -1;
      this.warn(
        `geometry: no rail path ${from} → ${to}; ` +
          `${from} is in component ${fromComponent} (${components.sizes[fromComponent] ?? 0} nodes), ` +
          `${to} in component ${toComponent} (${components.sizes[toComponent] ?? 0} nodes)` +
          (fromComponent !== toComponent ? ' — graph is disconnected between them' : ''),
      );
      return undefined;
    }
    const points = path.map((index) => graph.nodes[index]!);
    routes[`${from}__${to}`] = points.map(([lat, lon]) => [lat, lon]);
    this.persistRoutes(routes);
    return makeGeometry(id, points.map(([lat, lon]) => ({ lon, lat })), false);
  }

  private logSnapFailure(stopId: string, station: { lat: number; lon: number }, node: ResolvedNode): void {
    if (node.index !== null) return;
    const name = this.getSchedule().stations.get(stopId)?.name ?? stopId;
    this.warn(
      `geometry: stop ${stopId} (${name}) did not snap to the rail graph: ` +
        `nearest node ${Math.round(node.distanceM)} m > ${this.config.maxSnapDistanceM} m limit`,
    );
  }

  private resolveStationNode(graph: RailGraph, stopId: string, station: { lat: number; lon: number }): ResolvedNode {
    const known = graph.stations[stopId];
    if (known !== undefined && graph.nodes[known]) {
      return { index: known, distanceM: 0, source: 'graph' };
    }
    const node: GraphNode = [station.lat, station.lon];
    const nearest = nearestNodeInfo(graph.nodes, node);
    if (nearest.index >= 0 && nearest.distanceM <= this.config.maxSnapDistanceM) {
      return { index: nearest.index, distanceM: nearest.distanceM, source: 'snap' };
    }
    return { index: null, distanceM: nearest.distanceM, source: 'none' };
  }

  private loadGraph(): RailGraph | null {
    if (this.graph !== undefined) return this.graph;
    try {
      if (!existsSync(this.graphFile)) {
        this.graph = null;
        return null;
      }
      const parsed = JSON.parse(readFileSync(this.graphFile, 'utf8')) as RailGraph;
      this.graph = Array.isArray(parsed.nodes) && Array.isArray(parsed.edges) ? parsed : null;
      if (this.graph) {
        const stations = Object.keys(this.graph.stations ?? {}).length;
        this.log(
          `geometry: rail graph loaded: ${this.graph.nodes.length} nodes, ${this.graph.edges.length} edges, ${stations} pre-snapped stations`,
        );
      }
    } catch (error) {
      this.graph = null;
      this.warn(`geometry: could not read rail graph at ${this.graphFile}: ${error instanceof Error ? error.message : String(error)}`);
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
