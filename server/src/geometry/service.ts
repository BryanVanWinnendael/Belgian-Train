import { makeGeometry, type SegmentGeometry } from '@belgiantrain/shared';
import { join } from 'node:path';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import type { Config } from '../config.js';
import type { Schedule } from '../gtfs/types.js';

export function geometryId(from: string, to: string): string {
  return `${encodeURIComponent(from)}__${encodeURIComponent(to)}`;
}

export function parseGeometryId(id: string): { from: string; to: string } | null {
  const match = /^([^_]+)__(.+)$/.exec(id);
  if (!match) return null;
  return { from: decodeURIComponent(match[1]!), to: decodeURIComponent(match[2]!) };
}

/**
 * Geometry levels: shapes.txt → cached OSM rail route → straight line.
 * M2 implements levels 1 (basic) and 3; OSM routing is added in M4.
 */
export class GeometryService {
  private readonly cache = new Map<string, SegmentGeometry>();

  constructor(private readonly config: Config, private readonly getSchedule: () => Schedule, private readonly log: (msg: string) => void) {}

  get(from: string, to: string, shapeId: string | null = null): SegmentGeometry {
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

    let geometry: SegmentGeometry | undefined;
    if (shapeId) geometry = this.fromShape(shapeId, a, b, id);
    if (!geometry) geometry = this.fromOsm(from, to, a, b, id);
    if (!geometry) {
      geometry = makeGeometry(id, [{ lon: a.lon, lat: a.lat }, { lon: b.lon, lat: b.lat }], true);
    }
    this.cache.set(id, geometry);
    return geometry;
  }

  getById(id: string): SegmentGeometry | null {
    const pair = parseGeometryId(id);
    return pair ? this.get(pair.from, pair.to) : null;
  }

  private fromShape(shapeId: string, a: { lat: number; lon: number }, b: { lat: number; lon: number }, id: string): SegmentGeometry | undefined {
    const shape = this.getSchedule().shapes.get(shapeId);
    if (!shape || shape.length < 2) return undefined;
    // shortest-path walk from the point nearest a to the point nearest b
    let start = 0;
    let end = shape.length - 1;
    let bestStart = Infinity;
    let bestEnd = Infinity;
    for (let i = 0; i < shape.length; i += 1) {
      const point = shape[i]!;
      const da = (point.lat - a.lat) ** 2 + (point.lon - a.lon) ** 2;
      const db = (point.lat - b.lat) ** 2 + (point.lon - b.lon) ** 2;
      if (da < bestStart) { bestStart = da; start = i; }
      if (db < bestEnd) { bestEnd = db; end = i; }
    }
    const ordered = start <= end
      ? shape.slice(start, end + 1)
      : [...shape.slice(start), ...shape.slice(0, end + 1)];
    if (ordered.length < 2) return undefined;
    return makeGeometry(id, ordered.map((p) => ({ lon: p.lon, lat: p.lat })), false);
  }

  private fromOsm(
    from: string,
    to: string,
    a: { lat: number; lon: number },
    b: { lat: number; lon: number },
    id: string,
  ): SegmentGeometry | undefined {
    const file = join(this.config.dataDir, 'rail-routes.json');
    if (!existsSync(file)) return undefined;
    try {
      const routes = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Array<[number, number]>>;
      const points = routes[`${from}__${to}`];
      if (!points || points.length < 2) return undefined;
      const geometry = makeGeometry(id, points.map(([lat, lon]) => ({ lon, lat })), false);
      this.log(`OSM rail route used for ${from} → ${to}`);
      return geometry;
    } catch {
      return undefined;
    }
  }

  /** Called by the build-rail-graph script through the same cache file. */
  static writeRouteCache(dataDir: string, routes: Record<string, Array<[number, number]>>): string {
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, 'rail-routes.json');
    writeFileSync(file, JSON.stringify(routes));
    return file;
  }
}
