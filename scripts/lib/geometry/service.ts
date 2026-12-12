import { makeGeometry, makeTripGeometry, type SegmentGeometry, type TripGeometry } from '@belgiantrain/shared';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Config } from '../config.js';
import type { Schedule, Trip } from '../irail/types.js';
import { decodeGeometryCache, encodeGeometryCache, geometryCachePath } from './codec.js';
import {
  componentsOf,
  keepLeft,
  nearestNodeInfo,
  nodesWithin,
  shortestPath,
  type Node as GraphNode,
  type RailGraph,
} from './railGraph.js';

/** Parallel tracks at a station are 4–20 m apart; 30 m covers them without reaching other lines. */
const SNAP_CANDIDATE_M = 30;

export type GeometryLevel = 'osm' | 'straight';

export interface GeometryStats {
  osm: number;
  straight: number;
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

export function geometryId(from: string, to: string): string {
  return `${encodeURIComponent(from)}__${encodeURIComponent(to)}`;
}

interface ResolvedNode {
  index: number | null;
  distanceM: number;
  source: 'graph' | 'snap' | 'none';
}

const SAVE_EVERY_MS = 5 * 60_000;
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Geometry per station pair: a route over the OSM rail graph, or a straight line flagged
 * as approximate when the graph is missing or the stations do not connect.
 *
 * Routed pairs are kept in `data/cache/geometry.bin` and only grow. The feed warms the
 * segments of every new trip before publishing it, so Dijkstra rarely runs on a tick.
 */
export class GeometryService {
  private readonly cache = new Map<string, SegmentGeometry>();
  private readonly tripCache = new Map<string, TripGeometry>();
  private readonly levels = new Map<string, GeometryLevel>();
  private readonly stats: GeometryStats = { osm: 0, straight: 0 };
  private readonly graphFile: string;
  private readonly cacheFile: string;
  private graph: RailGraph | null | undefined;
  private dirty = false;
  private loadMs = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: Config,
    private readonly getSchedule: () => Schedule,
    private readonly log: (msg: string) => void,
    private readonly warn: (msg: string) => void = log,
  ) {
    this.graphFile = join(config.dataDir, 'rail-graph.json');
    this.cacheFile = geometryCachePath(config.dataDir);
    this.logStartup();
    this.loadCache();
  }

  get cacheLoadMs(): number {
    return this.loadMs;
  }

  /** All routed segments, used by the warm-up script. */
  segmentEntries(): SegmentGeometry[] {
    return [...this.cache.values()];
  }

  private loadCache(): void {
    if (!existsSync(this.cacheFile)) return;
    const started = performance.now();
    try {
      const decoded = decodeGeometryCache(readFileSync(this.cacheFile));
      for (const [id, geometry] of decoded.segments) {
        this.cache.set(id, geometry);
        this.levels.set(id, geometry.approximate ? 'straight' : 'osm');
      }
      this.loadMs = Math.round(performance.now() - started);
      const sizeMb = (statSync(this.cacheFile).size / (1024 * 1024)).toFixed(1);
      this.log(`geometry: cache loaded (${decoded.segments.size} segments, ${sizeMb} MB, ${this.loadMs} ms)`);
    } catch (error) {
      this.warn(
        `geometry: could not read ${this.cacheFile}: ${error instanceof Error ? error.message : String(error)}; ` +
          'segments will be routed again',
      );
    }
  }

  /** Writes new routed segments. Straight lines are not stored: a better graph may fix them. */
  save(): void {
    if (!this.dirty) return;
    const routed = [...this.cache.values()].filter((segment) => !segment.approximate && segment.points.length >= 2);
    mkdirSync(dirname(this.cacheFile), { recursive: true });
    const temp = `${this.cacheFile}.tmp`;
    writeFileSync(temp, encodeGeometryCache(routed, []));
    renameSync(temp, this.cacheFile);
    this.dirty = false;
  }

  startAutosave(): void {
    this.timer ??= setInterval(() => this.trySave(), SAVE_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.trySave();
  }

  private trySave(): void {
    try {
      this.save();
    } catch (error) {
      this.warn(`geometry: could not save ${this.cacheFile}: ${String(error)}`);
    }
  }

  get(from: string, to: string): SegmentGeometry {
    const id = geometryId(from, to);
    const cached = this.cache.get(id);
    if (cached) return cached;

    const schedule = this.getSchedule();
    const a = schedule.stations.get(from);
    const b = schedule.stations.get(to);
    if (!a || !b) {
      // Not cached: the station may still be added by a later vehicle response.
      this.stats.straight += 1;
      return makeGeometry(id, [], true);
    }

    let geometry: SegmentGeometry | undefined;
    if (this.config.geometryMode === 'auto') geometry = this.fromOsm(from, to, a, b, id);
    const level: GeometryLevel = geometry ? 'osm' : 'straight';
    geometry ??= makeGeometry(id, [{ lon: a.lon, lat: a.lat }, { lon: b.lon, lat: b.lat }], true);

    this.cache.set(id, geometry);
    this.levels.set(id, level);
    this.stats[level] += 1;
    if (level === 'osm') this.dirty = true;
    const km = (geometry.lengthM / 1000).toFixed(1);
    const suffix = geometry.approximate ? ' (approximate straight line)' : '';
    this.log(
      `geometry ${level} ${from} → ${to}: ${geometry.points.length} pts, ${km} km${suffix}; totals ${this.statsLine()}`,
    );
    return geometry;
  }

  /** Routes every uncached segment of a trip, yielding between segments. */
  async warmTrip(trip: Trip): Promise<void> {
    for (let i = 0; i < trip.stops.length - 1; i += 1) {
      const from = trip.stops[i]!.stopId;
      const to = trip.stops[i + 1]!.stopId;
      if (this.cache.has(geometryId(from, to))) continue;
      this.get(from, to);
      await yieldToEventLoop();
    }
  }

  /** Drops a trip polyline after its stop list changed or the trip ended. */
  forgetTrip(tripId: string): void {
    this.tripCache.delete(tripId);
  }

  /** Whole trip as one immutable polyline, concatenated from its segments. */
  trip(tripId: string): TripGeometry | null {
    const cached = this.tripCache.get(tripId);
    if (cached) return cached;
    const trip = this.getSchedule().tripsById.get(tripId);
    if (!trip || trip.stops.length < 2) return null;
    const parts = [];
    for (let i = 0; i < trip.stops.length - 1; i += 1) {
      const from = trip.stops[i]!;
      const to = trip.stops[i + 1]!;
      parts.push({ geometry: this.get(from.stopId, to.stopId), fromStopId: from.stopId, toStopId: to.stopId });
    }
    const result = makeTripGeometry(tripId, parts);
    this.tripCache.set(tripId, result);
    return result;
  }

  /** Distance along the trip at a stop index (clamped to the trip length). */
  tripDistanceAtStop(tripId: string, stopIndex: number): number {
    const trip = this.trip(tripId);
    if (!trip) return 0;
    const section = trip.sections[stopIndex];
    if (section) return section.startM;
    return trip.lengthM;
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
      sameComponent: a.component !== null && b.component !== null ? a.component === b.component : null,
    };
  }

  private logStartup(): void {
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
        `geometry: RAIL GRAPH MISSING at ${this.graphFile}. Every segment will be a straight line. ` +
          'Build it with: npm run rail-graph -- --url https://overpass-api.de/api/interpreter',
      );
    }
    this.log(
      `geometry preference: ${this.config.geometryMode === 'auto' ? 'OSM rail graph → straight line (approximate)' : 'forced straight lines'}`,
    );
  }

  private statsLine(): string {
    return `osm=${this.stats.osm} straight=${this.stats.straight}`;
  }

  private fromOsm(
    from: string,
    to: string,
    a: { lat: number; lon: number },
    b: { lat: number; lon: number },
    id: string,
  ): SegmentGeometry | undefined {
    const graph = this.loadGraph();
    if (!graph) return undefined;

    const fromNode = this.resolveStationNode(graph, from, a);
    const toNode = this.resolveStationNode(graph, to, b);
    if (fromNode.index === null || toNode.index === null) {
      this.logSnapFailure(from, a, fromNode);
      this.logSnapFailure(to, b, toNode);
      return undefined;
    }
    // Any track within SNAP_CANDIDATE_M of the snapped node may start/end the route, so a station
    // snapped to the far track of a double-track line doesn't detour to a crossover and back.
    const candidates = (index: number) => nodesWithin(graph.nodes, graph.nodes[index]!, SNAP_CANDIDATE_M);
    const sources = candidates(fromNode.index);
    const targets = candidates(toNode.index);
    const plain = shortestPath(graph, sources, targets);
    const path = plain && keepLeft(graph, plain, sources, targets);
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
    return makeGeometry(id, path.map((index) => ({ lon: graph.nodes[index]![1], lat: graph.nodes[index]![0] })), false);
  }

  private logSnapFailure(stopId: string, _station: { lat: number; lon: number }, node: ResolvedNode): void {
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
}
